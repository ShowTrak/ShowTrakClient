//! The stream connection: a WebSocket over TLS, held to one certificate.
//!
//! One thread owns the socket. Others leave messages in a queue and wake it; it
//! sleeps until one of those or the network has something to say.

use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::os::windows::io::AsRawSocket;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use rustls::pki_types::ServerName;
use rustls::{ClientConnection, Error as TlsError};
use serde_json::Value;
use tungstenite::client::ClientRequestBuilder;
use tungstenite::handshake::HandshakeError;
use tungstenite::protocol::WebSocketConfig;
use tungstenite::{Error as SocketError, Message, WebSocket};
use windows::Win32::Networking::WinSock::{
    FD_CLOSE, FD_READ, FD_WRITE, SOCKET, WSAEVENT, WSAEventSelect,
};

use super::system::{Event, wait_any};
use crate::lines;
use crate::stream::pinned;
use crate::stream::request::Start;
use crate::stream::traffic::Traffic;

const CONNECT: Duration = Duration::from_secs(5);
const HANDSHAKE: Duration = Duration::from_secs(10);
const PING_EVERY: Duration = Duration::from_secs(5);
const SILENCE: Duration = Duration::from_secs(15);
/// How long the last messages get to leave when the session is over.
const FAREWELL: Duration = Duration::from_secs(1);
const MAX_MESSAGE: usize = 256 * 1024;

/// TLS over a socket that may or may not be blocking.
struct Tls {
    session: ClientConnection,
    socket: TcpStream,
    traffic: Traffic,
}

impl Read for Tls {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        loop {
            // A frame on its way out must not hold up what is coming in.
            while self.session.wants_write() {
                match self.session.write_tls(&mut self.socket) {
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    other => other?,
                };
            }
            match self.session.reader().read(buffer) {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                other => {
                    self.traffic.received += *other.as_ref().unwrap_or(&0) as u64;
                    return other;
                }
            }
            if self.session.read_tls(&mut self.socket)? == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            self.session
                .process_new_packets()
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        }
    }
}

impl Write for Tls {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        let mut taken = self.session.writer().write(buffer)?;
        if taken == 0 {
            self.flush()?;
            taken = self.session.writer().write(buffer)?;
        }
        self.traffic.sent += taken as u64;
        Ok(taken)
    }

    fn flush(&mut self) -> io::Result<()> {
        while self.session.is_handshaking() {
            self.session.complete_io(&mut self.socket)?;
        }
        while self.session.wants_write() {
            self.session.write_tls(&mut self.socket)?;
        }
        Ok(())
    }
}

fn dial(start: &Start) -> Result<TcpStream, String> {
    let addresses = (start.host.as_str(), start.port)
        .to_socket_addrs()
        .map_err(|error| format!("cannot find the server: {error}"))?;
    let mut last = "cannot find the server".to_owned();
    for address in addresses {
        match TcpStream::connect_timeout(&address, CONNECT) {
            Ok(socket) => return Ok(socket),
            Err(error) => last = format!("cannot reach the server: {error}"),
        }
    }
    Err(last)
}

fn secure(start: &Start, certificate: Vec<u8>) -> Result<Tls, String> {
    let config = pinned::config(certificate).map_err(|error| error.to_string())?;
    let name = ServerName::try_from(start.host.clone()).map_err(|error| error.to_string())?;
    let session = ClientConnection::new(config, name).map_err(|error| error.to_string())?;
    let socket = dial(start)?;
    let _ = socket.set_nodelay(true);
    let _ = socket.set_read_timeout(Some(HANDSHAKE));
    let _ = socket.set_write_timeout(Some(HANDSHAKE));
    let mut tls = Tls {
        session,
        socket,
        traffic: Traffic::default(),
    };
    // On its own, before the token is sent: who is this?
    tls.flush().map_err(|error| {
        let pinned = error
            .get_ref()
            .and_then(|inner| inner.downcast_ref::<TlsError>())
            .is_some_and(|error| matches!(error, TlsError::InvalidCertificate(_)));
        if pinned {
            "the server at this address does not have the expected certificate".to_owned()
        } else {
            format!("no encrypted connection to the server: {error}")
        }
    })?;
    Ok(tls)
}

/// A connection the server has accepted the token on.
pub struct Connection(WebSocket<Tls>);

pub fn connect(start: &Start, certificate: Vec<u8>) -> Result<Connection, String> {
    let tls = secure(start, certificate)?;
    let uri = start
        .url()
        .parse()
        .map_err(|_| "the server address makes no sense")?;
    let request = ClientRequestBuilder::new(uri)
        .with_header("Authorization", format!("Bearer {}", start.token));
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE))
        .write_buffer_size(0);
    match tungstenite::client::client_with_config(request, tls, Some(config)) {
        Ok((socket, _)) => {
            let raw = &socket.get_ref().socket;
            let _ = raw.set_read_timeout(None);
            let _ = raw.set_write_timeout(None);
            Ok(Connection(socket))
        }
        Err(HandshakeError::Failure(SocketError::Http(response))) => Err(format!(
            "the server refused the connection ({})",
            response.status().as_u16()
        )),
        Err(error) => Err(format!("the server did not answer: {error}")),
    }
}

/// Why the session is over: a reason of the contract, and what went wrong.
#[derive(Debug, Clone, PartialEq)]
pub struct End {
    pub reason: &'static str,
    pub error: Option<String>,
}

/// Why a session can be ended from outside (`RemoteDesktopExitInfo.Reason`).
const REASONS: [&str; 7] = [
    "closed",
    "replaced",
    "disabled",
    "ended-on-client",
    "client-disconnected",
    "display-changed",
    "permission",
];

/// The reason somebody gave, if it is one there is.
pub fn reason(given: &Value) -> Option<&'static str> {
    let given = given.as_str()?;
    REASONS.into_iter().find(|reason| *reason == given)
}

impl End {
    /// Ended by whoever started it, who may have said why: the operator is told.
    pub fn asked(given: &Value) -> End {
        End {
            reason: reason(given).unwrap_or("closed"),
            error: None,
        }
    }

    pub fn closed() -> End {
        End {
            reason: "closed",
            error: None,
        }
    }

    pub fn failed(error: impl Into<String>) -> End {
        End {
            reason: "failed",
            error: Some(error.into()),
        }
    }
}

/// What other threads ask of the one that owns the connection.
#[derive(Debug, PartialEq)]
pub enum Command {
    AllowControl(bool),
    End(End),
}

#[derive(Default)]
struct Queue {
    messages: VecDeque<Message>,
    commands: VecDeque<Command>,
}

/// The way to the connection for every other thread.
pub struct Outbox {
    queue: Mutex<Queue>,
    /// Frames that have not left the machine yet.
    frames: AtomicUsize,
    wake: Event,
}

impl Outbox {
    pub fn new() -> Arc<Outbox> {
        Arc::new(Outbox {
            queue: Mutex::new(Queue::default()),
            frames: AtomicUsize::new(0),
            wake: Event::new(false),
        })
    }

    fn queue(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(|held| held.into_inner())
    }

    pub fn say(&self, message: &Value) {
        let text = Message::text(message.to_string());
        self.queue().messages.push_back(text);
        self.wake.set();
    }

    pub fn frame(&self, message: Vec<u8>) {
        self.frames.fetch_add(1, Ordering::AcqRel);
        self.queue().messages.push_back(Message::binary(message));
        self.wake.set();
    }

    pub fn unsent(&self) -> usize {
        self.frames.load(Ordering::Acquire)
    }

    pub fn command(&self, command: Command) {
        self.queue().commands.push_back(command);
        self.wake.set();
    }
}

/// The part of the session that lives on the connection's thread.
pub trait Listener {
    /// `Some` ends the session.
    fn text(&mut self, text: &str) -> Option<End>;
    fn command(&mut self, command: Command) -> Option<End>;
    /// A frame has left the machine.
    fn sent(&mut self);
    /// Before every wait. `Some`: come back after this long at the latest.
    fn unfinished(&mut self) -> Option<Duration>;
}

/// Did it work, or is it only not ready yet?
fn settled(result: Result<(), SocketError>) -> Result<bool, SocketError> {
    match result {
        Ok(()) => Ok(true),
        Err(SocketError::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => Ok(false),
        Err(error) => Err(error),
    }
}

fn lost(error: &SocketError) -> End {
    match error {
        SocketError::ConnectionClosed | SocketError::AlreadyClosed => End::closed(),
        _ => End::failed("The connection to the server was lost."),
    }
}

impl Connection {
    /// Carry messages both ways until the session is over. Blocks.
    pub fn run(mut self, outbox: &Outbox, listener: &mut impl Listener) -> End {
        let ready = Event::new(false);
        let raw = SOCKET(self.0.get_ref().socket.as_raw_socket() as usize);
        // Also makes the socket non-blocking.
        let events = (FD_READ | FD_WRITE | FD_CLOSE) as i32;
        if unsafe { WSAEventSelect(raw, Some(WSAEVENT(ready.handle().0 as isize)), events) } != 0 {
            return End::failed("The connection to the server could not be watched.");
        }
        let end = match self.pump(outbox, listener, &ready) {
            Ok(end) => end,
            Err(error) => lost(&error),
        };
        self.farewell(outbox, &end, &ready);
        if let Some(line) = self.0.get_mut().traffic.last() {
            lines::say(&line);
        }
        end
    }

    fn pump(
        &mut self,
        outbox: &Outbox,
        listener: &mut impl Listener,
        ready: &Event,
    ) -> Result<End, SocketError> {
        let mut heard = Instant::now();
        let mut pinged = heard;
        let mut sending = false;
        loop {
            // In first: an acknowledgement or a key must not wait for a large frame.
            loop {
                match self.0.read() {
                    Ok(Message::Text(text)) => {
                        heard = Instant::now();
                        if let Some(end) = listener.text(&text) {
                            return Ok(end);
                        }
                    }
                    Ok(_) => heard = Instant::now(),
                    Err(SocketError::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => {
                        break;
                    }
                    Err(error) => return Err(error),
                }
            }
            while let Some(command) = { outbox.queue().commands.pop_front() } {
                if let Some(end) = listener.command(command) {
                    return Ok(end);
                }
            }
            self.send(outbox, listener, &mut sending)?;

            let now = Instant::now();
            if now.duration_since(heard) >= SILENCE {
                return Ok(End::failed("The server stopped answering."));
            }
            if now.duration_since(pinged) >= PING_EVERY {
                pinged = now;
                settled(self.0.send(Message::Ping(Default::default())))?;
            }
            let mut next = (pinged + PING_EVERY).min(heard + SILENCE);
            let traffic = &mut self.0.get_mut().traffic;
            if let Some(line) = traffic.line(now) {
                lines::say(&line);
            }
            if let Some(due) = traffic.due() {
                next = next.min(due);
            }
            if let Some(soon) = listener.unfinished() {
                next = next.min(now + soon);
            }
            wait_any(
                &[ready.handle(), outbox.wake.handle()],
                Some(next.saturating_duration_since(now)),
            );
        }
    }

    /// Send what is waiting, one message at a time, until the socket is full.
    fn send(
        &mut self,
        outbox: &Outbox,
        listener: &mut impl Listener,
        sending: &mut bool,
    ) -> Result<(), SocketError> {
        loop {
            if !settled(self.0.flush())? {
                return Ok(());
            }
            if std::mem::take(sending) {
                outbox.frames.fetch_sub(1, Ordering::AcqRel);
                listener.sent();
            }
            let Some(message) = ({ outbox.queue().messages.pop_front() }) else {
                return Ok(());
            };
            *sending = message.is_binary();
            settled(self.0.write(message))?;
        }
    }

    /// Say goodbye, as far as the connection still allows it.
    fn farewell(&mut self, outbox: &Outbox, end: &End, ready: &Event) {
        let last = crate::stream::message::bye(end.reason, end.error.as_deref());
        // Frames that are still waiting are of no use any more; words are.
        let mut messages: Vec<Message> = {
            let mut queue = outbox.queue();
            queue
                .messages
                .drain(..)
                .filter(|message| message.is_text())
                .collect()
        };
        messages.push(Message::text(last.to_string()));
        for message in messages {
            if settled(self.0.write(message)).is_err() {
                return;
            }
        }
        let _ = self.0.close(None);
        let until = Instant::now() + FAREWELL;
        while let Ok(false) = settled(self.0.flush()) {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() || !ready.wait(left) {
                return;
            }
        }
    }
}
