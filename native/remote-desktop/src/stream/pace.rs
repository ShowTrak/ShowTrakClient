//! When a frame may be sent. A frame that has been compressed is always sent, so
//! all the restraint is here, before anything is captured.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// How the picture settles once it stops changing: sent again this long after the
/// last change, so that the compression has time to make text crisp.
const SETTLE: [Duration; 4] = [
    Duration::from_millis(120),
    Duration::from_millis(350),
    Duration::from_millis(650),
    Duration::from_millis(1000),
];

/// How much of what the link carries may be on the way, on top of the way itself.
const ON_THE_WAY: f64 = 0.4;
/// And always this much: frames this small say little about a link.
const ON_THE_WAY_MIN: f64 = 16.0 * 1024.0;
/// The least often a picture is sent, however little is asked for.
const LONGEST: Duration = Duration::from_secs(10);
/// The best of so many acknowledgements stands for the link.
const RATES: usize = 8;

struct Travelling {
    seq: u32,
    bytes: f64,
    sent: Instant,
}

/// Holds back while the other end has too many frames still to draw. Too many is
/// counted in frames, and in bytes as well: a dozen frames of a video are a picture
/// that is ten seconds late on a slow link. How much a link carries is learned from how
/// long its frames took to be acknowledged. One frame may always be on the way.
pub struct Pacer {
    interval: Duration,
    /// Never sooner than this after the one before, whatever the interval.
    limit: Duration,
    window: u32,
    sent: u32,
    acked: u32,
    next: Option<Instant>,
    /// Sent and not acknowledged, oldest first.
    on_the_way: Vec<Travelling>,
    acked_at: Option<Instant>,
    /// Bytes a second, by the last few acknowledgements.
    rates: VecDeque<f64>,
    /// The quickest any frame was sent and acknowledged, in seconds, and its bytes.
    quickest: (f64, f64),
}

impl Pacer {
    pub fn new(fps: u32) -> Pacer {
        let mut pacer = Pacer {
            interval: Duration::ZERO,
            limit: Duration::ZERO,
            window: 0,
            sent: 0,
            acked: 0,
            next: None,
            on_the_way: Vec::new(),
            acked_at: None,
            rates: VecDeque::new(),
            quickest: (f64::INFINITY, 0.0),
        };
        pacer.set_rate(fps);
        pacer
    }

    pub fn set_rate(&mut self, fps: u32) {
        self.interval = Duration::from_secs(1) / fps.max(1);
        // 0.4 seconds of frames.
        self.window = (fps * 2).div_ceil(5).max(3);
        self.next = None;
    }

    /// No more frames a second than this for now, or as many as the rate says.
    /// Answers whether they come sooner than they did.
    pub fn set_limit(&mut self, fps: Option<f64>) -> bool {
        let before = std::mem::replace(
            &mut self.limit,
            fps.map_or(Duration::ZERO, |fps| {
                Duration::try_from_secs_f64(1.0 / fps).map_or(LONGEST, |limit| limit.min(LONGEST))
            }),
        );
        self.next = None;
        self.limit < before
    }

    /// The operator's window has dealt with everything up to this frame.
    pub fn ack(&mut self, seq: u32, at: Instant) {
        if seq > self.sent || seq <= self.acked {
            return;
        }
        self.acked = seq;
        let through = self.on_the_way.partition_point(|frame| frame.seq <= seq);
        let Some(first) = self.on_the_way.first().map(|frame| frame.sent) else {
            return;
        };
        let bytes: f64 = self
            .on_the_way
            .drain(..through)
            .map(|frame| frame.bytes)
            .sum();
        // One that was sent while others were on the way came right behind them.
        let since = self.acked_at.map_or(first, |before| before.max(first));
        let busy = at.saturating_duration_since(since).as_secs_f64().max(0.001);
        self.rates.push_back(bytes / busy);
        if self.rates.len() > RATES {
            self.rates.pop_front();
        }
        let took = at.saturating_duration_since(first).as_secs_f64();
        if took < self.quickest.0 {
            self.quickest = (took, bytes);
        }
        self.acked_at = Some(at);
    }

    /// How many bytes may be on the way at once.
    fn room(&self) -> f64 {
        let rate = self.rates.iter().copied().fold(0.0, f64::max);
        if rate <= 0.0 {
            return ON_THE_WAY_MIN;
        }
        // The way itself is what is left of a trip without the time its bytes needed.
        let way = (self.quickest.0 - self.quickest.1 / rate).max(0.0);
        ON_THE_WAY_MIN.max(rate * (ON_THE_WAY + way))
    }

    /// True while the other end or the link is behind.
    pub fn blocked(&self, unsent: usize) -> bool {
        if self.on_the_way.is_empty() && unsent == 0 {
            return false;
        }
        let bytes: f64 = self.on_the_way.iter().map(|frame| frame.bytes).sum();
        self.sent - self.acked >= self.window || unsent > 1 || bytes >= self.room()
    }

    /// How long until the next frame is due. Zero once it is.
    pub fn wait(&self, now: Instant) -> Duration {
        self.next
            .map_or(Duration::ZERO, |next| next.saturating_duration_since(now))
    }

    /// A frame interval has been used, by a frame or by leaving one out.
    pub fn tick(&mut self, now: Instant) {
        // Keep the beat when a little late; start a new one after a pause.
        let interval = self.interval.max(self.limit);
        self.next = Some(match self.next {
            Some(next) if now < next + interval => next + interval,
            _ => now + interval,
        });
    }

    /// The number of the frame of this size that is sent now, from 1.
    pub fn number(&mut self, bytes: usize, now: Instant) -> u32 {
        self.sent += 1;
        self.on_the_way.push(Travelling {
            seq: self.sent,
            bytes: bytes as f64,
            sent: now,
        });
        self.sent
    }
}

/// Repeats the last picture a few times after a change, and then keeps quiet.
#[derive(Default)]
pub struct Settle {
    changed: Option<Instant>,
    step: usize,
}

impl Settle {
    pub fn changed(&mut self, now: Instant) {
        self.changed = Some(now);
        self.step = 0;
    }

    /// When the next repeat is due, or `None` once the picture has settled.
    pub fn next(&self) -> Option<Instant> {
        Some(self.changed? + *SETTLE.get(self.step)?)
    }

    /// True when a repeat is due now, which uses it up.
    pub fn take(&mut self, now: Instant) -> bool {
        let due = self.next().is_some_and(|next| now >= next);
        if due {
            // At a low frame rate several can be due at once: one will do.
            while self.next().is_some_and(|next| now >= next) {
                self.step += 1;
            }
        }
        due
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MS: Duration = Duration::from_millis(1);

    #[test]
    fn the_window_is_what_the_contract_says() {
        for (fps, window) in [(30, 12), (20, 8), (10, 4), (4, 3)] {
            let mut pacer = Pacer::new(fps);
            for _ in 0..window {
                assert!(!pacer.blocked(0));
                pacer.number(1000, Instant::now());
            }
            assert!(pacer.blocked(0), "{fps}");
        }
    }

    #[test]
    fn an_ack_covers_everything_before_it() {
        let now = Instant::now();
        let mut pacer = Pacer::new(4);
        for _ in 0..3 {
            pacer.number(1000, now);
        }
        pacer.ack(2, now + 5 * MS);
        assert!(!pacer.blocked(0));
        pacer.ack(1, now + 6 * MS);
        assert_eq!((pacer.acked, pacer.on_the_way.len()), (2, 1));
        // One that was never sent is not believed.
        pacer.ack(400, now + 7 * MS);
        assert_eq!((pacer.acked, pacer.on_the_way.len()), (2, 1));
    }

    /// Ten seconds of a video over a link: the oldest a picture is when it has
    /// arrived, in milliseconds, and how many a second there are.
    fn over_link(kbps: f64, round_trip_ms: f64, bytes: usize) -> (f64, f64) {
        let start = Instant::now();
        let mut pacer = Pacer::new(30);
        let mut acks: VecDeque<(f64, u32)> = VecDeque::new();
        let (mut free_at, mut worst, mut count) = (0.0_f64, 0.0_f64, 0);
        for ms in 0..10_000 {
            let (ms, now) = (f64::from(ms), start + ms * MS);
            while acks.front().is_some_and(|ack| ack.0 <= ms) {
                let (_, seq) = acks.pop_front().unwrap();
                pacer.ack(seq, now);
            }
            if !pacer.wait(now).is_zero() || pacer.blocked(0) {
                continue;
            }
            pacer.tick(now);
            let seq = pacer.number(bytes, now);
            free_at = free_at.max(ms) + bytes as f64 * 8.0 / kbps;
            worst = worst.max(free_at + round_trip_ms / 2.0 - ms);
            acks.push_back((free_at + round_trip_ms, seq));
            count += 1;
        }
        (worst, f64::from(count) / 10.0)
    }

    #[test]
    fn a_picture_is_never_far_behind_on_a_slow_link() {
        // A frame of 100 KB takes 0.8 s over this one. A dozen of them would be ten.
        let (worst, _) = over_link(1000.0, 160.0, 100_000);
        assert!(worst < 1100.0, "{worst} ms");
        let (worst, rate) = over_link(1000.0, 160.0, 12_000);
        assert!(worst < 1000.0, "{worst} ms");
        assert!(rate > 9.0, "the link is used: {rate} a second");
    }

    #[test]
    fn a_link_with_room_is_not_held_back() {
        for (kbps, round_trip) in [(1_000_000.0, 2.0), (50_000.0, 200.0)] {
            let (_, rate) = over_link(kbps, round_trip, 30_000);
            assert!(rate > 28.0, "{kbps}: {rate} a second");
        }
    }

    #[test]
    fn more_than_one_unsent_frame_blocks() {
        let pacer = Pacer::new(30);
        assert!(!pacer.blocked(1));
        assert!(pacer.blocked(2));
    }

    #[test]
    fn keeps_the_beat() {
        let start = Instant::now();
        let mut pacer = Pacer::new(20);
        assert_eq!(pacer.wait(start), Duration::ZERO);
        pacer.tick(start);
        assert_eq!(pacer.wait(start + 10 * MS), 40 * MS);
        // 5 ms late: the next is still due 100 ms after the start.
        pacer.tick(start + 55 * MS);
        assert_eq!(pacer.wait(start + 55 * MS), 45 * MS);
        // After a pause there is nothing to catch up with.
        pacer.tick(start + 5000 * MS);
        assert_eq!(pacer.wait(start + 5000 * MS), 50 * MS);
    }

    #[test]
    fn a_limit_only_ever_slows_down() {
        let start = Instant::now();
        let mut pacer = Pacer::new(20);
        assert!(!pacer.set_limit(Some(0.5)));
        pacer.tick(start);
        assert_eq!(pacer.wait(start), 2000 * MS);
        // Another preset meanwhile changes nothing about it.
        pacer.set_rate(30);
        pacer.tick(start);
        assert_eq!(pacer.wait(start), 2000 * MS);
        // Lifted: the picture as it is now is due.
        assert!(pacer.set_limit(None));
        assert_eq!(pacer.wait(start), Duration::ZERO);
        let mut pacer = Pacer::new(4);
        pacer.set_limit(Some(5.0));
        pacer.tick(start);
        assert_eq!(pacer.wait(start), 250 * MS);
        pacer.set_limit(Some(1e-300));
        pacer.tick(start);
        assert_eq!(pacer.wait(start), LONGEST);
    }

    #[test]
    fn settles_and_stops() {
        let start = Instant::now();
        let mut settle = Settle::default();
        assert!(settle.next().is_none());
        settle.changed(start);
        let sent = (0..5000).filter(|ms| settle.take(start + *ms * MS)).count();
        assert_eq!(sent, 4);
        assert!(settle.next().is_none());
        settle.changed(start);
        assert!(!settle.take(start + 100 * MS));
        assert!(settle.take(start + 700 * MS));
        assert_eq!(settle.next(), Some(start + 1000 * MS));
    }
}
