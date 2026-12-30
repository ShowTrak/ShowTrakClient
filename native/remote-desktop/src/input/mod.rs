//! Replaying the operator's mouse and keyboard.
//!
//! `Replayer` is the part that is the same everywhere: it checks what arrives,
//! remembers what is held down so that everything can be let go of again, and
//! hands clean events to a `Backend` for the system it runs on. Keys and text are
//! never logged.

use serde_json::Value;

use crate::keys::{self, Key};

#[cfg(target_os = "linux")]
pub mod x11;

#[cfg(target_os = "macos")]
pub mod mac;

#[cfg(windows)]
pub mod windows;

#[cfg(any(windows, test))]
pub mod owed;

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub mod run;

/// One `input` message is one burst of movement. More than this is not a person.
const MAX_EVENTS: usize = 4096;
/// Characters in one pasted text.
const MAX_TEXT: usize = 100_000;
/// Notches in one wheel event.
const MAX_NOTCHES: f64 = 100.0;

/// The monitor being shown, in the coordinates the system takes input in.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Bounds {
    pub fn parse(value: &Value) -> Option<Bounds> {
        let number = |name: &str| value.get(name)?.as_f64().filter(|n| n.abs() <= 1_000_000.0);
        let bounds = Bounds {
            x: number("x")?,
            y: number("y")?,
            width: number("width")?,
            height: number("height")?,
        };
        (bounds.width >= 1.0 && bounds.height >= 1.0).then_some(bounds)
    }

    /// The pixel a fraction falls on. Never outside the monitor.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    pub fn pixel(&self, x: f64, y: f64) -> (i32, i32) {
        let place = |at: f64, start: f64, size: f64| {
            (start + (at.clamp(0.0, 1.0) * size).floor().min(size.floor() - 1.0)) as i32
        };
        (place(x, self.x, self.width), place(y, self.y, self.height))
    }
}

/// Mouse buttons, numbered as in `MouseEvent.button`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Button {
    Left = 0,
    Middle = 1,
    Right = 2,
    Back = 3,
    Forward = 4,
}

const BUTTONS: [Button; 5] = [
    Button::Left,
    Button::Middle,
    Button::Right,
    Button::Back,
    Button::Forward,
];

/// What a system has to be able to do. Positions are fractions of the monitor.
pub trait Backend {
    fn move_to(&mut self, x: f64, y: f64);
    fn button(&mut self, button: Button, down: bool);
    /// Notches; positive is down and right.
    fn wheel(&mut self, dx: f64, dy: f64);
    /// `repeat`: the key was already down.
    fn key(&mut self, key: &'static Key, down: bool, repeat: bool);
    /// Characters as text. Never a control character: those come as keys.
    fn text(&mut self, text: &str);
    /// The end of one message.
    fn finish(&mut self) {}
    /// Let go of what could not be let go of before. True while something is left.
    fn settle(&mut self) -> bool {
        false
    }
    /// The session is over: see to what is left of that without it.
    fn leave(&mut self) {}
    /// Put this text in as a whole, where typing it does not work. False: type it.
    fn insert(&mut self, _text: &str) -> bool {
        false
    }
    /// Whether to break off a text that is still being typed.
    fn stopped(&self) -> bool {
        false
    }
}

#[derive(Debug, PartialEq)]
pub enum Event<'a> {
    Move {
        x: f64,
        y: f64,
    },
    Button {
        button: Button,
        down: bool,
        x: f64,
        y: f64,
    },
    Wheel {
        dx: f64,
        dy: f64,
    },
    Key {
        key: &'static Key,
        down: bool,
    },
    Text(&'a str),
}

/// Anything that is not exactly an event is dropped, not guessed at.
pub fn parse_event(value: &Value) -> Option<Event<'_>> {
    let fraction = |name: &str| value.get(name)?.as_f64().map(|n| n.clamp(0.0, 1.0));
    let notches = |name: &str| {
        value
            .get(name)?
            .as_f64()
            .map(|n| n.clamp(-MAX_NOTCHES, MAX_NOTCHES))
    };
    Some(match value.get("t")?.as_str()? {
        "m" => Event::Move {
            x: fraction("x")?,
            y: fraction("y")?,
        },
        "b" => Event::Button {
            button: *BUTTONS.get(usize::try_from(value.get("b")?.as_u64()?).ok()?)?,
            down: value.get("d")?.as_bool()?,
            x: fraction("x")?,
            y: fraction("y")?,
        },
        "w" => Event::Wheel {
            dx: notches("dx")?,
            dy: notches("dy")?,
        },
        "k" => Event::Key {
            key: keys::find(value.get("c")?.as_str()?)?,
            down: value.get("d")?.as_bool()?,
        },
        "x" => Event::Text(value.get("s")?.as_str()?),
        _ => return None,
    })
}

pub struct Replayer<B: Backend> {
    backend: B,
    keys: Vec<&'static Key>,
    buttons: Vec<Button>,
}

impl<B: Backend> Replayer<B> {
    pub fn new(backend: B) -> Self {
        Replayer {
            backend,
            keys: Vec::new(),
            buttons: Vec::new(),
        }
    }

    #[cfg(test)]
    pub fn backend(&mut self) -> &mut B {
        &mut self.backend
    }

    #[cfg(all(test, not(windows)))]
    pub fn into_backend(self) -> B {
        self.backend
    }

    /// Replay the `events` of one message.
    pub fn apply(&mut self, events: &Value) {
        let Some(events) = events.as_array() else {
            return;
        };
        for event in events.iter().take(MAX_EVENTS).filter_map(parse_event) {
            self.replay(event);
        }
        self.backend.finish();
    }

    fn replay(&mut self, event: Event) {
        match event {
            Event::Move { x, y } => self.backend.move_to(x, y),
            Event::Button { button, down, x, y } => {
                let held = self.buttons.contains(&button);
                self.backend.move_to(x, y);
                if down == held {
                    return;
                }
                self.backend.button(button, down);
                if down {
                    self.buttons.push(button);
                } else {
                    self.buttons.retain(|other| *other != button);
                }
            }
            Event::Wheel { dx, dy } => self.backend.wheel(dx, dy),
            Event::Key { key, down } => {
                let held = self.keys.contains(&key);
                // A key that was never pressed from here may be held by somebody at
                // the machine: letting go of it is not ours to do.
                if !down && !held {
                    return;
                }
                self.backend.key(key, down, held && down);
                if !down {
                    self.keys.retain(|other| *other != key);
                } else if !held {
                    self.keys.push(key);
                }
            }
            Event::Text(text) => self.type_text(text),
        }
    }

    /// Modifiers held at the time (Ctrl, from the Ctrl+V that pasted) would turn
    /// the text into shortcuts, so they are let go of around it.
    fn type_text(&mut self, text: &str) {
        let modifiers: Vec<&'static Key> = self
            .keys
            .iter()
            .copied()
            .filter(|key| key.is_modifier())
            .collect();
        for key in &modifiers {
            self.backend.key(key, false, false);
        }
        let pieces = if self.backend.insert(text) {
            Vec::new()
        } else {
            split_text(text)
        };
        for piece in pieces {
            if self.backend.stopped() {
                break;
            }
            match piece {
                Piece::Plain(plain) => self.backend.text(plain),
                Piece::Key(code) => {
                    if let Some(key) = keys::find(code) {
                        self.backend.key(key, true, false);
                        self.backend.key(key, false, false);
                    }
                }
            }
        }
        for key in &modifiers {
            self.backend.key(key, true, false);
        }
    }

    /// Let go of everything held down from here.
    pub fn release(&mut self) {
        if self.keys.is_empty() && self.buttons.is_empty() {
            return;
        }
        for button in std::mem::take(&mut self.buttons) {
            self.backend.button(button, false);
        }
        // Ordinary keys before modifiers, so that nothing is seen without its Ctrl.
        let mut keys = std::mem::take(&mut self.keys);
        keys.sort_by_key(|key| key.is_modifier());
        for key in keys {
            self.backend.key(key, false, false);
        }
        self.backend.finish();
    }

    /// Whether anything that was let go of may still be down on the machine: it is worth
    /// asking again soon.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn settle(&mut self) -> bool {
        self.backend.settle()
    }

    /// The end of the session: nothing stays down because of it.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn leave(&mut self) {
        self.release();
        self.backend.leave();
    }
}

#[derive(Debug, PartialEq)]
enum Piece<'a> {
    Plain(&'a str),
    Key(&'static str),
}

/// Line ends and tabs are keys, other control characters are dropped.
fn split_text(text: &str) -> Vec<Piece<'_>> {
    let end = text
        .char_indices()
        .nth(MAX_TEXT)
        .map_or(text.len(), |(at, _)| at);
    let mut pieces = Vec::new();
    let mut rest = &text[..end];
    while let Some(at) = rest.find(char::is_control) {
        if at > 0 {
            pieces.push(Piece::Plain(&rest[..at]));
        }
        let control = rest[at..].chars().next().unwrap_or('\0');
        rest = &rest[at + control.len_utf8()..];
        match control {
            '\r' => {
                rest = rest.strip_prefix('\n').unwrap_or(rest);
                pieces.push(Piece::Key("Enter"));
            }
            '\n' => pieces.push(Piece::Key("Enter")),
            '\t' => pieces.push(Piece::Key("Tab")),
            _ => {}
        }
    }
    if !rest.is_empty() {
        pieces.push(Piece::Plain(rest));
    }
    pieces
}

/// Wheels that only turn in whole notches: keeps what is left over.
#[derive(Default)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub struct Notches(f64);

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
impl Notches {
    pub fn add(&mut self, amount: f64) -> i32 {
        // Turning the other way starts afresh instead of paying the rest back.
        if self.0 * amount < 0.0 {
            self.0 = 0.0;
        }
        self.0 += amount;
        let whole = self.0.trunc();
        self.0 -= whole;
        whole as i32
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[derive(Default)]
    struct Recorder(Vec<String>);

    impl Backend for Recorder {
        fn move_to(&mut self, x: f64, y: f64) {
            self.0.push(format!("move {x} {y}"));
        }
        fn button(&mut self, button: Button, down: bool) {
            self.0.push(format!("{button:?} {down}"));
        }
        fn wheel(&mut self, dx: f64, dy: f64) {
            self.0.push(format!("wheel {dx} {dy}"));
        }
        fn key(&mut self, key: &'static Key, down: bool, repeat: bool) {
            let what = if repeat {
                "repeat"
            } else if down {
                "down"
            } else {
                "up"
            };
            self.0.push(format!("{} {what}", key.code));
        }
        fn text(&mut self, text: &str) {
            self.0.push(format!("text {text}"));
        }
    }

    fn replay(events: Value) -> (Replayer<Recorder>, Vec<String>) {
        let mut replayer = Replayer::new(Recorder::default());
        replayer.apply(&events);
        let log = std::mem::take(&mut replayer.backend().0);
        (replayer, log)
    }

    #[test]
    fn a_position_never_leaves_the_monitor() {
        let bounds =
            Bounds::parse(&json!({"x": -1920, "y": 40, "width": 1920, "height": 1080})).unwrap();
        assert_eq!(bounds.pixel(0.0, 0.0), (-1920, 40));
        assert_eq!(bounds.pixel(1.0, 1.0), (-1, 1119));
        assert_eq!(bounds.pixel(7.0, -3.0), (-1, 40));
        assert_eq!(bounds.pixel(0.5, 0.5), (-960, 580));
    }

    #[test]
    fn bounds_that_make_no_sense_are_refused() {
        for bad in [
            json!(null),
            json!({"x": 0, "y": 0, "width": 0, "height": 10}),
            json!({"x": 0, "y": 0, "width": 10}),
            json!({"x": "0", "y": 0, "width": 10, "height": 10}),
            json!({"x": 0, "y": 0, "width": 1e300, "height": 10}),
        ] {
            assert!(Bounds::parse(&bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn replays_the_mouse() {
        let (_, log) = replay(json!([
            {"t": "m", "x": 0.25, "y": 0.5},
            {"t": "b", "b": 0, "d": true, "x": 0.5, "y": 0.5},
            {"t": "b", "b": 0, "d": false, "x": 2, "y": -1},
            {"t": "w", "dx": 0, "dy": 1.5},
        ]));
        assert_eq!(
            log,
            [
                "move 0.25 0.5",
                "move 0.5 0.5",
                "Left true",
                "move 1 0",
                "Left false",
                "wheel 0 1.5"
            ]
        );
    }

    #[test]
    fn drops_what_is_not_an_event() {
        let (_, log) = replay(json!([
            null, 1, "m", [],
            {"t": "m", "x": "0.5", "y": 0.5},
            {"t": "m", "x": 0.5},
            {"t": "b", "b": 5, "d": true, "x": 0, "y": 0},
            {"t": "b", "b": -1, "d": true, "x": 0, "y": 0},
            {"t": "b", "b": 0, "d": 1, "x": 0, "y": 0},
            {"t": "k", "c": "Power", "d": true},
            {"t": "k", "c": 30, "d": true},
            {"t": "x", "s": 5},
            {"t": "z"},
        ]));
        assert!(log.is_empty(), "{log:?}");
        assert!(replay(json!({"t": "m"})).1.is_empty());
    }

    #[test]
    fn a_held_key_repeats_and_an_unknown_release_is_ignored() {
        let (_, log) = replay(json!([
            {"t": "k", "c": "KeyA", "d": true},
            {"t": "k", "c": "KeyA", "d": true},
            {"t": "k", "c": "KeyA", "d": false},
            {"t": "k", "c": "KeyA", "d": false},
            {"t": "b", "b": 2, "d": false, "x": 0, "y": 0},
        ]));
        assert_eq!(log, ["KeyA down", "KeyA repeat", "KeyA up", "move 0 0"]);
    }

    #[test]
    fn release_lets_go_of_everything_once_modifiers_last() {
        let (mut replayer, _) = replay(json!([
            {"t": "k", "c": "ControlLeft", "d": true},
            {"t": "k", "c": "KeyC", "d": true},
            {"t": "b", "b": 0, "d": true, "x": 0, "y": 0},
        ]));
        replayer.release();
        assert_eq!(
            replayer.backend().0,
            ["Left false", "KeyC up", "ControlLeft up"]
        );
        replayer.release();
        assert_eq!(replayer.backend().0.len(), 3);
    }

    #[test]
    fn text_is_typed_without_the_modifiers_held() {
        let (_, log) = replay(json!([
            {"t": "k", "c": "ControlLeft", "d": true},
            {"t": "x", "s": "Zoë\r\n\tb\u{7}c\n"},
        ]));
        assert_eq!(
            log,
            [
                "ControlLeft down",
                "ControlLeft up",
                "text Zoë",
                "Enter down",
                "Enter up",
                "Tab down",
                "Tab up",
                "text b",
                "text c",
                "Enter down",
                "Enter up",
                "ControlLeft down"
            ]
        );
    }

    #[test]
    fn text_has_a_limit_and_is_not_cut_inside_a_character() {
        let long = "é".repeat(MAX_TEXT + 5);
        let pieces = split_text(&long);
        assert_eq!(pieces, [Piece::Plain(&long[..MAX_TEXT * 2])]);
    }

    #[test]
    fn wheels_keep_the_fraction() {
        let mut notches = Notches::default();
        assert_eq!(notches.add(0.5), 0);
        assert_eq!(notches.add(0.75), 1);
        assert_eq!(notches.add(0.75), 1);
        assert_eq!(notches.add(-0.5), 0);
        assert_eq!(notches.add(-0.5), -1);
    }
}
