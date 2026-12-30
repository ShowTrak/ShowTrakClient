//! Which desktop Windows is showing. UAC prompts, the lock screen and the sign-in
//! screen are on one of their own that only the system account can open. A thread
//! that draws from it or types into it has to be attached to it first.

use windows::Win32::Foundation::{E_ACCESSDENIED, HANDLE};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TOKEN_MANDATORY_LABEL,
    TOKEN_QUERY, TokenIntegrityLevel,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_ACCESS_FLAGS, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS,
    GetUserObjectInformationW, HDESK, OpenInputDesktop, SetThreadDesktop, UOI_NAME,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};

use super::system::Owned;

const GENERIC_ALL: u32 = 0x1000_0000;

struct Desktop(HDESK);

impl Desktop {
    fn open(access: u32) -> windows::core::Result<Desktop> {
        unsafe {
            OpenInputDesktop(
                DESKTOP_CONTROL_FLAGS(0),
                false,
                DESKTOP_ACCESS_FLAGS(access),
            )
            .map(Desktop)
        }
    }

    fn name(&self) -> String {
        let mut name = [0u16; 128];
        let size = size_of_val(&name) as u32;
        unsafe {
            let _ = GetUserObjectInformationW(
                HANDLE(self.0.0),
                UOI_NAME,
                Some(name.as_mut_ptr().cast()),
                size,
                None,
            );
        }
        let end = name.iter().position(|unit| *unit == 0).unwrap_or(0);
        String::from_utf16_lossy(&name[..end])
    }
}

impl Drop for Desktop {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseDesktop(self.0);
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Showing {
    pub secure: bool,
    /// Whether this thread can see it and type into it.
    pub visible: bool,
}

/// Keeps one thread on the desktop that is showing.
pub struct Follower {
    /// Only the system account may attach to the secure desktop. Everybody else
    /// stays where they are and only looks whether it is gone again.
    attaches: bool,
    current: Option<(Desktop, String)>,
    /// The process in front when it was last looked at, and whether it outranks us.
    front: (u32, bool),
}

impl Follower {
    pub fn new(attaches: bool) -> Follower {
        Follower {
            attaches,
            current: None,
            front: (0, false),
        }
    }

    pub fn follow(&mut self) -> Showing {
        let access = if self.attaches {
            GENERIC_ALL
        } else {
            DESKTOP_READOBJECTS.0
        };
        let Ok(desktop) = Desktop::open(access) else {
            return Showing {
                secure: true,
                visible: false,
            };
        };
        let name = desktop.name();
        let secure = name.eq_ignore_ascii_case("Winlogon");
        let mut visible = true;
        if self.attaches {
            let same = matches!(&self.current, Some((_, current)) if *current == name);
            if !same {
                visible = unsafe { SetThreadDesktop(desktop.0) }.is_ok();
                if visible {
                    // The one before is closed only now that nothing is attached to it.
                    self.current = Some((desktop, name));
                }
            }
        }
        Showing { secure, visible }
    }

    /// Whether what is replayed now arrives.
    pub fn takes_input(&mut self) -> bool {
        self.follow().visible && !self.is_outranked()
    }

    /// Whether the window in front belongs to a program with more rights than this
    /// one. Windows then drops everything replayed from here without a word, the
    /// movements of the mouse included. It never happens to the system account.
    pub fn is_outranked(&mut self) -> bool {
        if self.attaches {
            return false;
        }
        let mut process = 0;
        unsafe { GetWindowThreadProcessId(GetForegroundWindow(), Some(&mut process)) };
        if process != self.front.0 {
            let outranks = process != 0 && outranks(process);
            self.front = (process, outranks);
        }
        self.front.1
    }
}

fn outranks(process: u32) -> bool {
    let own = rank(unsafe { GetCurrentProcess() });
    let opened = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process) };
    let theirs = match opened.map(Owned) {
        Ok(process) => rank(process.0),
        // Gone already, or one of the system's own.
        Err(error) if error.code() != E_ACCESSDENIED => return false,
        Err(_) => None,
    };
    // One that may not even be looked at stands higher.
    own.is_some_and(|own| theirs.is_none_or(|theirs| theirs > own))
}

/// The integrity level of a process: what Windows compares before it lets one send
/// input to another.
fn rank(process: HANDLE) -> Option<u32> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(process, TOKEN_QUERY, &mut token).ok()?;
        let token = Owned(token);
        // A label is a pointer and a SID with one number. Aligned like the pointer.
        let mut label = [0u64; 16];
        let mut size = 0;
        GetTokenInformation(
            token.0,
            TokenIntegrityLevel,
            Some(label.as_mut_ptr().cast()),
            size_of_val(&label) as u32,
            &mut size,
        )
        .ok()?;
        let sid = (*label.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
        let last = u32::from(*GetSidSubAuthorityCount(sid)).checked_sub(1)?;
        Some(*GetSidSubAuthority(sid, last))
    }
}
