//! The picture on macOS: takes what ScreenCaptureKit brings when somebody is ready for
//! it, compresses it and hands it to the connection.

use std::sync::Arc;
use std::time::{Duration, Instant};

use super::encoder::Encoder;
use super::screen::{Display, Feed, Picture, Shape, Trouble};
use crate::input::Bounds;
use crate::stream::link::{End, Outbox};
use crate::stream::live::{Clock, Progress, Wishes};
use crate::stream::message;
use crate::stream::preset::Preset;

/// The longest this sleeps without looking around.
const GLANCE: Duration = Duration::from_secs(1);
/// For the first picture to be there.
const FIRST_PICTURE: Duration = Duration::from_secs(10);
/// How long a screen that was lost may stay away, and how often to try again meanwhile.
const GRACE: Duration = Duration::from_secs(4);
const RETRY: Duration = Duration::from_millis(200);
/// Having macOS look less often than this saves nothing more, and whatever is drawn
/// after a pause would be seen late.
const RESTING: Duration = Duration::from_millis(200);

pub struct Source {
    wishes: Arc<Wishes>,
    outbox: Arc<Outbox>,
    bounds: Bounds,
    display: Display,
    progress: Progress,
    clock: Clock,
    feed: Option<Feed>,
    encoder: Option<Encoder>,
    /// Whether the encoder is asked for its mode for live pictures.
    live: bool,
    latest: Option<Picture>,
    /// The newest picture was left out by the encoder.
    owed: bool,
    /// The other end knows what the encoder makes.
    configured: bool,
    /// There has been a picture in this session.
    shown: bool,
    lost_since: Option<Instant>,
}

/// What the operator is told when there is nothing to show.
fn end(trouble: Trouble, display: &Display) -> End {
    match trouble {
        Trouble::Permission => End {
            reason: "permission",
            error: Some("macOS does not let ShowTrak Client record this screen.".into()),
        },
        Trouble::Ended => End {
            reason: "ended-on-client",
            error: None,
        },
        Trouble::Failed(_) if display.is_asleep() => End::failed("The screen is asleep."),
        Trouble::Failed(error) => End::failed(format!("The screen cannot be captured: {error}.")),
    }
}

fn gone() -> End {
    End {
        reason: "display-changed",
        error: Some("That monitor is no longer connected.".into()),
    }
}

impl Source {
    pub fn new(
        wishes: Arc<Wishes>,
        outbox: Arc<Outbox>,
        bounds: Bounds,
        preset: Preset,
    ) -> Result<Source, End> {
        Ok(Source {
            wishes,
            outbox,
            bounds,
            display: Display::find(&bounds).ok_or_else(gone)?,
            progress: Progress::new(preset),
            clock: Clock::new(),
            feed: None,
            encoder: None,
            live: true,
            latest: None,
            owed: false,
            configured: false,
            shown: false,
            lost_since: None,
        })
    }

    /// Runs until the session is over (`Ok`) or cannot go on.
    pub fn run(&mut self) -> Result<(), End> {
        while !self.wishes.stopped() {
            self.read_wishes();
            self.progress.stats.report(&self.outbox);
            if !self.is_open()? {
                self.wishes.wake.wait(RETRY);
                continue;
            }
            if self.encoder.is_none() {
                // Ready before the first picture is: both take their time to start.
                self.open_encoder()?;
            }
            if self.clock.micros() > FIRST_PICTURE.as_micros() as u64 && !self.shown {
                return Err(end(
                    Trouble::Failed("it gave no picture".into()),
                    &self.display,
                ));
            }
            if let Some(wait) = self.show()? {
                self.wishes.wake.wait(wait);
            }
        }
        Ok(())
    }

    fn shape(&self) -> Shape {
        let preset = &self.progress.preset;
        let interval = Duration::from_secs(1) / preset.fps;
        let limit = self.progress.limit.map_or(Duration::ZERO, |fps| {
            Duration::try_from_secs_f64(1.0 / fps).map_or(RESTING, |limit| limit.min(RESTING))
        });
        Shape {
            size: preset.fit(self.display.size.0, self.display.size.1),
            every: interval.max(limit),
            video: true,
        }
    }

    fn read_wishes(&mut self) {
        let changes = self.progress.read(&self.wishes, self.shown);
        if !changes.preset && !changes.limit {
            return;
        }
        let shape = self.shape();
        if let Some(feed) = &mut self.feed {
            feed.reshape(shape);
        }
        if changes.preset {
            self.encoder = None;
            self.latest = self.latest.take().filter(|last| last.size() == shape.size);
        }
    }

    /// Make sure of a stream. False while there is none, which may pass.
    fn is_open(&mut self) -> Result<bool, End> {
        let trouble = match &self.feed {
            Some(feed) => feed.trouble(),
            None => match self.open() {
                Ok(feed) => {
                    self.feed = Some(feed);
                    None
                }
                Err(trouble) => Some(trouble),
            },
        };
        let Some(trouble) = trouble else {
            return Ok(true);
        };
        self.feed = None;
        let since = *self.lost_since.get_or_insert_with(Instant::now);
        // Somebody's decision, or nothing that waiting would help.
        if !matches!(trouble, Trouble::Failed(_)) || since.elapsed() > GRACE {
            return Err(match Display::find(&self.bounds) {
                None if matches!(trouble, Trouble::Failed(_)) => gone(),
                _ => end(trouble, &self.display),
            });
        }
        if let Trouble::Failed(error) = trouble {
            eprintln!("the screen was lost: {error}");
        }
        Ok(false)
    }

    fn open(&self) -> Result<Feed, Trouble> {
        let wishes = self.wishes.clone();
        Feed::open(&self.display, self.shape(), move || wishes.wake.set())
    }

    fn open_encoder(&mut self) -> Result<(), End> {
        let (size, preset) = (self.shape().size, self.progress.preset);
        let mut opened = Encoder::open(size, &preset, self.live);
        if let (Err(error), true) = (&opened, self.live) {
            eprintln!("compressing the ordinary way: {error}");
            self.live = false;
            opened = Encoder::open(size, &preset, false);
        }
        self.encoder = Some(opened.map_err(|error| refused(&error))?);
        self.progress.key_wanted = true;
        self.configured = false;
        Ok(())
    }

    /// Send a picture if there is reason and room to. `Some`: there is nothing to do for
    /// this long.
    fn show(&mut self) -> Result<Option<Duration>, End> {
        let now = Instant::now();
        let progress = &mut self.progress;
        let wait = progress.pacer.wait(now);
        if progress.pacer.blocked(self.outbox.unsent()) {
            if wait.is_zero() {
                // Only a picture that was changing is missed.
                progress.stats.skipped += u32::from(progress.settle.next().is_some());
                progress.pacer.tick(now);
            }
            return Ok(Some(wait.max(Duration::from_millis(1))));
        }
        if !wait.is_zero() {
            return Ok(Some(wait));
        }
        let fresh = self.feed.as_ref().and_then(Feed::take);
        let changed = fresh.is_some_and(|fresh| {
            self.lost_since = None;
            let before = self.latest.as_ref();
            let changed = !before.is_some_and(|before| before.is_same(&fresh));
            self.latest = Some(fresh);
            changed
        });
        let progress = &mut self.progress;
        if changed {
            progress.settle.changed(now);
        } else if self.latest.is_none()
            || !(progress.settle.take(now) || progress.key_wanted || self.owed)
        {
            let due = progress.settle.next();
            let due = due.map_or(GLANCE, |next| next.saturating_duration_since(now));
            return Ok(Some(due.min(GLANCE)));
        }
        progress.pacer.tick(now);
        self.send(now)?;
        Ok(None)
    }

    fn send(&mut self, started: Instant) -> Result<(), End> {
        let (Some(encoder), Some(picture)) = (&mut self.encoder, &self.latest) else {
            return Ok(());
        };
        let micros = self.clock.micros();
        let progress = &mut self.progress;
        let unit = match encoder.encode(picture, micros, progress.key_wanted) {
            Ok(unit) => unit,
            Err(error) if encoder.live => {
                eprintln!("compressing the ordinary way: {error}");
                self.live = false;
                self.encoder = None;
                self.owed = true;
                return Ok(());
            }
            Err(error) => return Err(refused(&error)),
        };
        self.owed = unit.is_none();
        let Some(unit) = unit else {
            progress.stats.skipped += 1;
            return Ok(());
        };
        if !self.configured {
            self.outbox.say(&message::config(
                encoder.codec().unwrap_or("avc1.640028"),
                picture.size(),
                self.display.size,
                "VideoToolbox",
                encoder.hardware,
            ));
            self.configured = true;
            self.shown = true;
        }
        progress.key_wanted &= !unit.key;
        self.outbox.frame(message::frame(
            progress.pacer.number(unit.data.len(), Instant::now()),
            self.clock.offset + micros,
            unit.key,
            &unit.data,
        ));
        progress.stats.sent += 1;
        progress.stats.busy += started.elapsed();
        Ok(())
    }
}

fn refused(error: &str) -> End {
    End::failed(format!("The picture cannot be compressed: {error}."))
}
