//! Input for macOS, through Quartz events. Needs the Accessibility permission. The
//! Client checks it before it starts this, and it is checked here again: posting an
//! event without it makes macOS ask for it, on a screen an audience may be watching.
//!
//! What a Mac expects that other systems work out by themselves:
//!   - moving with a button down is a "dragged" event of that button;
//!   - a movement says how far it went, which is all a 3D view looks at;
//!   - a double click is a click that says it is the second one;
//!   - a key says which modifiers are down with it.

use std::cell::Cell;
use std::time::{Duration, Instant};

use core_graphics::event::{
    CGEvent, CGEventFlags, CGEventTapLocation, CGEventType, CGMouseButton, EventField,
    ScrollEventUnit,
};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use core_graphics::geometry::CGPoint;

use super::run::Stop;
use super::{Backend, Bounds, Button};
use crate::keys::{self, Key, Modifier};

/// The system's own default for how close together two clicks are.
const DOUBLE_CLICK: Duration = Duration::from_millis(500);
/// Points the pointer may move between them.
const DOUBLE_CLICK_REACH: f64 = 4.0;
/// Pixels scrolled per notch. The operator's window counts this many as one for a
/// touchpad, so what is scrolled there and here is the same distance.
const NOTCH_PIXELS: f64 = 100.0;
/// For the last events to be on their way before the program ends: those of one
/// that is gone may be dropped, and the last ones let go of the keys.
const LAST_EVENTS: Duration = Duration::from_millis(50);

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    /// Whether events may be posted. Only reads, unlike `CGRequestPostEventAccess`.
    safe fn CGPreflightPostEventAccess() -> bool;
    safe fn CGEventSourceKeyState(state: CGEventSourceStateID, key: u16) -> bool;
    safe fn CGEventSourceButtonState(state: CGEventSourceStateID, button: u32) -> bool;
}

/// Whether macOS lets this press keys and move the pointer. Only reads.
pub fn is_allowed() -> bool {
    CGPreflightPostEventAccess()
}

/// `release`: let go of everything that is down, for after a session that was cut off
/// before it could do so itself. What somebody at the machine holds down at that moment
/// goes up as well, which beats a Command key that is stuck.
pub fn release() -> Result<(), String> {
    let nowhere = Bounds {
        x: 0.0,
        y: 0.0,
        width: 1.0,
        height: 1.0,
    };
    let mut mac = Mac::open(nowhere, Stop::default())?;
    // Where the pointer is: letting go of a button must not move it.
    mac.at = CGEvent::new(mac.source.clone())
        .ok()
        .map(|event| event.location());
    let now = CGEventSourceStateID::HIDSystemState;
    let buttons = [
        (Button::Left, 0),
        (Button::Right, 1),
        (Button::Middle, 2),
        (Button::Back, 3),
        (Button::Forward, 4),
    ];
    for (button, _) in buttons
        .into_iter()
        .filter(|(_, number)| CGEventSourceButtonState(now, *number))
    {
        mac.button(button, false);
    }
    // Caps Lock is on or off, not up or down.
    let keys = keys::all().filter(|key| key.mac != keys::NONE && key.code != "CapsLock");
    for key in keys.filter(|key| CGEventSourceKeyState(now, key.mac)) {
        mac.keyboard(key.mac, false, false);
    }
    Ok(())
}

pub struct Mac {
    source: CGEventSource,
    /// Where events go: to the system, or to a test.
    post: Box<dyn Fn(CGEvent)>,
    posted: Cell<bool>,
    bounds: Bounds,
    /// Where the pointer was last put. None before the first time.
    at: Option<CGPoint>,
    /// Pressed buttons, the oldest first: that is the one a drag belongs to.
    pressed: Vec<Button>,
    clicks: Clicks,
    modifiers: Vec<&'static Key>,
    caps: bool,
    scroll: (f64, f64),
    stop: Stop,
}

impl Mac {
    pub fn open(bounds: Bounds, stop: Stop) -> Result<Mac, String> {
        if !is_allowed() {
            return Err("macOS does not allow input: Accessibility has not been given".into());
        }
        let post = Box::new(|event: CGEvent| event.post(CGEventTapLocation::HID));
        let mut mac = Mac::posting_to(bounds, post)?;
        mac.stop = stop;
        Ok(mac)
    }

    fn posting_to(bounds: Bounds, post: Box<dyn Fn(CGEvent)>) -> Result<Mac, String> {
        let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState)
            .map_err(|()| "macOS gave no source for input events")?;
        Ok(Mac {
            source,
            post,
            posted: Cell::new(false),
            bounds,
            at: None,
            pressed: Vec::new(),
            clicks: Clicks::default(),
            modifiers: Vec::new(),
            caps: false,
            scroll: (0.0, 0.0),
            stop: Stop::default(),
        })
    }

    fn post(&self, event: CGEvent) {
        self.posted.set(true);
        (self.post)(event);
    }

    fn place(&self) -> CGPoint {
        self.at
            .unwrap_or_else(|| CGPoint::new(self.bounds.x, self.bounds.y))
    }

    fn flags(&self) -> CGEventFlags {
        let mut flags = CGEventFlags::CGEventFlagNull;
        for key in &self.modifiers {
            flags |= match key.modifier() {
                Some(Modifier::Shift) => CGEventFlags::CGEventFlagShift,
                Some(Modifier::Control) => CGEventFlags::CGEventFlagControl,
                Some(Modifier::Alt) => CGEventFlags::CGEventFlagAlternate,
                Some(Modifier::Meta) => CGEventFlags::CGEventFlagCommand,
                None => CGEventFlags::CGEventFlagNull,
            } | side(key.code);
        }
        if self.caps {
            flags |= CGEventFlags::CGEventFlagAlphaShift;
        }
        flags
    }

    /// `moved`: how far the pointer went with this event, in points.
    fn mouse(&self, kind: CGEventType, button: Button, clicks: i64, moved: (f64, f64)) {
        // The middle button and the two at the side are all "other", told apart by number.
        let named = match button {
            Button::Left => CGMouseButton::Left,
            Button::Right => CGMouseButton::Right,
            _ => CGMouseButton::Center,
        };
        let Ok(event) = CGEvent::new_mouse_event(self.source.clone(), kind, self.place(), named)
        else {
            return;
        };
        let number = match button {
            Button::Left => 0,
            Button::Right => 1,
            Button::Middle => 2,
            Button::Back => 3,
            Button::Forward => 4,
        };
        event.set_integer_value_field(EventField::MOUSE_EVENT_BUTTON_NUMBER, number);
        event.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, clicks);
        event.set_integer_value_field(EventField::MOUSE_EVENT_DELTA_X, moved.0.round() as i64);
        event.set_integer_value_field(EventField::MOUSE_EVENT_DELTA_Y, moved.1.round() as i64);
        event.set_flags(self.flags());
        self.post(event);
    }

    fn keyboard(&self, keycode: u16, down: bool, repeat: bool) {
        let Ok(event) = CGEvent::new_keyboard_event(self.source.clone(), keycode, down) else {
            return;
        };
        if repeat {
            event.set_integer_value_field(EventField::KEYBOARD_EVENT_AUTOREPEAT, 1);
        }
        // The system marks arrows, F-keys and the keypad as a real keyboard does, and
        // some shortcuts are not recognised without that. It also adds what is down at the
        // machine itself, a modifier or an arrow, which is not what the operator holds.
        event.set_flags(self.flags() | (event.get_flags() & marks(keycode)));
        self.post(event);
    }
}

/// The marks a key has by itself, whatever else is down: as macOS 26 gives them.
fn marks(keycode: u16) -> CGEventFlags {
    let function = CGEventFlags::CGEventFlagSecondaryFn;
    let keypad = CGEventFlags::CGEventFlagNumericPad;
    match keycode {
        // The four arrows.
        0x7b..=0x7e => function | keypad,
        // Help, which is Insert on other keyboards.
        0x72 => function | CGEventFlags::CGEventFlagHelp,
        // Home, Page Up, Delete, End and Page Down.
        0x73 | 0x74 | 0x75 | 0x77 | 0x79 => function,
        // F1 to F19, and Num Lock, which is Clear on a Mac.
        0x7a | 0x78 | 0x63 | 0x76 | 0x60 | 0x61 | 0x62 | 0x64 | 0x65 | 0x6d | 0x67 | 0x6f
        | 0x69 | 0x6b | 0x71 | 0x6a | 0x40 | 0x4f | 0x50 | 0x47 => function,
        0x41 | 0x43 | 0x45 | 0x4b | 0x4c | 0x4e | 0x51..=0x59 | 0x5b | 0x5c => keypad,
        _ => CGEventFlags::CGEventFlagNull,
    }
}

/// Which of the two keys of a modifier is down: what `NX_DEVICELSHIFTKEYMASK` and the
/// like are. Programs that tell left from right look at this and not at the key.
fn side(code: &str) -> CGEventFlags {
    CGEventFlags::from_bits_retain(match code {
        "ControlLeft" => 0x1,
        "ShiftLeft" => 0x2,
        "ShiftRight" => 0x4,
        "MetaLeft" => 0x8,
        "MetaRight" => 0x10,
        "AltLeft" => 0x20,
        "AltRight" => 0x40,
        "ControlRight" => 0x2000,
        _ => 0,
    })
}

impl Backend for Mac {
    fn move_to(&mut self, x: f64, y: f64) {
        // Points, not pixels, so half of one is a real place on a Retina screen.
        let place = |at: f64, start: f64, size: f64| start + (at * size).min(size - 0.5);
        let to = CGPoint::new(
            place(x, self.bounds.x, self.bounds.width),
            place(y, self.bounds.y, self.bounds.height),
        );
        let from = self.at.replace(to).unwrap_or(to);
        let moved = (to.x - from.x, to.y - from.y);
        // Every button says where it is, so letting go of one comes through here
        // too. A drag that went nowhere is not something a real mouse does, and a
        // program may take it for the start of one.
        if !self.pressed.is_empty() && moved == (0.0, 0.0) {
            return;
        }
        let clicks = self.clicks.count;
        match self.pressed.first() {
            None => self.mouse(CGEventType::MouseMoved, Button::Left, 0, moved),
            Some(Button::Left) => {
                self.mouse(CGEventType::LeftMouseDragged, Button::Left, clicks, moved)
            }
            Some(Button::Right) => {
                self.mouse(CGEventType::RightMouseDragged, Button::Right, 0, moved)
            }
            Some(other) => self.mouse(CGEventType::OtherMouseDragged, *other, 0, moved),
        }
    }

    fn button(&mut self, button: Button, down: bool) {
        let clicks = if down {
            self.pressed.push(button);
            let at = self.place();
            self.clicks.press(button, (at.x, at.y), Instant::now())
        } else {
            self.pressed.retain(|other| *other != button);
            self.clicks.count
        };
        let kind = match (button, down) {
            (Button::Left, true) => CGEventType::LeftMouseDown,
            (Button::Left, false) => CGEventType::LeftMouseUp,
            (Button::Right, true) => CGEventType::RightMouseDown,
            (Button::Right, false) => CGEventType::RightMouseUp,
            (_, true) => CGEventType::OtherMouseDown,
            (_, false) => CGEventType::OtherMouseUp,
        };
        self.mouse(kind, button, clicks, (0.0, 0.0));
    }

    fn wheel(&mut self, dx: f64, dy: f64) {
        self.scroll.0 += dx * NOTCH_PIXELS;
        self.scroll.1 += dy * NOTCH_PIXELS;
        let (across, down) = (self.scroll.0.trunc(), self.scroll.1.trunc());
        self.scroll.0 -= across;
        self.scroll.1 -= down;
        if across == 0.0 && down == 0.0 {
            return;
        }
        // Quartz counts up and left as positive.
        if let Ok(event) = CGEvent::new_scroll_event(
            self.source.clone(),
            ScrollEventUnit::PIXEL,
            2,
            -down as i32,
            -across as i32,
            0,
        ) {
            event.set_flags(self.flags());
            self.post(event);
        }
    }

    fn key(&mut self, key: &'static Key, down: bool, repeat: bool) {
        if key.mac == keys::NONE {
            return;
        }
        if key.is_modifier() {
            self.modifiers.retain(|other| *other != key);
            if down {
                self.modifiers.push(key);
            }
        }
        if key.code == "CapsLock" && down && !repeat {
            self.caps = !self.caps;
        }
        self.keyboard(key.mac, down, repeat);
    }

    fn text(&mut self, text: &str) {
        // One event per character: some programs only read the first of a longer one.
        for character in text.chars() {
            if self.stopped() {
                break;
            }
            let mut units = [0u16; 2];
            let units = character.encode_utf16(&mut units);
            for down in [true, false] {
                if let Ok(event) = CGEvent::new_keyboard_event(self.source.clone(), 0, down) {
                    event.set_flags(CGEventFlags::CGEventFlagNull);
                    event.set_string_from_utf16_unchecked(units);
                    self.post(event);
                }
            }
            // The window server drops events that come faster than this.
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    fn stopped(&self) -> bool {
        self.stop.is_set()
    }
}

impl Drop for Mac {
    fn drop(&mut self) {
        if self.posted.get() {
            std::thread::sleep(LAST_EVENTS);
        }
    }
}

/// Counts clicks that belong together.
#[derive(Default)]
struct Clicks {
    count: i64,
    last: Option<(Button, (f64, f64), Instant)>,
}

impl Clicks {
    fn press(&mut self, button: Button, at: (f64, f64), now: Instant) -> i64 {
        let again = self.last.is_some_and(|(last, place, when)| {
            last == button
                && now.duration_since(when) <= DOUBLE_CLICK
                && (place.0 - at.0).abs() <= DOUBLE_CLICK_REACH
                && (place.1 - at.1).abs() <= DOUBLE_CLICK_REACH
        });
        self.count = if again { self.count + 1 } else { 1 };
        self.last = Some((button, at, now));
        self.count
    }
}

#[cfg(test)]
mod tests {
    //! The events are made for real and read back. None is ever posted.
    use std::io::{BufReader, Write};
    use std::rc::Rc;

    use serde_json::{Value, json};

    use super::super::Replayer;
    use super::super::run::serve;
    use super::*;

    const SECOND_SCREEN: Bounds = Bounds {
        x: -1920.0,
        y: -200.0,
        width: 1920.0,
        height: 1080.0,
    };

    type Posted = Rc<std::cell::RefCell<Vec<CGEvent>>>;

    fn replayer() -> (Replayer<Mac>, Posted) {
        let posted = Posted::default();
        let kept = posted.clone();
        let mac = Mac::posting_to(
            SECOND_SCREEN,
            Box::new(move |event| kept.borrow_mut().push(event)),
        );
        (Replayer::new(mac.unwrap()), posted)
    }

    fn replay(events: Value) -> Vec<CGEvent> {
        let (mut replayer, posted) = replayer();
        replayer.apply(&events);
        posted.take()
    }

    fn kinds(events: &[CGEvent]) -> Vec<u32> {
        events.iter().map(|event| event.get_type() as u32).collect()
    }

    const DOWN: u32 = CGEventType::LeftMouseDown as u32;
    const UP: u32 = CGEventType::LeftMouseUp as u32;
    const MOVED: u32 = CGEventType::MouseMoved as u32;
    const DRAGGED: u32 = CGEventType::LeftMouseDragged as u32;

    fn button(down: bool, x: f64, y: f64) -> Value {
        json!({"t": "b", "b": 0, "d": down, "x": x, "y": y})
    }

    #[test]
    fn a_long_text_ends_as_soon_as_the_caller_is_gone() {
        let (reader, mut writer) = std::io::pipe().unwrap();
        let caller = std::thread::spawn(move || {
            let events = json!([
                {"t": "k", "c": "ControlLeft", "d": true},
                {"t": "x", "s": "a".repeat(20_000)},
            ]);
            let bounds = json!({"x": 0, "y": 0, "width": 800, "height": 600});
            writeln!(writer, "{}", json!({"t": "init", "bounds": bounds})).unwrap();
            writeln!(writer, "{}", json!({"t": "input", "events": events})).unwrap();
            std::thread::sleep(Duration::from_millis(100));
            Instant::now()
        });
        let posted: Rc<std::cell::RefCell<Vec<(Instant, u32)>>> = Rc::default();
        let kept = posted.clone();
        serve(BufReader::new(reader), |bounds, stop| {
            let post = Box::new(move |event: CGEvent| {
                let kind = event.get_type() as u32;
                kept.borrow_mut().push((Instant::now(), kind));
            });
            let mut mac = Mac::posting_to(bounds, post)?;
            mac.stop = stop;
            Ok(mac)
        })
        .unwrap();
        let gone = caller.join().unwrap();
        let posted = posted.borrow();
        let (last, kind) = *posted.last().unwrap();
        let late = last.saturating_duration_since(gone);
        println!("{} events, the last {late:?} after the end", posted.len());
        assert!((3..4_000).contains(&posted.len()));
        assert!(
            late < Duration::from_millis(100),
            "still typing after {late:?}"
        );
        // The key that was held is let go of, and that is the last there is.
        assert_eq!(kind, CGEventType::FlagsChanged as u32);
    }

    #[test]
    fn a_position_is_on_the_monitor_shown_also_left_of_and_above_the_first() {
        let events = replay(json!([
            {"t": "m", "x": 0, "y": 0},
            {"t": "m", "x": 0.5, "y": 0.5},
            {"t": "m", "x": 1, "y": 1},
        ]));
        let at: Vec<(f64, f64)> = events
            .iter()
            .map(|event| (event.location().x, event.location().y))
            .collect();
        assert_eq!(at, [(-1920.0, -200.0), (-960.0, 340.0), (-0.5, 879.5)]);
        let moved = |event: &CGEvent| {
            (
                event.get_integer_value_field(EventField::MOUSE_EVENT_DELTA_X),
                event.get_integer_value_field(EventField::MOUSE_EVENT_DELTA_Y),
            )
        };
        assert_eq!(moved(&events[0]), (0, 0));
        assert_eq!(moved(&events[1]), (960, 540));
    }

    #[test]
    fn a_click_without_movement_is_no_drag_and_a_drag_is() {
        let click = replay(json!([button(true, 0.5, 0.5), button(false, 0.5, 0.5)]));
        assert_eq!(kinds(&click), [MOVED, DOWN, UP]);
        let drag = replay(json!([
            button(true, 0.5, 0.5),
            {"t": "m", "x": 0.6, "y": 0.5},
            button(false, 0.7, 0.5),
        ]));
        assert_eq!(kinds(&drag), [MOVED, DOWN, DRAGGED, DRAGGED, UP]);
    }

    #[test]
    fn a_second_click_in_the_same_place_says_it_is_the_second() {
        let count = |events: Vec<CGEvent>| -> Vec<i64> {
            events
                .iter()
                .filter(|event| [DOWN, UP].contains(&(event.get_type() as u32)))
                .map(|event| event.get_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE))
                .collect()
        };
        let twice = |x: f64| {
            json!([
                button(true, 0.5, 0.5),
                button(false, 0.5, 0.5),
                button(true, x, 0.5),
                button(false, x, 0.5),
            ])
        };
        assert_eq!(count(replay(twice(0.501))), [1, 1, 2, 2]);
        assert_eq!(count(replay(twice(0.6))), [1, 1, 1, 1]);
    }

    #[test]
    fn keys_carry_the_modifiers_that_are_down() {
        let events = replay(json!([
            {"t": "k", "c": "MetaLeft", "d": true},
            {"t": "k", "c": "KeyC", "d": true},
            {"t": "k", "c": "KeyC", "d": false},
            {"t": "k", "c": "MetaLeft", "d": false},
            {"t": "k", "c": "ArrowUp", "d": true},
        ]));
        let command = CGEventFlags::CGEventFlagCommand | side("MetaLeft");
        let flags: Vec<CGEventFlags> = events.iter().map(CGEvent::get_flags).collect();
        let none = CGEventFlags::CGEventFlagNull;
        let arrow = CGEventFlags::CGEventFlagSecondaryFn | CGEventFlags::CGEventFlagNumericPad;
        assert_eq!(flags, [command, command, command, none, arrow]);
        assert_eq!(
            events[0].get_type() as u32,
            CGEventType::FlagsChanged as u32
        );
        assert_eq!(events[1].get_type() as u32, CGEventType::KeyDown as u32);
    }

    #[test]
    fn only_a_key_that_has_marks_is_marked() {
        let named = |code: &str| marks(crate::keys::find(code).unwrap().mac);
        let function = CGEventFlags::CGEventFlagSecondaryFn;
        let keypad = CGEventFlags::CGEventFlagNumericPad;
        for code in ["KeyA", "Digit1", "Enter", "Space", "Backspace", "Tab"] {
            assert_eq!(named(code), CGEventFlags::CGEventFlagNull, "{code}");
        }
        for code in ["F1", "F5", "F12", "Home", "PageDown", "Delete", "NumLock"] {
            assert_eq!(named(code), function, "{code}");
        }
        for code in ["Numpad0", "Numpad9", "NumpadEnter", "NumpadDecimal"] {
            assert_eq!(named(code), keypad, "{code}");
        }
        assert_eq!(named("ArrowLeft"), function | keypad);
    }

    #[test]
    fn a_notch_down_and_right_scrolls_down_and_right() {
        // Quartz counts up and left as positive.
        let events =
            replay(json!([{"t": "w", "dx": 2, "dy": 1}, {"t": "w", "dx": 0, "dy": 0.005}]));
        assert_eq!(events.len(), 1, "less than a pixel waits for more");
        let turned = |field| events[0].get_integer_value_field(field);
        assert_eq!(
            turned(EventField::SCROLL_WHEEL_EVENT_POINT_DELTA_AXIS_1),
            -100
        );
        assert_eq!(
            turned(EventField::SCROLL_WHEEL_EVENT_POINT_DELTA_AXIS_2),
            -200
        );
    }

    #[test]
    fn the_end_lets_go_of_what_is_held() {
        let (mut replayer, posted) = replayer();
        replayer.apply(&json!([
            {"t": "k", "c": "ShiftLeft", "d": true},
            button(true, 0.5, 0.5),
        ]));
        posted.take();
        replayer.release();
        let events = posted.take();
        let none = CGEventFlags::CGEventFlagNull;
        assert_eq!(kinds(&events), [UP, CGEventType::FlagsChanged as u32]);
        assert_eq!(events[1].get_flags(), none);
    }
}
