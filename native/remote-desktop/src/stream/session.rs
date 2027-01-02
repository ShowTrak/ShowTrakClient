//! One live session from the first line to the last, on every system whose picture
//! this program makes itself. Where that comes from and what replays the input is
//! handed in.

use std::io::BufRead;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::link::{self, Command, End, Listener, Outbox};
use super::live::Wishes;
use super::message::{self, FromServer};
use super::request::{self, Start};
use super::system;
use crate::lines;

/// What replays the operator's mouse and keyboard. Dropped with the session, and then
/// nothing may stay held down.
pub trait Hands {
    /// The operator takes control. `Err`: what is missing for it, as the contract names it.
    fn take(&mut self) -> Result<(), &'static str>;
    fn replay(&mut self, events: Value);
    /// Let go of every key and button.
    fn release(&mut self);
    /// Before every wait. `Some`: come back after this long at the latest.
    fn unfinished(&mut self) -> Option<Duration> {
        None
    }
}

/// What the server says, carried out. Lives on the connection's thread.
struct Operator<H> {
    hands: H,
    outbox: Arc<Outbox>,
    wishes: Arc<Wishes>,
    /// The client's own preference. It decides, not the server.
    allowed: bool,
    on: bool,
    /// Whether whoever started this can press Ctrl+Alt+Del.
    attention: bool,
}

impl<H: Hands> Operator<H> {
    fn control(&mut self, on: bool) {
        let refused = if !on {
            None
        } else if !self.allowed {
            Some("view-only")
        } else if self.on {
            None
        } else {
            self.hands.take().err()
        };
        self.say_control(on && refused.is_none(), refused);
    }

    fn say_control(&mut self, on: bool, refused: Option<&str>) {
        if !on {
            self.hands.release();
        }
        self.on = on;
        self.outbox.say(&message::control(on, refused));
    }
}

impl<H: Hands> Listener for Operator<H> {
    fn text(&mut self, text: &str) -> Option<End> {
        match message::parse(text)? {
            FromServer::Ack(seq) => self.wishes.ack(seq, Instant::now()),
            FromServer::Preset(preset) => self.wishes.wish_preset(preset),
            FromServer::Rate(fps) => self.wishes.wish_limit(fps),
            FromServer::KeyFrame => {
                self.wishes.key.store(true, Ordering::Release);
                self.wishes.wake.set();
            }
            FromServer::Control(on) => self.control(on),
            FromServer::Input(events) if self.on => {
                self.hands.replay(events);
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
                    self.say_control(false, Some("view-only"));
                }
                None
            }
            Command::End(end) => Some(end),
        }
    }

    fn sent(&mut self) {
        #[cfg(windows)]
        crate::win::timing::sent();
        self.wishes.wake.set();
    }

    fn unfinished(&mut self) -> Option<Duration> {
        self.hands.unfinished()
    }
}

pub fn exit_line(end: &End) -> Value {
    json!({ "t": "exit", "reason": end.reason, "error": end.error })
}

/// Say how it went and be gone at once.
pub fn finish(end: &End) -> ! {
    lines::say(&exit_line(end));
    system::leave()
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

/// The request on standard input, carried out by `run`, which is given the certificate
/// to hold the server to.
pub fn main(run: impl FnOnce(&Start, Vec<u8>) -> End) -> ! {
    let request = read_start(&mut std::io::stdin().lock());
    let end = match request {
        None => End::closed(),
        Some(Err(error)) => End::failed(error),
        Some(Ok((start, line))) => {
            let certificate = line["certificate"]
                .as_str()
                .and_then(request::parse_certificate);
            match certificate {
                Some(certificate) => run(&start, certificate),
                None => End::failed("The server's certificate cannot be read."),
            }
        }
    };
    finish(&end)
}

/// `capture` makes the picture, on a thread of its own, until it is told to stop or
/// cannot go on.
pub fn run<H: Hands>(
    start: &Start,
    certificate: Vec<u8>,
    attention: bool,
    capture: impl FnOnce(Arc<Wishes>, Arc<Outbox>) -> Result<(), End> + Send + 'static,
    hands: impl FnOnce() -> H,
) -> End {
    system::step_back();
    let outbox = Outbox::new();
    let wishes = Wishes::new();
    let connected = Arc::new(AtomicBool::new(false));

    // Capture gets ready while the connection is made: the first frame waits for
    // whichever takes longer, not for both.
    {
        let (wishes, outbox) = (wishes.clone(), outbox.clone());
        std::thread::spawn(move || {
            if let Err(end) = capture(wishes, outbox.clone()) {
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
        hands: hands(),
        outbox: outbox.clone(),
        wishes: wishes.clone(),
        allowed: start.allow_control,
        on: false,
        attention,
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

    /// Writes down what it is told.
    #[derive(Default)]
    struct Written {
        missing: Option<&'static str>,
        what: Vec<String>,
    }

    impl Hands for Written {
        fn take(&mut self) -> Result<(), &'static str> {
            self.what.push("take".into());
            self.missing.map_or(Ok(()), Err)
        }
        fn replay(&mut self, events: Value) {
            self.what.push(events.to_string());
        }
        fn release(&mut self) {
            self.what.push("release".into());
        }
    }

    fn operator(allowed: bool, missing: Option<&'static str>) -> Operator<Written> {
        Operator {
            hands: Written {
                missing,
                what: Vec::new(),
            },
            outbox: Outbox::new(),
            wishes: Wishes::new(),
            allowed,
            on: false,
            attention: false,
        }
    }

    const ON: &str = r#"{"type":"control","on":true}"#;
    const OFF: &str = r#"{"type":"control","on":false}"#;
    const INPUT: &str = r#"{"type":"input","events":[1]}"#;

    #[test]
    fn input_is_replayed_only_while_the_operator_has_control() {
        let mut operator = operator(true, None);
        for text in [INPUT, ON, INPUT, ON, OFF, INPUT] {
            assert!(operator.text(text).is_none());
        }
        assert_eq!(operator.hands.what, ["take", "[1]", "release"]);
        let said = operator.outbox.said();
        assert_eq!(said.len(), 3);
        assert_eq!(
            (&said[0]["on"], &said[0]["reason"]),
            (&json!(true), &json!(null))
        );
        assert_eq!(said[2]["on"], json!(false));
    }

    #[test]
    fn why_there_is_no_control_is_said() {
        let mut refused = operator(false, None);
        refused.text(ON);
        refused.text(INPUT);
        assert_eq!(refused.hands.what, ["release"]);
        assert_eq!(refused.outbox.said()[0]["reason"], "view-only");

        let mut missing = operator(true, Some("permission"));
        missing.text(ON);
        missing.text(INPUT);
        assert_eq!(missing.hands.what, ["take", "release"]);
        let said = missing.outbox.said();
        assert_eq!(
            (&said[0]["on"], &said[0]["reason"]),
            (&json!(false), &json!("permission"))
        );
    }

    #[test]
    fn the_client_can_take_control_back() {
        let mut operator = operator(true, None);
        operator.text(ON);
        assert!(operator.command(Command::AllowControl(false)).is_none());
        operator.text(INPUT);
        assert_eq!(operator.hands.what, ["take", "release"]);
        assert_eq!(operator.outbox.said()[1]["reason"], "view-only");
        // Said once: nothing changes when it is said again.
        operator.command(Command::AllowControl(false));
        assert_eq!(operator.outbox.said().len(), 2);
    }
}
