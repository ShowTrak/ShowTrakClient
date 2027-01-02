//! Physical keys, by `KeyboardEvent.code`, and what each system calls them.
//!
//! The operator's window sends which key was pressed, never which letter it
//! makes there: the client's own layout decides that. So all this needs is one
//! row per key. Power, sleep and wake keys are left out on purpose: pressing one
//! at the operator's desk must not switch a show machine off.

/// Where a system has no such key.
pub const NONE: u16 = 0xffff;

#[derive(Debug, PartialEq, Eq)]
pub struct Key {
    /// `KeyboardEvent.code`.
    pub code: &'static str,
    /// Linux input event code. An X11 keycode is this plus 8.
    pub evdev: u16,
    /// Windows scan code (set 1). 0xE0xx is an extended key.
    pub scan: u16,
    /// macOS virtual key code (`kVK_...`), which is also about position.
    pub mac: u16,
}

impl Key {
    pub fn is_modifier(&self) -> bool {
        self.modifier().is_some()
    }

    pub fn modifier(&self) -> Option<Modifier> {
        Some(match self.code {
            "ShiftLeft" | "ShiftRight" => Modifier::Shift,
            "ControlLeft" | "ControlRight" => Modifier::Control,
            "AltLeft" | "AltRight" => Modifier::Alt,
            "MetaLeft" | "MetaRight" => Modifier::Meta,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Modifier {
    Shift,
    Control,
    Alt,
    Meta,
}

/// Every key there is.
#[cfg(target_os = "macos")]
pub fn all() -> impl Iterator<Item = &'static Key> {
    KEYS.iter()
}

pub fn find(code: &str) -> Option<&'static Key> {
    // Chromium calls the Windows and Command keys Meta; Firefox once said OS.
    let code = match code {
        "OSLeft" => "MetaLeft",
        "OSRight" => "MetaRight",
        other => other,
    };
    KEYS.iter().find(|key| key.code == code)
}

const fn key(code: &'static str, evdev: u16, scan: u16, mac: u16) -> Key {
    Key {
        code,
        evdev,
        scan,
        mac,
    }
}

#[rustfmt::skip]
static KEYS: &[Key] = &[
    key("Escape", 1, 0x01, 0x35),
    key("Digit1", 2, 0x02, 0x12),
    key("Digit2", 3, 0x03, 0x13),
    key("Digit3", 4, 0x04, 0x14),
    key("Digit4", 5, 0x05, 0x15),
    key("Digit5", 6, 0x06, 0x17),
    key("Digit6", 7, 0x07, 0x16),
    key("Digit7", 8, 0x08, 0x1a),
    key("Digit8", 9, 0x09, 0x1c),
    key("Digit9", 10, 0x0a, 0x19),
    key("Digit0", 11, 0x0b, 0x1d),
    key("Minus", 12, 0x0c, 0x1b),
    key("Equal", 13, 0x0d, 0x18),
    key("Backspace", 14, 0x0e, 0x33),
    key("Tab", 15, 0x0f, 0x30),
    key("KeyQ", 16, 0x10, 0x0c),
    key("KeyW", 17, 0x11, 0x0d),
    key("KeyE", 18, 0x12, 0x0e),
    key("KeyR", 19, 0x13, 0x0f),
    key("KeyT", 20, 0x14, 0x11),
    key("KeyY", 21, 0x15, 0x10),
    key("KeyU", 22, 0x16, 0x20),
    key("KeyI", 23, 0x17, 0x22),
    key("KeyO", 24, 0x18, 0x1f),
    key("KeyP", 25, 0x19, 0x23),
    key("BracketLeft", 26, 0x1a, 0x21),
    key("BracketRight", 27, 0x1b, 0x1e),
    key("Enter", 28, 0x1c, 0x24),
    key("ControlLeft", 29, 0x1d, 0x3b),
    key("KeyA", 30, 0x1e, 0x00),
    key("KeyS", 31, 0x1f, 0x01),
    key("KeyD", 32, 0x20, 0x02),
    key("KeyF", 33, 0x21, 0x03),
    key("KeyG", 34, 0x22, 0x05),
    key("KeyH", 35, 0x23, 0x04),
    key("KeyJ", 36, 0x24, 0x26),
    key("KeyK", 37, 0x25, 0x28),
    key("KeyL", 38, 0x26, 0x25),
    key("Semicolon", 39, 0x27, 0x29),
    key("Quote", 40, 0x28, 0x27),
    key("Backquote", 41, 0x29, 0x32),
    key("ShiftLeft", 42, 0x2a, 0x38),
    key("Backslash", 43, 0x2b, 0x2a),
    key("KeyZ", 44, 0x2c, 0x06),
    key("KeyX", 45, 0x2d, 0x07),
    key("KeyC", 46, 0x2e, 0x08),
    key("KeyV", 47, 0x2f, 0x09),
    key("KeyB", 48, 0x30, 0x0b),
    key("KeyN", 49, 0x31, 0x2d),
    key("KeyM", 50, 0x32, 0x2e),
    key("Comma", 51, 0x33, 0x2b),
    key("Period", 52, 0x34, 0x2f),
    key("Slash", 53, 0x35, 0x2c),
    key("ShiftRight", 54, 0x36, 0x3c),
    key("NumpadMultiply", 55, 0x37, 0x43),
    key("AltLeft", 56, 0x38, 0x3a),
    key("Space", 57, 0x39, 0x31),
    key("CapsLock", 58, 0x3a, 0x39),
    key("F1", 59, 0x3b, 0x7a),
    key("F2", 60, 0x3c, 0x78),
    key("F3", 61, 0x3d, 0x63),
    key("F4", 62, 0x3e, 0x76),
    key("F5", 63, 0x3f, 0x60),
    key("F6", 64, 0x40, 0x61),
    key("F7", 65, 0x41, 0x62),
    key("F8", 66, 0x42, 0x64),
    key("F9", 67, 0x43, 0x65),
    key("F10", 68, 0x44, 0x6d),
    key("NumLock", 69, 0x45, 0x47),
    key("ScrollLock", 70, 0x46, NONE),
    key("Numpad7", 71, 0x47, 0x59),
    key("Numpad8", 72, 0x48, 0x5b),
    key("Numpad9", 73, 0x49, 0x5c),
    key("NumpadSubtract", 74, 0x4a, 0x4e),
    key("Numpad4", 75, 0x4b, 0x56),
    key("Numpad5", 76, 0x4c, 0x57),
    key("Numpad6", 77, 0x4d, 0x58),
    key("NumpadAdd", 78, 0x4e, 0x45),
    key("Numpad1", 79, 0x4f, 0x53),
    key("Numpad2", 80, 0x50, 0x54),
    key("Numpad3", 81, 0x51, 0x55),
    key("Numpad0", 82, 0x52, 0x52),
    key("NumpadDecimal", 83, 0x53, 0x41),
    key("IntlBackslash", 86, 0x56, 0x0a),
    key("F11", 87, 0x57, 0x67),
    key("F12", 88, 0x58, 0x6f),
    key("IntlRo", 89, 0x73, 0x5e),
    key("Convert", 92, 0x79, NONE),
    key("KanaMode", 93, 0x70, NONE),
    key("NonConvert", 94, 0x7b, NONE),
    key("NumpadEnter", 96, 0xe01c, 0x4c),
    key("ControlRight", 97, 0xe01d, 0x3e),
    key("NumpadDivide", 98, 0xe035, 0x4b),
    key("PrintScreen", 99, 0xe037, NONE),
    key("AltRight", 100, 0xe038, 0x3d),
    key("Home", 102, 0xe047, 0x73),
    key("ArrowUp", 103, 0xe048, 0x7e),
    key("PageUp", 104, 0xe049, 0x74),
    key("ArrowLeft", 105, 0xe04b, 0x7b),
    key("ArrowRight", 106, 0xe04d, 0x7c),
    key("End", 107, 0xe04f, 0x77),
    key("ArrowDown", 108, 0xe050, 0x7d),
    key("PageDown", 109, 0xe051, 0x79),
    key("Insert", 110, 0xe052, 0x72),
    key("Delete", 111, 0xe053, 0x75),
    key("AudioVolumeMute", 113, 0xe020, 0x4a),
    key("AudioVolumeDown", 114, 0xe02e, 0x49),
    key("AudioVolumeUp", 115, 0xe030, 0x48),
    key("NumpadEqual", 117, 0x59, 0x51),
    // Pause has no scan code of its own that can be replayed: see input/windows.rs.
    key("Pause", 119, 0xe11d, NONE),
    key("NumpadComma", 121, 0x7e, 0x5f),
    key("Lang1", 122, 0x72, 0x68),
    key("Lang2", 123, 0x71, 0x66),
    key("IntlYen", 124, 0x7d, 0x5d),
    key("MetaLeft", 125, 0xe05b, 0x37),
    key("MetaRight", 126, 0xe05c, 0x36),
    key("ContextMenu", 127, 0xe05d, 0x6e),
    key("Help", 138, NONE, 0x72),
    key("LaunchApp2", 140, 0xe021, NONE),
    key("LaunchMail", 155, 0xe06c, NONE),
    key("BrowserFavorites", 156, 0xe066, NONE),
    key("LaunchApp1", 157, 0xe06b, NONE),
    key("BrowserBack", 158, 0xe06a, NONE),
    key("BrowserForward", 159, 0xe069, NONE),
    key("MediaTrackNext", 163, 0xe019, NONE),
    key("MediaPlayPause", 164, 0xe022, NONE),
    key("MediaTrackPrevious", 165, 0xe010, NONE),
    key("MediaStop", 166, 0xe024, NONE),
    key("BrowserHome", 172, 0xe032, NONE),
    key("BrowserRefresh", 173, 0xe067, NONE),
    key("F13", 183, 0x64, 0x69),
    key("F14", 184, 0x65, 0x6b),
    key("F15", 185, 0x66, 0x71),
    key("F16", 186, 0x67, 0x6a),
    key("F17", 187, 0x68, 0x40),
    key("F18", 188, 0x69, 0x4f),
    key("F19", 189, 0x6a, 0x50),
    key("F20", 190, 0x6b, 0x5a),
    key("F21", 191, 0x6c, NONE),
    key("F22", 192, 0x6d, NONE),
    key("F23", 193, 0x6e, NONE),
    key("F24", 194, 0x76, NONE),
    key("BrowserSearch", 217, 0xe065, NONE),
    key("MediaSelect", 226, 0xe06d, NONE),
];

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn finds_keys_by_position() {
        let key = find("KeyQ").unwrap();
        assert_eq!((key.evdev, key.scan, key.mac), (16, 0x10, 0x0c));
        assert_eq!(find("ArrowUp").unwrap().scan, 0xe048);
        assert_eq!(find("OSLeft").unwrap().code, "MetaLeft");
        assert!(find("keyq").is_none());
        assert!(find("").is_none());
        assert!(find("Power").is_none());
    }

    #[test]
    fn no_two_keys_share_a_code_on_any_system() {
        fn unique(values: Vec<u16>) {
            let real: Vec<u16> = values.into_iter().filter(|v| *v != NONE).collect();
            assert_eq!(real.iter().collect::<HashSet<_>>().len(), real.len());
        }
        unique(KEYS.iter().map(|k| k.evdev).collect());
        unique(KEYS.iter().map(|k| k.scan).collect());
        // Help and Insert are the same key on a Mac keyboard.
        unique(
            KEYS.iter()
                .filter(|k| k.code != "Help")
                .map(|k| k.mac)
                .collect(),
        );
        assert_eq!(
            KEYS.iter().map(|k| k.code).collect::<HashSet<_>>().len(),
            KEYS.len()
        );
    }

    #[test]
    fn every_key_fits_an_x11_keycode() {
        assert!(KEYS.iter().all(|k| k.evdev + 8 <= 255));
    }

    #[test]
    fn knows_the_modifiers() {
        assert_eq!(find("AltRight").unwrap().modifier(), Some(Modifier::Alt));
        assert_eq!(find("MetaLeft").unwrap().modifier(), Some(Modifier::Meta));
        assert!(!find("CapsLock").unwrap().is_modifier());
    }
}
