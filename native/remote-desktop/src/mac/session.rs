//! `showtrak-desktop session` on macOS.

use serde_json::Value;

use super::source::Source;
use crate::input::Bounds;
use crate::input::mac::{self, Mac};
use crate::input::run::Hand;
use crate::stream::session::{self, Hands};

/// Replays on a thread of its own, which is there while the operator has control: a long
/// text takes many seconds to type, and letting go must not wait for that.
struct Replaying {
    bounds: Bounds,
    hand: Option<Hand>,
}

impl Hands for Replaying {
    fn take(&mut self) -> Result<(), &'static str> {
        // Looked at every time: it can be given and taken away during a session.
        if !mac::is_allowed() {
            return Err("permission");
        }
        self.hand = Some(Hand::open(self.bounds, Mac::open).map_err(|error| {
            eprintln!("input: {error}");
            "unsupported"
        })?);
        Ok(())
    }

    fn replay(&mut self, events: Value) {
        if let Some(hand) = &self.hand {
            hand.replay(events);
        }
    }

    fn release(&mut self) {
        // Lets go of everything, and waits until it has.
        self.hand = None;
    }
}

pub fn main() -> ! {
    session::main(|start, certificate| {
        let (bounds, preset) = (start.bounds, start.preset);
        session::run(
            start,
            certificate,
            false,
            move |wishes, outbox| Source::new(wishes, outbox, bounds, preset)?.run(),
            || Replaying { bounds, hand: None },
        )
    })
}
