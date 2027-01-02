//! The picture: follows the monitor, captures when something changed and somebody is
//! ready for it, compresses it and hands it to the connection.

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::capture::Capture;
use super::desktop::{Follower, Showing};
use super::dxgi::{self, Card, Trouble};
use super::encoder::Encoder;
use super::gdi::Monitor;
use super::mf::MediaFoundation;
use super::system::Alarm;
use super::timing;
use crate::input::Bounds;
use crate::stream::link::{End, Outbox};
use crate::stream::live::{Clock, Progress, Wishes};
use crate::stream::message;
use crate::stream::preset::Preset;

/// The longest the capture sleeps without looking whether anybody wants something.
const GLANCE: Duration = Duration::from_millis(100);
/// How often to look whether the desktop or the monitor changed without a word.
const CHECK: Duration = Duration::from_millis(500);
/// How long to wait before opening a screen again that could not be opened.
const RETRY: Duration = Duration::from_millis(200);
/// Changing the resolution takes a monitor away for a moment.
const GRACE: Duration = Duration::from_secs(4);

/// Which way of capturing to use the next time the screen is opened.
#[derive(Clone, Copy, PartialEq)]
enum Way {
    Duplication,
    Gdi,
}

pub struct Source {
    pub wishes: Arc<Wishes>,
    pub outbox: Arc<Outbox>,
    pub bounds: Arc<Mutex<Bounds>>,
    follower: Follower,
    mf: MediaFoundation,
    monitor: Option<Monitor>,
    missing_since: Option<Instant>,
    lost_since: Option<Instant>,
    card: Option<Card>,
    way: Way,
    hardware: bool,
    encoder: Option<(Encoder, Key)>,
    configured: bool,
    progress: Progress,
    alarm: Alarm,
    showing: Option<Showing>,
    outranked: bool,
    clock: Clock,
    checked: Instant,
}

/// What an encoder was made for. Anything else needs another one.
#[derive(Clone, Copy, PartialEq)]
struct Key {
    preset: Preset,
    screen: (u32, u32),
    on_card: bool,
}

impl Source {
    pub fn new(
        wishes: Arc<Wishes>,
        outbox: Arc<Outbox>,
        bounds: Arc<Mutex<Bounds>>,
        follower: Follower,
        preset: Preset,
    ) -> Result<Source, String> {
        Ok(Source {
            wishes,
            outbox,
            bounds,
            follower,
            mf: MediaFoundation::start()?,
            monitor: None,
            missing_since: None,
            lost_since: None,
            card: None,
            way: Way::Duplication,
            hardware: true,
            encoder: None,
            configured: false,
            progress: Progress::new(preset),
            alarm: Alarm::new(),
            showing: None,
            outranked: false,
            clock: Clock::new(),
            checked: Instant::now(),
        })
    }

    /// Runs until the session is over (`Ok`) or cannot go on.
    pub fn run(&mut self) -> Result<(), End> {
        while !self.wishes.stopped() {
            self.read_wishes();
            let showing = self.look();
            if !showing.visible {
                // Not ours to show. The connection stays, and so does the last picture.
                self.lost_since = None;
                self.wishes.wake.wait(RETRY);
                continue;
            }
            match self.open()? {
                Some(capture) => self.show(capture)?,
                None => {
                    self.wishes.wake.wait(RETRY);
                }
            }
        }
        Ok(())
    }

    /// Follow the desktop, and say so when it changed.
    fn look(&mut self) -> Showing {
        let showing = self.follower.follow();
        let outranked = !showing.secure && self.follower.is_outranked();
        if self.showing != Some(showing) || self.outranked != outranked {
            self.outbox
                .say(&message::state(showing.secure, showing.visible, outranked));
        }
        if self.showing != Some(showing) {
            // What did not work on one desktop may on the other.
            self.way = Way::Duplication;
            self.showing = Some(showing);
        }
        self.outranked = outranked;
        showing
    }

    /// True when a new preset came in, which takes a new picture size.
    fn read_wishes(&mut self) -> bool {
        self.progress.read(&self.wishes, self.configured).preset
    }

    /// Where the monitor is now. `None`: it is away, maybe not for long.
    fn find_monitor(&mut self) -> Result<Option<Monitor>, End> {
        let mut bounds = self.bounds.lock().unwrap_or_else(|held| held.into_inner());
        let found = match &self.monitor {
            None => Monitor::at(&bounds),
            Some(monitor) => Monitor::named(&monitor.name),
        };
        if let Some(monitor) = found {
            *bounds = monitor.bounds;
            self.monitor = found;
            self.missing_since = None;
            return Ok(found);
        }
        let since = *self.missing_since.get_or_insert_with(Instant::now);
        if self.monitor.is_none() || since.elapsed() > GRACE {
            return Err(End {
                reason: "display-changed",
                error: Some("That monitor is no longer connected.".into()),
            });
        }
        Ok(None)
    }

    fn open(&mut self) -> Result<Option<Capture>, End> {
        let Some(monitor) = self.find_monitor()? else {
            return Ok(None);
        };
        let size = monitor.size();
        let target = self.progress.preset.fit(size.0, size.1);
        if self.way == Way::Duplication {
            match self.duplicate(monitor, target) {
                Ok(capture) => {
                    self.lost_since = None;
                    return Ok(Some(capture));
                }
                Err(Trouble::Refused(error)) => {
                    eprintln!("capturing through GDI: {error}");
                    self.way = Way::Gdi;
                }
                Err(trouble) => {
                    if matches!(trouble, Trouble::CardGone) {
                        self.forget_card();
                    }
                    // Windows says no for a moment while it switches desktops.
                    let since = *self.lost_since.get_or_insert_with(Instant::now);
                    if since.elapsed() < GRACE {
                        return Ok(None);
                    }
                    eprintln!("capturing through GDI: the screen stays closed");
                    self.way = Way::Gdi;
                }
            }
        }
        match Capture::gdi(monitor, target) {
            Ok(capture) => Ok(Some(capture)),
            Err(error) => Err(End::failed(format!(
                "The screen cannot be captured: {error}."
            ))),
        }
    }

    fn duplicate(&mut self, monitor: Monitor, target: (u32, u32)) -> Result<Capture, Trouble> {
        if self.card.is_none() {
            let (adapter, _) = dxgi::find(&monitor.name).map_err(Trouble::Refused)?;
            self.card = Some(Card::open(&adapter).map_err(Trouble::Refused)?);
        }
        match &self.card {
            Some(card) => Capture::duplicate(card, monitor, target),
            None => Err(Trouble::CardGone),
        }
    }

    fn forget_card(&mut self) {
        // A hardware encoder lives on the card that is gone.
        if self
            .encoder
            .as_ref()
            .is_some_and(|(encoder, _)| encoder.hardware)
        {
            self.encoder = None;
        }
        self.card = None;
    }

    /// Make sure of an encoder for this picture. Answers whether it takes pictures
    /// that are still on the card.
    fn ready_encoder(&mut self) -> Result<bool, End> {
        let screen = self.monitor.map_or((0, 0), |monitor| monitor.size());
        let card = self
            .card
            .as_ref()
            .filter(|card| !card.software && self.hardware && self.way == Way::Duplication);
        let key = Key {
            preset: self.progress.preset,
            screen,
            on_card: card.is_some(),
        };
        if let Some((encoder, made_for)) = &self.encoder
            && *made_for == key
        {
            return Ok(encoder.hardware);
        }
        // The old one first: some cards only have room for so many.
        self.encoder = None;
        let target = self.progress.preset.fit(screen.0, screen.1);
        let encoder = Encoder::open(self.mf, card, target, &self.progress.preset)
            .map_err(|error| End::failed(format!("The picture cannot be compressed: {error}.")))?;
        let hardware = encoder.hardware;
        self.encoder = Some((encoder, key));
        self.configured = false;
        self.progress.key_wanted = true;
        Ok(hardware)
    }

    /// The picture, until the screen has to be opened again.
    fn show(&mut self, mut capture: Capture) -> Result<(), End> {
        let on_card = self.ready_encoder()?;
        // Conversion on a real card is worth it even when the encoder is not on it.
        let convert_on_card = self.card.as_ref().is_some_and(|card| !card.software);
        let mut shown = false;
        while !self.wishes.stopped() {
            if self.read_wishes() {
                return Ok(());
            }
            self.progress.stats.report(&self.outbox);
            let now = Instant::now();
            let wait = self.progress.pacer.wait(now);
            if self.progress.pacer.blocked(self.outbox.unsent()) {
                if wait.is_zero() {
                    // Only a picture that was changing is missed.
                    self.progress.stats.skipped += u32::from(self.progress.settle.next().is_some());
                    self.progress.pacer.tick(now);
                }
                let wait = wait.max(Duration::from_millis(1));
                self.alarm.wait(&self.wishes.wake, wait);
                continue;
            }
            if !wait.is_zero() {
                self.alarm.wait(&self.wishes.wake, wait);
                continue;
            }
            if now.duration_since(self.checked) >= CHECK {
                self.checked = now;
                if !self.still_there() {
                    return Ok(());
                }
            }
            let due = self
                .progress
                .settle
                .next()
                .map_or(GLANCE, |next| next.saturating_duration_since(now));
            if self.wishes.touched.swap(false, Ordering::AcqRel) {
                capture.expect_change();
            }
            let changed = match capture.next(self.card.as_ref(), due.min(GLANCE), convert_on_card) {
                Ok(changed) => changed,
                Err(trouble) => return self.stumble(trouble),
            };
            let started = Instant::now();
            if changed {
                self.progress.settle.changed(started);
                shown = true;
            } else if !shown || !(self.progress.settle.take(started) || self.progress.key_wanted) {
                continue;
            }
            self.progress.pacer.tick(started);
            if let Err(trouble) = self.send(&mut capture, on_card, started) {
                return self.stumble(trouble);
            }
        }
        Ok(())
    }

    fn stumble(&mut self, trouble: Trouble) -> Result<(), End> {
        match trouble {
            Trouble::Lost => {}
            Trouble::CardGone => self.forget_card(),
            Trouble::Refused(error) if self.encoder.is_none() => {
                if !self.hardware {
                    return Err(End::failed(format!(
                        "The picture cannot be compressed: {error}."
                    )));
                }
                eprintln!("compressing without the graphics card: {error}");
                self.hardware = false;
            }
            Trouble::Refused(error) => {
                eprintln!("capturing through GDI: {error}");
                self.way = Way::Gdi;
            }
        }
        Ok(())
    }

    /// GDI does not say when the desktop or the resolution changes, and Windows does
    /// not always tell a duplication either.
    fn still_there(&mut self) -> bool {
        let before = self.showing;
        if Some(self.look()) != before {
            return false;
        }
        let monitor = self
            .monitor
            .and_then(|monitor| Monitor::named(&monitor.name));
        monitor == self.monitor
    }

    fn send(
        &mut self,
        capture: &mut Capture,
        on_card: bool,
        started: Instant,
    ) -> Result<(), Trouble> {
        let micros = self.clock.micros();
        let frame = capture.frame(self.card.as_ref(), on_card)?;
        let Some((encoder, made_for)) = &mut self.encoder else {
            return Err(Trouble::Lost);
        };
        let encoded = {
            let _timed = timing::span("encode");
            encoder.encode(frame, micros, self.progress.key_wanted)
        };
        let encoded = match encoded {
            Ok(encoded) => encoded,
            Err(error) => {
                // `stumble` tells this from a capture that was refused by its absence.
                self.hardware &= encoder.hardware;
                self.encoder = None;
                return Err(Trouble::Refused(error));
            }
        };
        for picture in encoded {
            if !self.configured {
                let screen = made_for.screen;
                self.outbox.say(&message::config(
                    encoder.codec().unwrap_or("avc1.640028"),
                    made_for.preset.fit(screen.0, screen.1),
                    screen,
                    &encoder.name,
                    encoder.hardware,
                ));
                eprintln!("{} with {}", capture.describe(), encoder.name);
                self.configured = true;
            }
            self.progress.key_wanted &= !picture.unit.key;
            timing::queued(picture.unit.data.len());
            self.outbox.frame(message::frame(
                self.progress
                    .pacer
                    .number(picture.unit.data.len(), Instant::now()),
                self.clock.offset + picture.micros,
                picture.unit.key,
                &picture.unit.data,
            ));
            self.progress.stats.sent += 1;
        }
        self.progress.stats.busy += started.elapsed();
        Ok(())
    }
}
