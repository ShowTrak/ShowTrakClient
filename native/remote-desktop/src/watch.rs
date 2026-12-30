//! `showtrak-desktop watch` (Linux on X11): says when something on the screen changes.
//!
//! The capture on X11 cannot tell: it copies the whole screen, many times a second,
//! to find out that nothing happened. Asked with `{"t":"watch","bounds":{...}}`, this
//! answers `{"t":"watching"}` and then, once, `{"t":"changed"}`: the next time anything
//! is drawn on that monitor, or the mouse is moved on it or changes its shape. In
//! between it sleeps, and until it is asked again it hears nothing from the X server
//! either.

use std::sync::Mutex;

use serde_json::json;
use x11rb::connection::Connection;
use x11rb::errors::{ConnectionError, ReplyError};
use x11rb::protocol::Event;
use x11rb::protocol::damage::{ConnectionExt as _, ReportLevel};
use x11rb::protocol::xfixes::{ConnectionExt as _, CursorNotifyMask};
use x11rb::protocol::xinput::{ConnectionExt as _, Device, EventMask, XIEventMask};
use x11rb::protocol::xproto::{ConnectionExt as _, Rectangle};
use x11rb::rust_connection::RustConnection;

use crate::input::Bounds;
use crate::lines;

/// A mouse pointer this close to the monitor may stick out onto it.
const POINTER_SIZE: f64 = 128.0;

struct Watcher {
    connection: RustConnection,
    root: u32,
    damage: u32,
    /// What has been drawn, while it is looked at.
    drawn: u32,
    /// What is waited for, while anything is.
    asked: Mutex<Option<Asked>>,
}

struct Asked {
    bounds: Bounds,
    /// The request since which a change counts.
    since: u64,
    /// Whether the pointer was on the monitor.
    pointer: bool,
}

pub fn main() -> Result<(), String> {
    let watcher: &'static Watcher = Box::leak(Box::new(Watcher::open()?));
    std::thread::spawn(|| watcher.wait());
    let mut input = std::io::stdin().lock();
    while let Some(line) = lines::next(&mut input) {
        if line["t"] == "watch" {
            let bounds =
                Bounds::parse(&line["bounds"]).ok_or("the monitor's bounds make no sense")?;
            watcher.arm(bounds).map_err(gone)?;
        }
    }
    Ok(())
}

fn gone(error: impl std::fmt::Display) -> String {
    format!("the X server is gone: {error}")
}

impl Watcher {
    fn open() -> Result<Watcher, String> {
        let (connection, screen) =
            x11rb::connect(None).map_err(|error| format!("cannot reach the X server: {error}"))?;
        let root = connection.setup().roots[screen].root;
        let damage = connection.generate_id().map_err(gone)?;
        // Every one of them is needed: a change that is not seen here is seen late.
        let missing = |name| move |_| format!("this X server has no {name} extension");
        connection
            .xfixes_query_version(5, 0)
            .map_err(gone)?
            .reply()
            .map_err(missing("XFIXES"))?;
        connection
            .damage_query_version(1, 1)
            .map_err(gone)?
            .reply()
            .map_err(missing("DAMAGE"))?;
        connection
            .xinput_xi_query_version(2, 2)
            .map_err(gone)?
            .reply()
            .map_err(missing("XInput 2"))?;
        // Everything in it, whichever window it is drawn in. Says so once, and then
        // nothing until it has been subtracted.
        connection
            .damage_create(damage, root, ReportLevel::NON_EMPTY)
            .map_err(gone)?
            .check()
            .map_err(|error| format!("cannot watch the screen: {error}"))?;
        let drawn = connection.generate_id().map_err(gone)?;
        connection.xfixes_create_region(drawn, &[]).map_err(gone)?;
        Ok(Watcher {
            connection,
            root,
            damage,
            drawn,
            asked: Mutex::new(None),
        })
    }

    /// Hear about the mouse, or not any more: it says something every time it moves.
    fn listen(&self, on: bool) -> Result<(), ConnectionError> {
        let (motion, shape) = if on {
            (
                // The second is for a pointer that a program puts somewhere else.
                XIEventMask::RAW_MOTION | XIEventMask::MOTION,
                CursorNotifyMask::DISPLAY_CURSOR,
            )
        } else {
            (XIEventMask::default(), CursorNotifyMask::default())
        };
        self.connection.xinput_xi_select_events(
            self.root,
            &[EventMask {
                deviceid: Device::ALL_MASTER.into(),
                mask: vec![motion],
            }],
        )?;
        self.connection
            .xfixes_select_cursor_input(self.root, shape)?;
        Ok(())
    }

    fn arm(&self, bounds: Bounds) -> Result<(), ReplyError> {
        let mut asked = self.asked.lock().unwrap();
        self.listen(true)?;
        let request = self.connection.damage_subtract(self.damage, 0u32, 0u32)?;
        let since = request.sequence_number();
        // Only true once the X server has got to it, and said before anything that
        // happened since: `wait` is held up until this lets go.
        let pointer = self.pointer_on(&bounds)?;
        *asked = Some(Asked {
            bounds,
            since,
            pointer,
        });
        lines::say(&json!({ "t": "watching" }));
        Ok(())
    }

    fn pointer_on(&self, bounds: &Bounds) -> Result<bool, ReplyError> {
        let at = self.connection.query_pointer(self.root)?.reply()?;
        Ok(touches(
            bounds,
            f64::from(at.root_x) - POINTER_SIZE / 2.0,
            f64::from(at.root_y) - POINTER_SIZE / 2.0,
            POINTER_SIZE,
            POINTER_SIZE,
        ))
    }

    /// Whether any of what has been drawn since the last time is on the monitor.
    fn drawn_on(&self, bounds: &Bounds) -> Result<bool, ReplyError> {
        self.connection
            .damage_subtract(self.damage, 0u32, self.drawn)?;
        let drawn = self.connection.xfixes_fetch_region(self.drawn)?.reply()?;
        Ok(drawn.rectangles.iter().any(|part| on(bounds, part)))
    }

    fn matters(&self, event: &Event, asked: &Asked) -> Result<bool, ReplyError> {
        match event {
            // It names the whole screen, whatever was drawn.
            Event::DamageNotify(_) => self.drawn_on(&asked.bounds),
            Event::XfixesCursorNotify(_) => Ok(asked.pointer),
            Event::XinputRawMotion(_) | Event::XinputMotion(_) => {
                Ok(asked.pointer || self.pointer_on(&asked.bounds)?)
            }
            _ => Ok(false),
        }
    }

    fn wait(&self) {
        let outcome = loop {
            let (event, sequence) = match self.connection.wait_for_event_with_sequence() {
                Ok(event) => event,
                Err(error) => break gone(error),
            };
            let mut asked = self.asked.lock().unwrap();
            // One from before it was asked can still be on its way.
            let matters = match asked.as_ref().filter(|asked| sequence >= asked.since) {
                Some(asked) => self.matters(&event, asked),
                None => Ok(false),
            };
            match matters {
                Ok(false) => continue,
                Ok(true) => {}
                Err(error) => break gone(error),
            }
            *asked = None;
            lines::say(&json!({ "t": "changed" }));
            if let Err(error) = self.listen(false).and_then(|()| self.connection.flush()) {
                break gone(error);
            }
        };
        eprintln!("{outcome}");
        std::process::exit(1);
    }
}

fn on(bounds: &Bounds, part: &Rectangle) -> bool {
    touches(
        bounds,
        f64::from(part.x),
        f64::from(part.y),
        f64::from(part.width),
        f64::from(part.height),
    )
}

fn touches(bounds: &Bounds, x: f64, y: f64, width: f64, height: f64) -> bool {
    x < bounds.x + bounds.width
        && y < bounds.y + bounds.height
        && x + width > bounds.x
        && y + height > bounds.y
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_is_on_the_monitor_counts() {
        let second =
            Bounds::parse(&json!({ "x": 1920, "y": 0, "width": 1280, "height": 720 })).unwrap();
        let part = |x, y, width, height| Rectangle {
            x,
            y,
            width,
            height,
        };
        assert!(!on(&second, &part(0, 0, 1920, 1080)));
        assert!(on(&second, &part(0, 0, 1921, 1080)));
        assert!(!on(&second, &part(1920, 720, 100, 100)));
        assert!(on(&second, &part(3199, 719, 100, 100)));
    }
}
