//! `showtrak-desktop session` on Windows. The desktop service's worker is the same
//! thing with more rights.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;

use super::desktop::Follower;
use super::source::Source;
use crate::input::windows::Windows;
use crate::input::{Bounds, Replayer};
use crate::stream::link::End;
use crate::stream::request::Start;
use crate::stream::session::{self, Hands};

/// How often it is tried again to let go of a key that Windows did not let us.
const SETTLE_EVERY: Duration = Duration::from_millis(250);

struct Replaying(Replayer<Windows>);

impl Hands for Replaying {
    fn take(&mut self) -> Result<(), &'static str> {
        Ok(())
    }

    fn replay(&mut self, events: Value) {
        self.0.apply(&events);
    }

    fn release(&mut self) {
        self.0.release();
    }

    fn unfinished(&mut self) -> Option<Duration> {
        self.0.settle().then_some(SETTLE_EVERY)
    }
}

impl Drop for Replaying {
    fn drop(&mut self) {
        self.0.leave();
    }
}

/// `session`, as the signed-in user, and `service worker`, as the system account.
pub fn main(follow: bool) -> ! {
    session::main(|start, certificate| run(start, certificate, follow))
}

/// `follow`: this runs as the system account and goes along onto secure desktops.
pub fn run(start: &Start, certificate: Vec<u8>, follow: bool) -> End {
    let bounds: Arc<Mutex<Bounds>> = Arc::new(Mutex::new(start.bounds));
    let (shown, preset) = (bounds.clone(), start.preset);
    session::run(
        start,
        certificate,
        follow,
        move |wishes, outbox| {
            Source::new(wishes, outbox, shown, Follower::new(follow), preset)
                .map_err(End::failed)?
                .run()
        },
        || Replaying(Replayer::new(Windows::new(bounds, Follower::new(follow)))),
    )
}
