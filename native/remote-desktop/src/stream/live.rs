//! What every picture source has in common, whatever makes its pictures: what it is
//! told by the connection, its clock and what it counts.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::link::Outbox;
use super::message;
use super::pace::{Pacer, Settle};
use super::preset::Preset;
use super::system::Event;

fn held<T>(what: &Mutex<T>) -> MutexGuard<'_, T> {
    what.lock().unwrap_or_else(|held| held.into_inner())
}

/// What the connection's thread tells the capture.
#[derive(Default)]
pub struct Wishes {
    /// Acknowledged frames, with when that was heard.
    acks: Mutex<Vec<(u32, Instant)>>,
    pub key: AtomicBool,
    pub stop: AtomicBool,
    /// Input was replayed: the picture is about to change.
    pub touched: AtomicBool,
    preset: Mutex<Option<Preset>>,
    /// A new limit to the frames a second, or none any more.
    limit: Mutex<Option<Option<f64>>>,
    pub wake: Event,
}

impl Wishes {
    pub fn new() -> Arc<Wishes> {
        Arc::default()
    }

    pub fn ack(&self, seq: u32, at: Instant) {
        held(&self.acks).push((seq, at));
        self.wake.set();
    }

    pub fn wish_preset(&self, preset: Preset) {
        *held(&self.preset) = Some(preset);
        self.wake.set();
    }

    pub fn wish_limit(&self, fps: Option<f64>) {
        *held(&self.limit) = Some(fps);
        self.wake.set();
    }

    pub fn stopped(&self) -> bool {
        self.stop.load(Ordering::Acquire)
    }
}

/// What a source keeps up with while it shows a monitor.
pub struct Progress {
    pub preset: Preset,
    /// At most this many frames a second for now.
    pub limit: Option<f64>,
    pub pacer: Pacer,
    pub settle: Settle,
    pub key_wanted: bool,
    pub stats: Stats,
}

/// What a source has to see to itself when its wishes have been read.
#[derive(Default, Debug, PartialEq)]
pub struct Changes {
    /// Another preset, which takes another picture size.
    pub preset: bool,
    pub limit: bool,
}

impl Progress {
    pub fn new(preset: Preset) -> Progress {
        Progress {
            preset,
            limit: None,
            pacer: Pacer::new(preset.fps),
            settle: Settle::default(),
            key_wanted: true,
            stats: Stats::new(),
        }
    }

    /// `showing`: there is a picture at the other end already.
    pub fn read(&mut self, wishes: &Wishes, showing: bool) -> Changes {
        let mut changes = Changes::default();
        for (seq, at) in std::mem::take(&mut *held(&wishes.acks)) {
            self.pacer.ack(seq, at);
        }
        self.key_wanted |= wishes.key.swap(false, Ordering::AcqRel);
        let limit = held(&wishes.limit).take();
        if let Some(fps) = limit {
            changes.limit = fps != self.limit;
            self.limit = fps;
            if self.pacer.set_limit(fps) && showing {
                // Watched more closely again: the picture as it is now, and made crisp.
                self.settle.changed(Instant::now());
            }
        }
        let wanted = held(&wishes.preset).take();
        if let Some(preset) = wanted
            && preset != self.preset
        {
            self.preset = preset;
            self.pacer.set_rate(preset.fps);
            changes.preset = true;
        }
        changes
    }
}

/// Microseconds on this machine's clock that never jump.
pub struct Clock {
    started: Instant,
    pub offset: u64,
}

impl Clock {
    pub fn new() -> Clock {
        let since = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        Clock {
            started: Instant::now(),
            offset: since.as_micros() as u64,
        }
    }

    /// Since the start: encoders are happier with small numbers.
    pub fn micros(&self) -> u64 {
        self.started.elapsed().as_micros() as u64
    }
}

pub struct Stats {
    since: Instant,
    pub sent: u32,
    pub skipped: u32,
    pub busy: Duration,
}

impl Stats {
    fn new() -> Stats {
        Stats {
            since: Instant::now(),
            sent: 0,
            skipped: 0,
            busy: Duration::ZERO,
        }
    }

    /// Once a second while there is anything to tell.
    pub fn report(&mut self, outbox: &Outbox) {
        if self.since.elapsed() < Duration::from_secs(1) {
            return;
        }
        let stats = std::mem::replace(self, Stats::new());
        if stats.sent + stats.skipped > 0 {
            let busy = stats.busy.as_secs_f64() * 1000.0 / f64::from(stats.sent.max(1));
            outbox.say(&message::stats(stats.sent, stats.skipped, busy));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wishes_are_read_once() {
        let wishes = Wishes::new();
        let mut progress = Progress::new(Preset::find("balanced").unwrap());
        progress.key_wanted = false;
        assert_eq!(progress.read(&wishes, true), Changes::default());
        wishes.wish_preset(Preset::find("low").unwrap());
        wishes.wish_limit(Some(5.0));
        wishes.key.store(true, Ordering::Release);
        let changes = progress.read(&wishes, true);
        assert!(changes.preset && changes.limit && progress.key_wanted);
        assert_eq!((progress.preset.name, progress.limit), ("low", Some(5.0)));
        assert!(progress.settle.next().is_none(), "slower is no reason");
        assert_eq!(progress.read(&wishes, true), Changes::default());
        // The same again is no change.
        wishes.wish_preset(Preset::find("low").unwrap());
        wishes.wish_limit(Some(5.0));
        assert_eq!(progress.read(&wishes, true), Changes::default());
        wishes.wish_limit(None);
        assert!(progress.read(&wishes, true).limit);
        assert!(progress.settle.next().is_some(), "looked at again");
    }
}
