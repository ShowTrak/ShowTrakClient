//! Input for Windows, through SendInput.
//!
//! Keys go in as scan codes, so the layout in use at the machine decides what they
//! type, in games and full-screen programs too. Without the desktop service Windows
//! quietly ignores all of this while a program with higher rights is in front, and
//! what is let go of meanwhile stays down: see `owed`.

use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{
    HANDLE_FLAG_INHERIT, HANDLE_FLAGS, HWND, LPARAM, SetHandleInformation, WPARAM,
};
use windows::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows::Win32::System::Shutdown::LockWorkStation;
use windows::Win32::System::Threading::CREATE_NO_WINDOW;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, KEYEVENTF_UNICODE,
    MAPVK_VK_TO_VSC_EX, MAPVK_VSC_TO_VK_EX, MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
    MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, MOUSEINPUT,
    MapVirtualKeyW, SendInput, VIRTUAL_KEY, VK_PAUSE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    ES_READONLY, GUITHREADINFO, GWL_STYLE, GetClassNameW, GetForegroundWindow, GetGUIThreadInfo,
    GetSystemMetrics, GetWindowLongW, GetWindowThreadProcessId, SM_CXVIRTUALSCREEN,
    SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SMTO_ABORTIFHUNG,
    SendMessageTimeoutW,
};

use super::owed::Owed;
use super::{Backend, Bounds, Button};
use crate::keys::{self, Key};
use crate::win::desktop::Follower;

const WHEEL_DELTA: f64 = 120.0;
/// Events handed to Windows at a time.
const BATCH: usize = 256;
/// Puts text where the cursor is, over what is selected.
const EM_REPLACESEL: u32 = 0xc2;
/// How often `release` looks whether it can, and for how long at the most.
const RELEASE_EVERY: Duration = Duration::from_millis(250);
const RELEASE_WITHIN: Duration = Duration::from_secs(600);

pub struct Windows {
    /// Moves with the monitor when its resolution changes.
    bounds: Arc<Mutex<Bounds>>,
    desktop: Follower,
    pending: Vec<INPUT>,
    wheel: (f64, f64),
    /// Windows keys held down.
    logo: u32,
    owed: Owed,
}

impl Windows {
    pub fn new(bounds: Arc<Mutex<Bounds>>, desktop: Follower) -> Windows {
        Windows {
            bounds,
            desktop,
            pending: Vec::new(),
            wheel: (0.0, 0.0),
            logo: 0,
            owed: Owed::default(),
        }
    }

    fn send(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        // A UAC prompt can come up between any two keys.
        let arrives = !self.settle_owed();
        for batch in self.pending.chunks(BATCH) {
            unsafe {
                SendInput(batch, size_of::<INPUT>() as i32);
            }
        }
        // Windows does not say when it drops them. Something may also have come to the
        // front just now; what did arrive is then not down any more, and not done twice.
        if !(arrives && self.desktop.takes_input()) {
            self.owed.keep(self.pending.iter().filter_map(released));
        }
        self.pending.clear();
    }

    /// Let go of what is owed, if that arrives now. False when it does.
    fn settle_owed(&mut self) -> bool {
        if !self.desktop.takes_input() {
            return true;
        }
        if !self.owed.is_empty() {
            let_go(&self.owed.settle(is_down));
        }
        false
    }

    fn mouse(&mut self, flags: MOUSE_EVENT_FLAGS, x: i32, y: i32, data: i32) {
        self.pending.push(mouse(flags, x, y, data));
    }

    fn keyboard(&mut self, key: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) {
        self.pending.push(keyboard(key, scan, flags));
    }
}

/// Where text is put in as a whole: the text box of the Notepad of Windows 11. It reads
/// a key long after it was pressed, and then finds a later one in its place, so that a
/// word that is typed at once becomes "ddddd".
fn slow_reader() -> Option<HWND> {
    let mut thread = GUITHREADINFO {
        cbSize: size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    let mut class = [0_u16; 32];
    unsafe {
        let of = GetWindowThreadProcessId(GetForegroundWindow(), None);
        if of == 0 {
            return None;
        }
        GetGUIThreadInfo(of, &mut thread).ok()?;
        let focus = thread.hwndFocus;
        let length = GetClassNameW(focus, &mut class).max(0) as usize;
        let read_only = GetWindowLongW(focus, GWL_STYLE) & ES_READONLY != 0;
        let found = String::from_utf16_lossy(&class[..length]) == "RichEditD2DPT";
        (found && !read_only).then_some(focus)
    }
}

fn mouse(flags: MOUSE_EVENT_FLAGS, x: i32, y: i32, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: x,
                dy: y,
                mouseData: data as u32,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn keyboard(key: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: key,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

/// What lets go of a key or button, by its virtual key code.
fn letting_go(code: u16) -> INPUT {
    match code {
        1 => mouse(MOUSEEVENTF_LEFTUP, 0, 0, 0),
        2 => mouse(MOUSEEVENTF_RIGHTUP, 0, 0, 0),
        4 => mouse(MOUSEEVENTF_MIDDLEUP, 0, 0, 0),
        5 => mouse(MOUSEEVENTF_XUP, 0, 0, 1),
        6 => mouse(MOUSEEVENTF_XUP, 0, 0, 2),
        _ => {
            let scan = unsafe { MapVirtualKeyW(u32::from(code), MAPVK_VK_TO_VSC_EX) };
            let extended = if scan & 0xff00 == 0xe000 {
                KEYEVENTF_EXTENDEDKEY
            } else {
                KEYBD_EVENT_FLAGS(0)
            };
            keyboard(
                VIRTUAL_KEY(code),
                scan as u16 & 0xff,
                KEYEVENTF_KEYUP | extended,
            )
        }
    }
}

/// The key or button that this lets go of, by its virtual key code.
fn released(input: &INPUT) -> Option<u16> {
    if input.r#type == INPUT_MOUSE {
        let mouse = unsafe { input.Anonymous.mi };
        return [
            (MOUSEEVENTF_LEFTUP, 1),
            (MOUSEEVENTF_RIGHTUP, 2),
            (MOUSEEVENTF_MIDDLEUP, 4),
            (MOUSEEVENTF_XUP, 4 + mouse.mouseData as u16),
        ]
        .into_iter()
        .find_map(|(flag, code)| mouse.dwFlags.contains(flag).then_some(code));
    }
    let key = unsafe { input.Anonymous.ki };
    if !key.dwFlags.contains(KEYEVENTF_KEYUP) || key.dwFlags.contains(KEYEVENTF_UNICODE) {
        return None;
    }
    if key.wVk.0 != 0 {
        return Some(key.wVk.0);
    }
    let extended = if key.dwFlags.contains(KEYEVENTF_EXTENDEDKEY) {
        0xe000
    } else {
        0
    };
    let code = unsafe { MapVirtualKeyW(u32::from(key.wScan) | extended, MAPVK_VSC_TO_VK_EX) };
    (code != 0).then_some(code as u16)
}

fn is_down(code: u16) -> bool {
    unsafe { GetAsyncKeyState(i32::from(code)) < 0 }
}

fn let_go(codes: &[u16]) {
    let releases: Vec<INPUT> = codes.iter().map(|code| letting_go(*code)).collect();
    if !releases.is_empty() {
        unsafe { SendInput(&releases, size_of::<INPUT>() as i32) };
    }
}

/// Let go of everything that is down on this desktop, for after a session that was cut
/// off before it could do so itself. What somebody at the machine holds down at that
/// moment goes up as well, which beats a Ctrl key that is stuck.
pub fn release_everything() {
    if Follower::new(false).takes_input() {
        let_go_of(everything());
    } else {
        stay_behind(&[]);
    }
}

/// `release`: the same as soon as Windows lets it, within reason. With `codes`, only
/// those: what a session that ended properly could not let go of.
pub fn release(codes: Vec<u16>) {
    let mut desktop = Follower::new(false);
    let since = Instant::now();
    while !desktop.takes_input() {
        if since.elapsed() > RELEASE_WITHIN {
            return;
        }
        std::thread::sleep(RELEASE_EVERY);
    }
    let_go_of(if codes.is_empty() {
        everything()
    } else {
        codes
    });
}

/// Every key and button. Shift, Ctrl and Alt are there twice: 0x10 to 0x12 stand for
/// either side.
fn everything() -> Vec<u16> {
    (1..=0xfe)
        .filter(|code| !(0x10..=0x12).contains(code))
        .collect()
}

fn let_go_of(mut codes: Vec<u16>) {
    codes.retain(|code| is_down(*code));
    let_go(&codes);
}

/// This process is about to end and may not wait: whoever started it does. So a
/// `release` is left behind to do it.
fn stay_behind(codes: &[u16]) {
    let Ok(program) = std::env::current_exe() else {
        return;
    };
    // The caller takes the session for running for as long as anybody has its pipes.
    for of in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        unsafe {
            if let Ok(pipe) = GetStdHandle(of) {
                let _ = SetHandleInformation(pipe, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0));
            }
        }
    }
    let _ = Command::new(program)
        .arg("release")
        .args(codes.iter().map(u16::to_string))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW.0)
        .spawn();
}

/// A pixel in the 0 to 65535 that SendInput counts a side of the virtual desktop in,
/// rounded so that Windows arrives back at the same pixel.
fn absolute(pixel: i32, start: i32, size: i32) -> i32 {
    let (offset, size) = (i64::from(pixel - start), i64::from(size.max(1)));
    ((offset * 65_536 + size - 1) / size).clamp(0, 65_535) as i32
}

impl Backend for Windows {
    fn move_to(&mut self, x: f64, y: f64) {
        let bounds = *self.bounds.lock().unwrap_or_else(|held| held.into_inner());
        let (x, y) = bounds.pixel(x, y);
        let (left, top, width, height) = unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            )
        };
        self.mouse(
            MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            absolute(x, left, width),
            absolute(y, top, height),
            0,
        );
    }

    fn button(&mut self, button: Button, down: bool) {
        let (press, release, data) = match button {
            Button::Left => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, 0),
            Button::Middle => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, 0),
            Button::Right => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, 0),
            Button::Back => (MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, 1),
            Button::Forward => (MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, 2),
        };
        self.mouse(if down { press } else { release }, 0, 0, data);
    }

    fn wheel(&mut self, dx: f64, dy: f64) {
        // Windows counts away from the user as positive, and right as positive.
        self.wheel.0 += dx * WHEEL_DELTA;
        self.wheel.1 -= dy * WHEEL_DELTA;
        let (across, along) = (self.wheel.0.trunc(), self.wheel.1.trunc());
        self.wheel.0 -= across;
        self.wheel.1 -= along;
        if along != 0.0 {
            self.mouse(MOUSEEVENTF_WHEEL, 0, 0, along as i32);
        }
        if across != 0.0 {
            self.mouse(MOUSEEVENTF_HWHEEL, 0, 0, across as i32);
        }
    }

    fn key(&mut self, key: &'static Key, down: bool, repeat: bool) {
        if key.code.starts_with("Meta") && !repeat {
            self.logo = if down {
                self.logo + 1
            } else {
                self.logo.saturating_sub(1)
            };
        }
        let up = if down {
            KEYBD_EVENT_FLAGS(0)
        } else {
            KEYEVENTF_KEYUP
        };
        if key.code == "Pause" {
            // A real keyboard sends a sequence for this one that SendInput cannot.
            self.keyboard(VK_PAUSE, 0x45, up);
        } else if key.scan != keys::NONE {
            let extended = if key.scan & 0xff00 == 0xe000 {
                KEYEVENTF_EXTENDEDKEY
            } else {
                KEYBD_EVENT_FLAGS(0)
            };
            self.keyboard(
                VIRTUAL_KEY(0),
                key.scan & 0xff,
                KEYEVENTF_SCANCODE | extended | up,
            );
        }
        // Windows+L is the one shortcut that Windows takes from a real keyboard only.
        if key.code == "KeyL" && down && !repeat && self.logo > 0 {
            self.send();
            unsafe {
                let _ = LockWorkStation();
            }
        }
    }

    fn text(&mut self, text: &str) {
        for unit in text.encode_utf16() {
            self.keyboard(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE);
            self.keyboard(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP);
        }
    }

    fn insert(&mut self, text: &str) -> bool {
        self.send();
        self.desktop.follow();
        let Some(focus) = slow_reader() else {
            return false;
        };
        let text: Vec<u16> = text
            .chars()
            .take(super::MAX_TEXT)
            .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
            .collect::<String>()
            .encode_utf16()
            .chain([0])
            .collect();
        let (undo, text) = (WPARAM(1), LPARAM(text.as_ptr() as isize));
        let sent = unsafe {
            SendMessageTimeoutW(
                focus,
                EM_REPLACESEL,
                undo,
                text,
                SMTO_ABORTIFHUNG,
                2000,
                None,
            )
        };
        sent.0 != 0
    }

    fn finish(&mut self) {
        self.send();
    }

    fn settle(&mut self) -> bool {
        !self.owed.is_empty() && self.settle_owed()
    }

    fn leave(&mut self) {
        if self.settle() {
            stay_behind(self.owed.codes());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_held_key_and_a_held_button_are_let_go_of() {
        let right_control = letting_go(0xa3);
        let button = letting_go(2);
        assert_eq!(right_control.r#type, INPUT_KEYBOARD);
        assert_eq!(button.r#type, INPUT_MOUSE);
        unsafe {
            let key = right_control.Anonymous.ki;
            assert_eq!(key.wVk.0, 0xa3);
            assert_eq!(key.dwFlags, KEYEVENTF_KEYUP | KEYEVENTF_EXTENDEDKEY);
            assert_eq!(button.Anonymous.mi.dwFlags, MOUSEEVENTF_RIGHTUP);
        }
    }

    #[test]
    fn what_was_let_go_of_is_known_by_its_code() {
        for code in [
            1, 2, 4, 5, 6, 0x13, 0x41, 0x5b, 0xa0, 0xa1, 0xa2, 0xa3, 0xa5,
        ] {
            assert_eq!(released(&letting_go(code)), Some(code));
        }
        // As a session sends it: by its scan code.
        let scan = |scan, flags| keyboard(VIRTUAL_KEY(0), scan, KEYEVENTF_SCANCODE | flags);
        assert_eq!(released(&scan(0x1d, KEYEVENTF_KEYUP)), Some(0xa2));
        let extended = KEYEVENTF_KEYUP | KEYEVENTF_EXTENDEDKEY;
        assert_eq!(released(&scan(0x1d, extended)), Some(0xa3));
        assert_eq!(released(&scan(0x5b, extended)), Some(0x5b));
        assert_eq!(released(&scan(0x1d, KEYBD_EVENT_FLAGS(0))), None);
        assert_eq!(released(&mouse(MOUSEEVENTF_LEFTDOWN, 0, 0, 0)), None);
        let text = keyboard(VIRTUAL_KEY(0), 0x41, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP);
        assert_eq!(released(&text), None);
    }

    #[test]
    fn windows_arrives_at_the_pixel_that_was_meant() {
        for (start, size) in [(0, 1920), (-1920, 5760), (0, 1366), (-300, 7681)] {
            for pixel in start..start + size {
                let sent = absolute(pixel, start, size);
                assert!((0..=65_535).contains(&sent));
                assert_eq!(
                    i64::from(sent) * i64::from(size) / 65_536,
                    i64::from(pixel - start)
                );
            }
        }
    }
}
