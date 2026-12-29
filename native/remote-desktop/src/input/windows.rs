//! Input for Windows, through SendInput.
//!
//! Keys go in as scan codes, so the layout in use at the machine decides what they
//! type, in games and full-screen programs too. Without the desktop service Windows
//! quietly ignores all of this while a program with higher rights is in front.

use std::sync::{Arc, Mutex};

use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::System::Shutdown::LockWorkStation;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, KEYEVENTF_UNICODE,
    MAPVK_VK_TO_VSC_EX, MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP, MOUSEINPUT, MapVirtualKeyW, SendInput,
    VIRTUAL_KEY, VK_PAUSE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    ES_READONLY, GUITHREADINFO, GWL_STYLE, GetClassNameW, GetForegroundWindow, GetGUIThreadInfo,
    GetSystemMetrics, GetWindowLongW, GetWindowThreadProcessId, SM_CXVIRTUALSCREEN,
    SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SMTO_ABORTIFHUNG,
    SendMessageTimeoutW,
};

use super::{Backend, Bounds, Button};
use crate::keys::{self, Key};
use crate::win::desktop::Follower;

const WHEEL_DELTA: f64 = 120.0;
/// Events handed to Windows at a time.
const BATCH: usize = 256;
/// Puts text where the cursor is, over what is selected.
const EM_REPLACESEL: u32 = 0xc2;
pub struct Windows {
    /// Moves with the monitor when its resolution changes.
    bounds: Arc<Mutex<Bounds>>,
    desktop: Follower,
    pending: Vec<INPUT>,
    wheel: (f64, f64),
    /// Windows keys held down.
    logo: u32,
}

impl Windows {
    pub fn new(bounds: Arc<Mutex<Bounds>>, desktop: Follower) -> Windows {
        Windows {
            bounds,
            desktop,
            pending: Vec::new(),
            wheel: (0.0, 0.0),
            logo: 0,
        }
    }

    fn send(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        // A UAC prompt can come up between any two keys.
        self.desktop.follow();
        for batch in self.pending.chunks(BATCH) {
            unsafe {
                SendInput(batch, size_of::<INPUT>() as i32);
            }
        }
        self.pending.clear();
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

/// `release`: let go of everything that is down on this desktop, for after a session
/// that was cut off before it could do so itself. What somebody at the machine holds
/// down at that moment goes up as well, which beats a Ctrl key that is stuck.
pub fn release_everything() {
    // Shift, Ctrl and Alt are there twice: these three stand for either side.
    let either_side = |code: &i32| (0x10..=0x12).contains(code);
    let held: Vec<INPUT> = (1..=0xfe)
        .filter(|code| !either_side(code))
        .filter(|code| unsafe { GetAsyncKeyState(*code) } < 0)
        .map(|code| letting_go(code as u16))
        .collect();
    if !held.is_empty() {
        unsafe { SendInput(&held, size_of::<INPUT>() as i32) };
    }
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
