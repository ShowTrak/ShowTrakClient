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
use x11rb::protocol::damage::ConnectionExt as _;
use x11rb::protocol::xfixes::{ConnectionExt as _, CursorNotifyMask};
use x11rb::protocol::xinput::{ConnectionExt as _, Device, EventMask, XIEventMask};
use x11rb::protocol::xproto::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;

use crate::damage::{Damage, gone, missing, touches};
use crate::input::Bounds;
use crate::lines;

/// A mouse pointer this close to the monitor may stick out onto it.
const POINTER_SIZE: f64 = 128.0;

struct Watcher {
    connection: RustConnection,
    root: u32,
    damage: Damage,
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

impl Watcher {
    fn open() -> Result<Watcher, String> {
        let (connection, screen) =
            x11rb::connect(None).map_err(|error| format!("cannot reach the X server: {error}"))?;
        let root = connection.setup().roots[screen].root;
        // Every one of them is needed: a change that is not seen here is seen late.
        let damage = Damage::open(&connection, root)?;
        connection
            .xinput_xi_query_version(2, 2)
            .map_err(gone)?
            .reply()
            .map_err(missing("XInput 2"))?;
        Ok(Watcher {
            connection,
            root,
            damage,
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
        let request = self
            .connection
            .damage_subtract(self.damage.id, 0u32, 0u32)?;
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

    fn matters(&self, event: &Event, asked: &Asked) -> Result<bool, ReplyError> {
        match event {
            // It names the whole screen, whatever was drawn.
            Event::DamageNotify(_) => self.damage.drawn_on(&self.connection, &asked.bounds),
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
