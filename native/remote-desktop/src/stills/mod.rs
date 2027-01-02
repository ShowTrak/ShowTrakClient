//! `showtrak-desktop stills` (Windows, macOS, and Linux on X11): small pictures of a
//! monitor, for a tile on the server's wall of screens.
//!
//! A wall asks for one many times a minute, and most screens have not changed since. So
//! the monitor stays open between requests, and the first thing each one does is ask the
//! system whether anything was drawn: when nothing was, nothing is captured.
//!
//! Asked with
//! `{"t":"still","id":1,"bounds":{...},"width":832,"height":468,"quality":60,"since":null}`
//! this answers `{"t":"picture","id":1,"tag":"...","width":832,"height":468,"jpeg":"<base64>"}`,
//! the same without `jpeg` when that is the picture `since` names, or
//! `{"t":"failed","id":1,"error":"..."}`. One at a time, in the order they were asked.

#[cfg(windows)]
mod duplication;
#[cfg(target_os = "macos")]
mod mac;
#[cfg(target_os = "linux")]
mod x11;

use std::hash::{DefaultHasher, Hash, Hasher};

use serde_json::{Value, json};

use crate::input::Bounds;
use crate::lines;
#[cfg(windows)]
use duplication::Desktop;
#[cfg(target_os = "macos")]
use mac::Desktop;
#[cfg(target_os = "linux")]
use x11::Desktop;

/// The longest side a picture is ever asked to have.
const MAX_SIDE: u64 = 4096;

/// A monitor that is kept open.
trait Screen {
    /// Look at this monitor. True when it may look different from the last time, or is
    /// another one.
    fn look(&mut self, bounds: &Bounds) -> Result<bool, String>;
    /// How large it is, once it has been looked at.
    fn size(&self) -> (u32, u32);
    /// What was on it then, or later: upright, BGRA, in this size.
    fn picture(&mut self, size: (u32, u32), out: &mut Vec<u8>) -> Result<(), String>;
}

struct Ask {
    bounds: Bounds,
    fits: (u32, u32),
    quality: u8,
    since: Option<String>,
}

struct Still<'a> {
    tag: &'a str,
    size: (u32, u32),
    /// `None`: it is the one that was named.
    jpeg: Option<Vec<u8>>,
}

/// The picture that was made last.
#[derive(Default)]
struct Last {
    size: (u32, u32),
    quality: u8,
    tag: String,
    pixels: Vec<u8>,
}

struct Stills<S> {
    screen: S,
    last: Option<Last>,
}

pub fn main() -> Result<(), String> {
    #[cfg(windows)]
    crate::win::system::step_back();
    #[cfg(target_os = "macos")]
    crate::mac::system::step_back();
    let mut stills = Stills {
        screen: Desktop::default(),
        last: None,
    };
    let mut input = std::io::stdin().lock();
    while let Some(line) = lines::next(&mut input) {
        if line["t"] == "still" {
            lines::say(&stills.answer(&line));
        }
    }
    Ok(())
}

impl Ask {
    fn parse(line: &Value) -> Option<Ask> {
        let side = |name: &str| {
            let side = line[name].as_u64().filter(|side| *side > 0)?;
            Some(side.min(MAX_SIDE) as u32)
        };
        Some(Ask {
            bounds: Bounds::parse(&line["bounds"])?,
            fits: (side("width")?, side("height")?),
            quality: line["quality"].as_u64()?.clamp(1, 100) as u8,
            since: line["since"].as_str().map(str::to_owned),
        })
    }
}

impl<S: Screen> Stills<S> {
    fn answer(&mut self, line: &Value) -> Value {
        let id = &line["id"];
        let Some(ask) = Ask::parse(line) else {
            return json!({ "t": "failed", "id": id, "error": "the request makes no sense" });
        };
        match self.take(&ask) {
            Ok(still) => {
                let (width, height) = still.size;
                let mut answer = json!({
                    "t": "picture", "id": id, "tag": still.tag, "width": width, "height": height,
                });
                if let Some(jpeg) = still.jpeg {
                    answer["jpeg"] = base64(&jpeg).into();
                }
                answer
            }
            Err(error) => {
                // What was seen and not shown must not count as seen.
                self.last = None;
                json!({ "t": "failed", "id": id, "error": error })
            }
        }
    }

    fn take(&mut self, ask: &Ask) -> Result<Still<'_>, String> {
        let changed = self.screen.look(&ask.bounds)?;
        let size = fit(self.screen.size(), ask.fits);
        let mut last = self.last.take().unwrap_or_default();
        if changed || last.size != size {
            self.screen.picture(size, &mut last.pixels)?;
        }
        if changed || (last.size, last.quality) != (size, ask.quality) {
            // Something can be drawn and look the same, at this size at least.
            last.tag = tag(&last.pixels, size, ask.quality);
            (last.size, last.quality) = (size, ask.quality);
        }
        let known = ask.since.as_ref() == Some(&last.tag);
        let jpeg = match known {
            true => None,
            false => Some(compress(&last.pixels, size, ask.quality)?),
        };
        let last = self.last.insert(last);
        Ok(Still {
            tag: &last.tag,
            size,
            jpeg,
        })
    }
}

/// The largest size with the monitor's shape that fits. Never larger than it is.
fn fit((width, height): (u32, u32), (most_width, most_height): (u32, u32)) -> (u32, u32) {
    let ratio = (f64::from(most_width) / f64::from(width))
        .min(f64::from(most_height) / f64::from(height))
        .min(1.0);
    let side = |side: u32| ((f64::from(side) * ratio).round() as u32).max(1);
    (side(width), side(height))
}

/// A name that only this picture has. The same in every run of the program, so that it
/// can end and start again between two requests.
fn tag(pixels: &[u8], size: (u32, u32), quality: u8) -> String {
    let mut hasher = DefaultHasher::new();
    (size, quality).hash(&mut hasher);
    hasher.write(pixels);
    format!("n{:016x}", hasher.finish())
}

fn compress(pixels: &[u8], (width, height): (u32, u32), quality: u8) -> Result<Vec<u8>, String> {
    let mut jpeg = Vec::new();
    jpeg_encoder::Encoder::new(&mut jpeg, quality)
        .encode(
            pixels,
            width as u16,
            height as u16,
            jpeg_encoder::ColorType::Bgra,
        )
        .map_err(|error| format!("cannot compress the picture: {error}"))?;
    Ok(jpeg)
}

fn base64(bytes: &[u8]) -> String {
    const LETTERS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut text = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for part in bytes.chunks(3) {
        let three = [0, 1, 2].map(|at| part.get(at).copied().unwrap_or(0));
        let bits = u32::from_be_bytes([0, three[0], three[1], three[2]]);
        for at in 0..4 {
            text.push(if at > part.len() {
                '='
            } else {
                char::from(LETTERS[(bits >> (18 - 6 * at) & 63) as usize])
            });
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A monitor of one colour.
    #[derive(Default)]
    struct Fake {
        changed: bool,
        color: u8,
        broken: bool,
        taken: usize,
    }

    impl Screen for Fake {
        fn look(&mut self, _: &Bounds) -> Result<bool, String> {
            Ok(std::mem::take(&mut self.changed))
        }
        fn size(&self) -> (u32, u32) {
            (64, 36)
        }
        fn picture(&mut self, size: (u32, u32), out: &mut Vec<u8>) -> Result<(), String> {
            self.taken += 1;
            out.clear();
            out.resize((size.0 * size.1 * 4) as usize, self.color);
            if self.broken {
                return Err("no".into());
            }
            Ok(())
        }
    }

    fn stills() -> Stills<Fake> {
        Stills {
            screen: Fake {
                changed: true,
                ..Fake::default()
            },
            last: None,
        }
    }

    fn ask(width: u32, since: &Value) -> Value {
        json!({
            "t": "still", "id": 7, "width": width, "height": 99, "quality": 60, "since": since,
            "bounds": { "x": 0, "y": 0, "width": 64, "height": 36 },
        })
    }

    #[test]
    fn a_screen_nothing_was_drawn_on_is_not_captured() {
        let mut stills = stills();
        let first = stills.answer(&ask(32, &Value::Null));
        assert_eq!(
            [&first["t"], &first["id"], &first["width"], &first["height"]],
            [&json!("picture"), &json!(7), &json!(32), &json!(18)]
        );
        // The first bytes of every JPEG.
        assert!(first["jpeg"].as_str().unwrap().starts_with("/9j/"));
        for _ in 0..3 {
            let again = stills.answer(&ask(32, &first["tag"]));
            assert_eq!(again["tag"], first["tag"]);
            assert!(again.get("jpeg").is_none());
        }
        assert_eq!(stills.screen.taken, 1);
        // Somebody who does not have it gets it, and that takes no capture either.
        assert_eq!(stills.answer(&ask(32, &Value::Null)), first);
        assert_eq!(stills.screen.taken, 1);
    }

    #[test]
    fn what_was_drawn_is_only_sent_when_it_looks_different() {
        let mut stills = stills();
        let first = stills.answer(&ask(32, &Value::Null));
        stills.screen.changed = true;
        let same = stills.answer(&ask(32, &first["tag"]));
        assert!(same.get("jpeg").is_none());
        stills.screen.changed = true;
        stills.screen.color = 200;
        let other = stills.answer(&ask(32, &first["tag"]));
        assert!(other.get("jpeg").is_some());
        assert_ne!(other["tag"], first["tag"]);
        assert_eq!(stills.screen.taken, 3);
    }

    #[test]
    fn another_size_or_quality_is_another_picture() {
        let mut stills = stills();
        let first = stills.answer(&ask(32, &Value::Null));
        let larger = stills.answer(&ask(48, &first["tag"]));
        assert_eq!(larger["width"], 48);
        assert!(larger.get("jpeg").is_some());
        let mut finer = ask(48, &larger["tag"]);
        finer["quality"] = json!(90);
        assert!(stills.answer(&finer).get("jpeg").is_some());
        assert_eq!(stills.screen.taken, 2, "the pixels were the same");
    }

    #[test]
    fn a_change_that_could_not_be_shown_is_shown_later() {
        let mut stills = stills();
        let first = stills.answer(&ask(32, &Value::Null));
        (
            stills.screen.changed,
            stills.screen.broken,
            stills.screen.color,
        ) = (true, true, 9);
        assert_eq!(stills.answer(&ask(32, &first["tag"]))["t"], "failed");
        stills.screen.broken = false;
        assert!(stills.answer(&ask(32, &first["tag"])).get("jpeg").is_some());
    }

    #[test]
    fn nonsense_is_answered_too() {
        let mut stills = stills();
        for (name, value) in [
            ("width", json!(0)),
            ("height", json!("x")),
            ("bounds", json!({})),
            ("quality", Value::Null),
        ] {
            let mut wrong = ask(32, &Value::Null);
            wrong[name] = value;
            let answer = stills.answer(&wrong);
            assert_eq!([&answer["t"], &answer["id"]], [&json!("failed"), &json!(7)]);
        }
    }

    #[test]
    fn a_picture_keeps_its_shape_and_never_grows() {
        assert_eq!(fit((1920, 1080), (832, 832)), (832, 468));
        assert_eq!(fit((1080, 1920), (480, 270)), (152, 270));
        assert_eq!(fit((800, 600), (1920, 1920)), (800, 600));
        assert_eq!(fit((10_000, 2), (100, 100)), (100, 1));
    }

    #[test]
    fn base64_is_what_everybody_else_writes() {
        for (bytes, text) in [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(base64(bytes.as_bytes()), text);
        }
        assert_eq!(base64(&[255, 254, 253]), "//79");
    }
}
