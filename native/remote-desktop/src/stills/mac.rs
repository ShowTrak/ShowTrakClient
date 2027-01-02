//! A monitor for small pictures on macOS: a stream that is kept open at the size they
//! have. macOS scales it, and brings nothing while nothing is drawn. Taking one picture
//! at a time costs it ten times as much.

use std::sync::Arc;
use std::time::{Duration, Instant};

use super::Screen;
use crate::input::Bounds;
use crate::mac::screen::{Display, Feed, Picture, Shape, Trouble};
use crate::mac::system::Event;

/// How often macOS is to look, slowest first: about twice as often as somebody asks, so
/// that what they get is never much older than that.
const PACES: [Duration; 6] = [
    Duration::from_millis(2000),
    Duration::from_millis(1000),
    Duration::from_millis(500),
    Duration::from_millis(250),
    Duration::from_millis(100),
    Duration::from_millis(33),
];
/// Until it is known how often that is.
const USUAL: Duration = PACES[2];
/// For the first picture after the stream was opened, or changed its size.
const PATIENCE: Duration = Duration::from_secs(3);

pub struct Desktop {
    at: Option<(Bounds, Display)>,
    feed: Option<Feed>,
    wake: Arc<Event>,
    latest: Option<Picture>,
    asked: Option<Instant>,
    every: Duration,
}

impl Default for Desktop {
    fn default() -> Desktop {
        Desktop {
            at: None,
            feed: None,
            wake: Arc::default(),
            latest: None,
            asked: None,
            every: USUAL,
        }
    }
}

/// The pace for somebody who asks this far apart.
fn pace(gap: Duration) -> Duration {
    // A little more than half: nobody asks exactly on time.
    let most = gap * 6 / 10;
    let found = PACES.into_iter().find(|pace| *pace <= most);
    found.unwrap_or(PACES[PACES.len() - 1])
}

fn why(trouble: Trouble) -> String {
    match trouble {
        Trouble::Permission => "macOS does not let this screen be recorded".into(),
        Trouble::Ended => "it was ended at the machine".into(),
        Trouble::Failed(error) => error,
    }
}

impl Desktop {
    fn close(&mut self) {
        self.feed = None;
        self.latest = None;
    }

    /// Another size takes another shape of stream.
    fn shape(&mut self, size: (u32, u32)) -> Result<(), String> {
        let shape = Shape {
            size,
            every: self.every,
            video: false,
        };
        if let Some(feed) = &mut self.feed {
            feed.reshape(shape);
            return Ok(());
        }
        let (_, display) = self.at.as_ref().ok_or("no monitor was named")?;
        let wake = self.wake.clone();
        self.feed = Some(Feed::open(display, shape, move || wake.set()).map_err(why)?);
        Ok(())
    }
}

impl Screen for Desktop {
    fn look(&mut self, bounds: &Bounds) -> Result<bool, String> {
        let now = Instant::now();
        if let Some(before) = self.asked.replace(now) {
            self.every = pace(now.duration_since(before));
        }
        if self
            .feed
            .as_ref()
            .is_some_and(|feed| feed.trouble().is_some())
        {
            // Opened again below, and if that does not work either it says why.
            self.at = None;
        }
        if self.at.as_ref().is_none_or(|(at, _)| at != bounds) {
            self.close();
            let Some(display) = Display::find(bounds) else {
                // A program without windows is not told when monitors come and go. One that
                // starts sees them as they are, and the Client starts another.
                eprintln!("that monitor is not where it was");
                std::process::exit(1);
            };
            self.at = Some((*bounds, display));
            return Ok(true);
        }
        let Some(feed) = &mut self.feed else {
            return Ok(true);
        };
        feed.reshape(Shape {
            every: self.every,
            ..feed.shape
        });
        let fresh = feed.take();
        let changed = fresh.is_some();
        self.latest = fresh.or(self.latest.take());
        Ok(changed)
    }

    fn size(&self) -> (u32, u32) {
        self.at.as_ref().map_or((1, 1), |(_, display)| display.size)
    }

    fn picture(&mut self, size: (u32, u32), out: &mut Vec<u8>) -> Result<(), String> {
        self.shape(size)?;
        let until = Instant::now() + PATIENCE;
        loop {
            let feed = self.feed.as_ref().ok_or("the screen was closed")?;
            if let Some(fresh) = feed.take() {
                self.latest = Some(fresh);
            }
            if let Some(latest) = self.latest.as_ref().filter(|last| last.size() == size) {
                return latest.copy_to(out);
            }
            let trouble = feed.trouble().map(why);
            let left = until.saturating_duration_since(Instant::now());
            if trouble.is_some() || left.is_zero() {
                self.close();
                return Err(trouble.unwrap_or("the screen gave no picture".into()));
            }
            self.wake.wait(left);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_looks_twice_as_often_as_somebody_asks() {
        for (gap, every) in [
            (30_000, 2000),
            (5_000, 2000),
            (1_030, 500),
            (980, 500),
            (500, 250),
            (250, 100),
            (100, 33),
            (5, 33),
        ] {
            assert_eq!(
                pace(Duration::from_millis(gap)),
                Duration::from_millis(every)
            );
        }
    }
}
