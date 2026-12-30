//! `showtrak-desktop session`: one live session from the first line to the last.
//! The desktop service's worker is the same thing with more rights.

use std::io::BufRead;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};

use super::desktop::Follower;
use super::link::{self, Command, End, Listener, Outbox};
use super::source::{Source, Wishes};
use super::{system, timing};
use crate::input::windows::Windows;
use crate::input::{Bounds, Replayer};
use crate::lines;
use crate::stream::message::{self, FromServer};
use crate::stream::request::{self, Start};

/// How often it is tried again to let go of a key that Windows did not let us.
const SETTLE_EVERY: Duration = Duration::from_millis(250);

/// What the server says, carried out. Lives on the connection's thread.
struct Operator {
    replayer: Replayer<Windows>,
    outbox: Arc<Outbox>,
    wishes: Arc<Wishes>,
    /// The client's own preference. It decides, not the server.
    allowed: bool,
    on: bool,
    /// Whether whoever started this can press Ctrl+Alt+Del.
    attention: bool,
}

impl Operator {
    fn control(&mut self, on: bool, refused: bool) {
        if !on {
            self.replayer.release();
        }
        self.on = on;
        self.outbox.say(&message::control(on, refused));
    }
}

impl Listener for Operator {
    fn text(&mut self, text: &str) -> Option<End> {
        match message::parse(text)? {
            FromServer::Ack(seq) => {
                self.wishes
                    .acks
                    .lock()
                    .unwrap_or_else(|held| held.into_inner())
                    .push((seq, Instant::now()));
                self.wishes.wake.set();
            }
            FromServer::Preset(preset) => {
                *self
                    .wishes
                    .preset
                    .lock()
                    .unwrap_or_else(|held| held.into_inner()) = Some(preset);
                self.wishes.wake.set();
            }
            FromServer::Rate(fps) => {
                *self
                    .wishes
                    .limit
                    .lock()
                    .unwrap_or_else(|held| held.into_inner()) = Some(fps);
                self.wishes.wake.set();
            }
            FromServer::KeyFrame => {
                self.wishes.key.store(true, Ordering::Release);
                self.wishes.wake.set();
            }
            FromServer::Control(on) => self.control(on && self.allowed, on && !self.allowed),
            FromServer::Input(events) if self.on => {
                self.replayer.apply(&events);
                self.wishes.touched.store(true, Ordering::Release);
            }
            FromServer::Input(_) => {}
            FromServer::SecureAttention => {
                if self.on && self.attention {
                    lines::say(&json!({ "t": "sas" }));
                }
            }
            FromServer::Stop => return Some(End::closed()),
        }
        None
    }

    fn command(&mut self, command: Command) -> Option<End> {
        match command {
            Command::AllowControl(allowed) => {
                self.allowed = allowed;
                if self.on && !allowed {
                    self.control(false, true);
                }
                None
            }
            Command::End(end) => Some(end),
        }
    }

    fn sent(&mut self) {
        timing::sent();
        self.wishes.wake.set();
    }

    fn unfinished(&mut self) -> Option<Duration> {
        self.replayer.settle().then_some(SETTLE_EVERY)
    }
}

impl Drop for Operator {
    fn drop(&mut self) {
        self.replayer.leave();
    }
}

pub fn exit_line(end: &End) -> Value {
    json!({ "t": "exit", "reason": end.reason, "error": end.error })
}

/// Say how it went and be gone at once. Leaving politely would run the clean-up of
/// every graphics driver loaded, and one that hangs would leave a process behind.
pub fn finish(end: &End) -> ! {
    timing::report();
    lines::say(&exit_line(end));
    unsafe {
        let _ = TerminateProcess(GetCurrentProcess(), 0);
    }
    std::process::exit(0)
}

/// The rest of standard input, for as long as the session lasts.
fn listen(outbox: Arc<Outbox>, connected: Arc<AtomicBool>) {
    let mut input = std::io::stdin().lock();
    loop {
        let end = match lines::next(&mut input) {
            None => End::closed(),
            Some(line) => match line["t"].as_str() {
                // The service says why when it is stopped under a session.
                Some("stop") => match line["error"].as_str() {
                    Some(error) => End::failed(error),
                    None => End::asked(&line["reason"]),
                },
                Some("allow-control") => {
                    let on = line["on"].as_bool() == Some(true);
                    outbox.command(Command::AllowControl(on));
                    continue;
                }
                _ => continue,
            },
        };
        if !connected.load(Ordering::Acquire) {
            finish(&end);
        }
        outbox.command(Command::End(end));
        return;
    }
}

/// Read the request. `None`: the caller left without asking for anything.
pub fn read_start(input: &mut impl BufRead) -> Option<Result<(Start, Value), String>> {
    let line = lines::next(input)?;
    if line["t"] != "start" {
        return Some(Err("The first line has to be start.".into()));
    }
    Some(Start::parse(&line).map(|start| (start, line)))
}

/// `session`, as the signed-in user, and `service worker`, as the system account.
pub fn main(follow: bool) -> ! {
    let request = read_start(&mut std::io::stdin().lock());
    let end = match request {
        None => End::closed(),
        Some(Err(error)) => End::failed(error),
        Some(Ok((start, line))) => {
            let certificate = line["certificate"]
                .as_str()
                .and_then(request::parse_certificate);
            match certificate {
                Some(certificate) => run(&start, certificate, follow),
                None => End::failed("The server's certificate cannot be read."),
            }
        }
    };
    finish(&end)
}

/// `follow`: this runs as the system account and goes along onto secure desktops.
pub fn run(start: &Start, certificate: Vec<u8>, follow: bool) -> End {
    system::step_back();
    let outbox = Outbox::new();
    let wishes = Wishes::new();
    let bounds: Arc<Mutex<Bounds>> = Arc::new(Mutex::new(start.bounds));
    let connected = Arc::new(AtomicBool::new(false));

    // Capture gets ready while the connection is made: the first frame waits for
    // whichever takes longer, not for both.
    {
        let (wishes, outbox, bounds) = (wishes.clone(), outbox.clone(), bounds.clone());
        let preset = start.preset;
        std::thread::spawn(move || {
            let follower = Follower::new(follow);
            let result = Source::new(wishes, outbox.clone(), bounds, follower, preset)
                .map_err(End::failed)
                .and_then(|mut source| source.run());
            if let Err(end) = result {
                outbox.command(Command::End(end));
            }
        });
    }
    {
        let (outbox, connected) = (outbox.clone(), connected.clone());
        std::thread::spawn(move || listen(outbox, connected));
    }

    let connection = match link::connect(start, certificate) {
        Ok(connection) => connection,
        Err(error) => {
            wishes.stop.store(true, Ordering::Release);
            return End::failed(sentence(&error));
        }
    };
    connected.store(true, Ordering::Release);
    lines::say(&json!({ "t": "connected" }));

    let mut operator = Operator {
        replayer: Replayer::new(Windows::new(bounds, Follower::new(follow))),
        outbox: outbox.clone(),
        wishes: wishes.clone(),
        allowed: start.allow_control,
        on: false,
        attention: follow,
    };
    let end = connection.run(&outbox, &mut operator);
    drop(operator);
    wishes.stop.store(true, Ordering::Release);
    end
}

/// Errors are written to be read: a capital in front, a full stop behind.
pub fn sentence(text: &str) -> String {
    let mut characters = text.chars();
    let first = characters
        .next()
        .map(|first| first.to_uppercase().to_string());
    let text = first.unwrap_or_default() + characters.as_str();
    if text.ends_with('.') {
        text
    } else {
        text + "."
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_error_becomes_a_sentence() {
        assert_eq!(sentence("it broke"), "It broke.");
        assert_eq!(sentence("It broke."), "It broke.");
    }

    #[test]
    fn the_first_line_has_to_be_a_request() {
        assert!(read_start(&mut "".as_bytes()).is_none());
        assert!(
            read_start(&mut "{\"t\":\"stop\"}\n".as_bytes())
                .unwrap()
                .is_err()
        );
        assert!(
            read_start(&mut "{\"t\":\"start\"}\n".as_bytes())
                .unwrap()
                .is_err()
        );
    }
}
