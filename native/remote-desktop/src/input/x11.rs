//! Input for Linux on X11, through the XTEST extension.

use std::collections::HashMap;
use std::time::Duration;

use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    BUTTON_PRESS_EVENT, BUTTON_RELEASE_EVENT, ConnectionExt as _, KEY_PRESS_EVENT,
    KEY_RELEASE_EVENT, KeyButMask, MOTION_NOTIFY_EVENT,
};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;
use x11rb::wrapper::ConnectionExt as _;

use super::run::Stop;
use super::{Backend, Bounds, Button, Notches};
use crate::keys::{self, Key};

/// How long programs get to notice that a key has a new meaning before it is
/// pressed. They re-read the keyboard when they next handle an event.
const REMAP_SETTLE: Duration = Duration::from_millis(60);

pub struct X11 {
    connection: RustConnection,
    root: u32,
    bounds: Bounds,
    wheel_x: Notches,
    wheel_y: Notches,
    /// Keycodes that mean nothing in this layout, lent to characters it has no key for.
    spare: Vec<u8>,
    /// Which spare keycode carries which keysym at the moment.
    lent: HashMap<u8, u32>,
    stop: Stop,
}

impl X11 {
    pub fn open(bounds: Bounds, stop: Stop) -> Result<X11, String> {
        let (connection, screen) =
            x11rb::connect(None).map_err(|error| format!("cannot reach the X server: {error}"))?;
        connection
            .xtest_get_version(2, 2)
            .ok()
            .and_then(|cookie| cookie.reply().ok())
            .ok_or("this X server has no XTEST extension")?;
        let root = connection.setup().roots[screen].root;
        Ok(X11 {
            connection,
            root,
            bounds,
            wheel_x: Notches::default(),
            wheel_y: Notches::default(),
            spare: Vec::new(),
            lent: HashMap::new(),
            stop,
        })
    }

    fn fake(&self, kind: u8, detail: u8, x: i16, y: i16) {
        // An error here means that the X server is gone, and this program with it.
        if self
            .connection
            .xtest_fake_input(kind, detail, 0, self.root, x, y, 0)
            .is_err()
        {
            eprintln!("the X server is gone");
            std::process::exit(1);
        }
    }

    fn press(&self, keycode: u8, down: bool) {
        let kind = if down {
            KEY_PRESS_EVENT
        } else {
            KEY_RELEASE_EVENT
        };
        self.fake(kind, keycode, 0, 0);
    }

    fn click(&self, button: u8, times: i32) {
        for _ in 0..times {
            self.fake(BUTTON_PRESS_EVENT, button, 0, 0);
            self.fake(BUTTON_RELEASE_EVENT, button, 0, 0);
        }
    }

    fn layout(&self) -> Option<Layout> {
        let setup = self.connection.setup();
        let first = setup.min_keycode;
        let count = setup.max_keycode - first + 1;
        let mapping = self
            .connection
            .get_keyboard_mapping(first, count)
            .ok()?
            .reply()
            .ok()?;
        let state = u16::from(
            self.connection
                .query_pointer(self.root)
                .ok()?
                .reply()
                .ok()?
                .mask,
        );
        Some(Layout {
            first,
            width: usize::from(mapping.keysyms_per_keycode),
            keysyms: mapping.keysyms,
            // XKB puts the layout in force in two bits of the state.
            group: usize::from(state >> 13 & 3),
            caps: state & u16::from(KeyButMask::LOCK) != 0,
        })
    }

    /// Give spare keycodes the meanings asked for. True when anything changed.
    fn lend(&mut self, keysyms: &[u32]) -> bool {
        let mut changed = false;
        for keysym in keysyms {
            if self.lent.values().any(|lent| lent == keysym) {
                continue;
            }
            let free = self
                .spare
                .iter()
                .copied()
                .find(|code| match self.lent.get(code) {
                    None => true,
                    Some(lent) => !keysyms.contains(lent),
                });
            let Some(keycode) = free else { break };
            // The same keysym with and without Shift, in both of the core groups.
            let _ = self
                .connection
                .change_keyboard_mapping(1, keycode, 4, &[*keysym; 4]);
            self.lent.insert(keycode, *keysym);
            changed = true;
        }
        changed
    }

    fn give_back(&mut self) {
        for (keycode, _) in self.lent.drain() {
            let _ = self.connection.change_keyboard_mapping(1, keycode, 1, &[0]);
        }
        let _ = self.connection.flush();
    }

    fn tap(&self, stroke: Stroke) {
        let shift = keys::find("ShiftLeft").map_or(50, |key| (key.evdev + 8) as u8);
        if stroke.shift {
            self.press(shift, true);
        }
        self.press(stroke.keycode, true);
        self.press(stroke.keycode, false);
        if stroke.shift {
            self.press(shift, false);
        }
    }

    /// The keycode a keysym was lent.
    fn borrowed(&self, keysym: u32) -> Option<Stroke> {
        self.lent
            .iter()
            .find(|(_, lent)| **lent == keysym)
            .map(|(keycode, _)| Stroke {
                keycode: *keycode,
                shift: false,
            })
    }
}

impl Backend for X11 {
    fn move_to(&mut self, x: f64, y: f64) {
        let (x, y) = self.bounds.pixel(x, y);
        self.fake(MOTION_NOTIFY_EVENT, 0, x as i16, y as i16);
    }

    fn button(&mut self, button: Button, down: bool) {
        let number = match button {
            Button::Left => 1,
            Button::Middle => 2,
            Button::Right => 3,
            Button::Back => 8,
            Button::Forward => 9,
        };
        let kind = if down {
            BUTTON_PRESS_EVENT
        } else {
            BUTTON_RELEASE_EVENT
        };
        self.fake(kind, number, 0, 0);
    }

    fn wheel(&mut self, dx: f64, dy: f64) {
        // On X11 a wheel is four buttons, clicked once per notch.
        let across = self.wheel_x.add(dx);
        let down = self.wheel_y.add(dy);
        self.click(if down > 0 { 5 } else { 4 }, down.abs());
        self.click(if across > 0 { 7 } else { 6 }, across.abs());
    }

    fn key(&mut self, key: &'static Key, down: bool, repeat: bool) {
        // The X server repeats a key that is held by itself, this one included.
        if repeat || key.evdev == keys::NONE {
            return;
        }
        self.press((key.evdev + 8) as u8, down);
    }

    fn text(&mut self, text: &str) {
        let Some(layout) = self.layout() else { return };
        if self.spare.is_empty() {
            self.spare = layout.spare();
        }
        let caps = keys::find("CapsLock").map_or(66, |key| (key.evdev + 8) as u8);
        if layout.caps {
            self.tap(Stroke {
                keycode: caps,
                shift: false,
            });
        }
        let characters: Vec<char> = text.chars().collect();
        for part in parts(&characters, &layout, self.spare.len()) {
            if self.stopped() {
                break;
            }
            let missing: Vec<u32> = part
                .iter()
                .map(|character| keysym(*character))
                .filter(|keysym| layout.stroke(*keysym).is_none())
                .collect();
            if self.lend(&missing) {
                let _ = self.connection.sync();
                std::thread::sleep(REMAP_SETTLE);
            }
            for character in part {
                let keysym = keysym(*character);
                if let Some(stroke) = layout.stroke(keysym).or_else(|| self.borrowed(keysym)) {
                    self.tap(stroke);
                }
            }
            if !self.lent.is_empty() {
                // They must have read these keys before the next part changes them.
                let _ = self.connection.sync();
                std::thread::sleep(REMAP_SETTLE);
            }
        }
        if layout.caps {
            self.tap(Stroke {
                keycode: caps,
                shift: false,
            });
        }
    }

    fn stopped(&self) -> bool {
        self.stop.is_set()
    }

    fn finish(&mut self) {
        let _ = self.connection.flush();
        // Every program is told about a new keyboard map; nobody else reads it here.
        while let Ok(Some(_)) = self.connection.poll_for_event() {}
    }
}

impl Drop for X11 {
    fn drop(&mut self) {
        self.give_back();
        let _ = self.connection.sync();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Stroke {
    keycode: u8,
    shift: bool,
}

/// What the keyboard means at the moment.
struct Layout {
    first: u8,
    width: usize,
    keysyms: Vec<u32>,
    group: usize,
    caps: bool,
}

impl Layout {
    /// How to type a character on the layout in force, with nothing but Shift.
    fn stroke(&self, keysym: u32) -> Option<Stroke> {
        // The core protocol only shows two layouts, two levels each.
        if self.group > 1 || self.width < 2 || keysym == 0 {
            return None;
        }
        self.keysyms
            .chunks(self.width)
            .enumerate()
            .find_map(|(index, row)| {
                let level = |at: usize| row.get(at).copied().unwrap_or(0);
                // A key without a second layout means the same in both.
                let offset = if level(self.group * 2) == 0 {
                    0
                } else {
                    self.group * 2
                };
                let (plain, shifted) = (level(offset), level(offset + 1));
                let shift = if plain == keysym {
                    false
                } else if shifted == keysym {
                    true
                } else {
                    return None;
                };
                Some(Stroke {
                    keycode: self.first + index as u8,
                    shift,
                })
            })
    }

    fn spare(&self) -> Vec<u8> {
        self.keysyms
            .chunks(self.width.max(1))
            .enumerate()
            .filter(|(_, row)| row.iter().all(|keysym| *keysym == 0))
            .map(|(index, _)| self.first + index as u8)
            .collect()
    }
}

/// Cut the text so that no part needs more keycodes than there are to lend.
fn parts<'a>(text: &'a [char], layout: &Layout, spare: usize) -> Vec<&'a [char]> {
    let mut parts = Vec::new();
    let mut start = 0;
    let mut wanted: Vec<u32> = Vec::new();
    for (at, character) in text.iter().enumerate() {
        let keysym = keysym(*character);
        if layout.stroke(keysym).is_some() || wanted.contains(&keysym) {
            continue;
        }
        if wanted.len() >= spare.max(1) {
            parts.push(&text[start..at]);
            start = at;
            wanted.clear();
        }
        wanted.push(keysym);
    }
    parts.push(&text[start..]);
    parts
}

/// The keysym of a character: Latin-1 as it is, everything else by its Unicode number.
fn keysym(character: char) -> u32 {
    match u32::from(character) {
        code @ (0x20..=0x7e | 0xa0..=0xff) => code,
        code => 0x0100_0000 | code,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// a A / 1 ! / nothing / z Z, and a second layout where the first key is q Q.
    fn layout(group: usize) -> Layout {
        let rows: [[u32; 4]; 4] = [
            [0x61, 0x41, 0x71, 0x51],
            [0x31, 0x21, 0, 0],
            [0, 0, 0, 0],
            [0x7a, 0x5a, 0, 0],
        ];
        Layout {
            first: 8,
            width: 4,
            keysyms: rows.concat(),
            group,
            caps: false,
        }
    }

    #[test]
    fn finds_the_key_on_the_layout_in_force() {
        let stroke = |keycode, shift| Some(Stroke { keycode, shift });
        assert_eq!(layout(0).stroke(0x61), stroke(8, false));
        assert_eq!(layout(0).stroke(0x21), stroke(9, true));
        assert_eq!(layout(0).stroke(0x71), None);
        assert_eq!(layout(1).stroke(0x71), stroke(8, false));
        assert_eq!(layout(1).stroke(0x31), stroke(9, false));
        assert_eq!(layout(2).stroke(0x61), None);
    }

    #[test]
    fn only_empty_keys_are_lent() {
        assert_eq!(layout(0).spare(), [10]);
    }

    #[test]
    fn text_is_cut_where_the_spare_keys_run_out() {
        let text: Vec<char> = "aéééaüa".chars().collect();
        let cut: Vec<String> = parts(&text, &layout(0), 1)
            .into_iter()
            .map(|part| part.iter().collect())
            .collect();
        assert_eq!(cut, ["aééea".replace('e', "é"), "üa".into()]);
        assert_eq!(parts(&text, &layout(0), 2).len(), 1);
    }

    #[test]
    fn keysyms() {
        assert_eq!(keysym('a'), 0x61);
        assert_eq!(keysym('é'), 0xe9);
        assert_eq!(keysym('€'), 0x0100_20ac);
        assert_eq!(keysym('😀'), 0x0101_f600);
    }
}
