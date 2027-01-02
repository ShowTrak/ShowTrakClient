//! `showtrak-desktop input` (macOS, Linux): replays what is written to its standard
//! input until that ends. It waits for the next line and does nothing else, so it
//! costs nothing while nobody moves the mouse.
//!
//! A long text takes many seconds to type. The lines are read on a thread of their
//! own meanwhile, so that letting go, or the caller being gone, ends it at once.

use std::io::{BufRead, BufReader};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, channel};
#[cfg(target_os = "macos")]
use std::{sync::mpsc::Sender, thread::JoinHandle};

use serde_json::Value;
#[cfg(target_os = "macos")]
use serde_json::json;

use super::{Backend, Bounds, Replayer};
use crate::lines;

/// Set while something has been read that ends what is being typed.
#[derive(Clone, Default)]
pub struct Stop(Arc<AtomicUsize>);

impl Stop {
    pub fn is_set(&self) -> bool {
        self.0.load(Ordering::Relaxed) > 0
    }

    fn raise(&self) {
        self.0.fetch_add(1, Ordering::Relaxed);
    }

    /// One `release` has been done.
    fn lower(&self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

pub fn run<B: Backend>(open: impl FnOnce(Bounds, Stop) -> Result<B, String>) -> Result<(), String> {
    serve(BufReader::new(std::io::stdin()), open).map(|_| ())
}

/// Answers what replayed it, once there is nothing more. None: nothing came at all.
pub(super) fn serve<B: Backend>(
    mut input: impl BufRead + Send + 'static,
    open: impl FnOnce(Bounds, Stop) -> Result<B, String>,
) -> Result<Option<Replayer<B>>, String> {
    let bounds = match lines::next(&mut input) {
        Some(first) if first["t"] == "init" => {
            Bounds::parse(&first["bounds"]).ok_or("the monitor's bounds make no sense")?
        }
        Some(_) => return Err("the first line has to be init".into()),
        None => return Ok(None),
    };
    let stop = Stop::default();
    let mut replayer = Replayer::new(open(bounds, stop.clone())?);
    replay(&read(input, stop.clone()), &mut replayer, &stop);
    // The caller is gone or finished: nothing may stay held down.
    replayer.release();
    Ok(Some(replayer))
}

/// The same for a session that is in this program: replays on a thread of its own what
/// it is handed. Lets go of everything when it is dropped, and is gone after that.
#[cfg(target_os = "macos")]
pub struct Hand {
    lines: Option<Sender<Value>>,
    stop: Stop,
    thread: Option<JoinHandle<()>>,
}

#[cfg(target_os = "macos")]
impl Hand {
    pub fn open<B: Backend>(
        bounds: Bounds,
        open: impl FnOnce(Bounds, Stop) -> Result<B, String> + Send + 'static,
    ) -> Result<Hand, String> {
        let (lines, read) = channel();
        let (opened, ready) = channel();
        let stop = Stop::default();
        let stop_there = stop.clone();
        let thread = std::thread::spawn(move || {
            // Made where it is used: it is not for handing around.
            let mut replayer = match open(bounds, stop_there.clone()) {
                Ok(backend) => Replayer::new(backend),
                Err(error) => {
                    let _ = opened.send(Err(error));
                    return;
                }
            };
            let _ = opened.send(Ok(()));
            replay(&read, &mut replayer, &stop_there);
            replayer.release();
        });
        ready.recv().map_err(|_| "it did not start")??;
        Ok(Hand {
            lines: Some(lines),
            stop,
            thread: Some(thread),
        })
    }

    pub fn replay(&self, events: Value) {
        if let Some(lines) = &self.lines {
            let _ = lines.send(json!({ "t": "input", "events": events }));
        }
    }
}

#[cfg(target_os = "macos")]
impl Drop for Hand {
    fn drop(&mut self) {
        // For good: what is being typed ends here, and so does the thread.
        self.stop.raise();
        self.lines = None;
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn read(mut input: impl BufRead + Send + 'static, stop: Stop) -> Receiver<Value> {
    let (lines, read) = channel();
    std::thread::spawn(move || {
        while let Some(line) = lines::next(&mut input) {
            if line["t"] == "release" {
                stop.raise();
            }
            if lines.send(line).is_err() {
                return;
            }
        }
        // For good: the caller is gone.
        stop.raise();
    });
    read
}

fn replay<B: Backend>(lines: &Receiver<Value>, replayer: &mut Replayer<B>, stop: &Stop) {
    for line in lines {
        match line.get("t").and_then(Value::as_str) {
            Some("input") => replayer.apply(&line["events"]),
            Some("release") => {
                replayer.release();
                stop.lower();
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::time::Duration;

    use super::*;
    use crate::input::Button;
    use crate::keys::Key;

    /// Types as slowly as a Mac does.
    struct Slow {
        typed: usize,
        held: i32,
        stop: Stop,
    }

    impl Backend for Slow {
        fn move_to(&mut self, _: f64, _: f64) {}
        fn button(&mut self, _: Button, _: bool) {}
        fn wheel(&mut self, _: f64, _: f64) {}
        fn key(&mut self, _: &'static Key, down: bool, _: bool) {
            self.held += if down { 1 } else { -1 };
        }
        fn text(&mut self, text: &str) {
            for _ in text.chars() {
                if self.stopped() {
                    break;
                }
                self.typed += 1;
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        fn stopped(&self) -> bool {
            self.stop.is_set()
        }
    }

    const INIT: &str = r#"{"t":"init","bounds":{"x":0,"y":0,"width":800,"height":600}}"#;

    fn slow(_: Bounds, stop: Stop) -> Result<Slow, String> {
        Ok(Slow {
            typed: 0,
            held: 0,
            stop,
        })
    }

    /// Sends the first lines, and the rest once a text can have begun.
    fn serve_in_two(first: String, rest: &'static str) -> Slow {
        let (reader, mut writer) = std::io::pipe().unwrap();
        writer
            .write_all(format!("{INIT}\n{first}\n").as_bytes())
            .unwrap();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            writer.write_all(rest.as_bytes()).unwrap();
        });
        serve(BufReader::new(reader), slow)
            .unwrap()
            .unwrap()
            .into_backend()
    }

    fn typing(text: &str) -> String {
        let held = r#"{"t":"k","c":"ControlLeft","d":true}"#;
        format!(r#"{{"t":"input","events":[{held},{{"t":"x","s":"{text}"}}]}}"#)
    }

    #[test]
    fn a_long_text_ends_with_the_caller_and_nothing_stays_held() {
        let slow = serve_in_two(typing(&"a".repeat(20_000)), "");
        assert!(
            (1..2_000).contains(&slow.typed),
            "{} were typed",
            slow.typed
        );
        assert_eq!(slow.held, 0);
    }

    #[test]
    fn letting_go_ends_a_long_text_and_what_comes_later_is_typed() {
        let rest = concat!(
            "{\"t\":\"release\"}\n",
            "{\"t\":\"input\",\"events\":[{\"t\":\"k\",\"c\":\"KeyA\",\"d\":true}]}\n",
        );
        let slow = serve_in_two(typing(&"a\\n".repeat(20_000)), rest);
        assert!(
            (1..2_000).contains(&slow.typed),
            "{} were typed",
            slow.typed
        );
        assert_eq!(slow.held, 0);
    }

    #[test]
    fn a_short_text_is_typed_whole() {
        let (reader, mut writer) = std::io::pipe().unwrap();
        writer
            .write_all(format!("{INIT}\n{}\n", typing("abc")).as_bytes())
            .unwrap();
        let ended = std::thread::spawn(move || serve(BufReader::new(reader), slow));
        std::thread::sleep(Duration::from_millis(50));
        drop(writer);
        let slow = ended.join().unwrap().unwrap().unwrap().into_backend();
        assert_eq!((slow.typed, slow.held), (3, 0));
    }
}
