//! Waiting, as `win/system.rs` does it on Windows, and being gone.

use std::io::{PipeReader, PipeWriter, Read, Write};
use std::net::TcpStream;
use std::os::fd::AsFd;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use rustix::event::{PollFd, PollFlags, Timespec, poll};

/// How much later than the show this runs: as the Client asks of what it starts.
const NICE: i32 = 10;

/// The machine's real job is playing a show: that goes first.
pub fn step_back() {
    let _ = rustix::process::setpriority_process(None, NICE);
}

/// Be gone at once, without the clean-up of every library loaded.
pub fn leave() -> ! {
    unsafe extern "C" {
        safe fn _exit(code: i32) -> !;
    }
    _exit(0)
}

/// Wakes one waiting thread, and is over once it has.
pub struct Event {
    raised: AtomicBool,
    reader: PipeReader,
    writer: PipeWriter,
}

impl Event {
    pub fn set(&self) {
        // One byte is enough, however often this is called before anybody looks.
        if !self.raised.swap(true, Ordering::AcqRel) {
            let _ = (&self.writer).write(&[1]);
        }
    }

    pub fn wait(&self, longest: Duration) -> bool {
        let woken = wait(&mut [PollFd::new(&self.reader, PollFlags::IN)], longest);
        self.lower(woken)
    }

    fn lower(&self, woken: bool) -> bool {
        if woken {
            // In this order: between the two nothing more is written.
            let _ = (&self.reader).read(&mut [0]);
            self.raised.store(false, Ordering::Release);
        }
        woken
    }
}

impl Default for Event {
    fn default() -> Event {
        // Fails only when the machine is out of them, and then nothing else works.
        let (reader, writer) = std::io::pipe().expect("no event");
        Event {
            raised: AtomicBool::new(false),
            reader,
            writer,
        }
    }
}

/// Says when a socket has something to say or has room again.
pub struct Watch(TcpStream);

impl Watch {
    /// Also makes the socket non-blocking.
    pub fn new(socket: &TcpStream) -> Option<Watch> {
        socket.set_nonblocking(true).ok()?;
        socket.try_clone().ok().map(Watch)
    }

    /// False when the time is up. `full`: something is waiting for room.
    pub fn wait(&self, or: Option<&Event>, full: bool, longest: Duration) -> bool {
        let wanted = if full {
            PollFlags::IN | PollFlags::OUT
        } else {
            PollFlags::IN
        };
        let socket = PollFd::from_borrowed_fd(self.0.as_fd(), wanted);
        let Some(event) = or else {
            return wait(&mut [socket], longest);
        };
        let mut all = [socket, PollFd::new(&event.reader, PollFlags::IN)];
        let woken = wait(&mut all, longest);
        event.lower(!all[1].revents().is_empty());
        woken
    }
}

fn wait(what: &mut [PollFd<'_>], longest: Duration) -> bool {
    // Rounded up to what it counts in: a wait of 0.4 ms must not become a busy loop.
    let millis = longest.as_micros().div_ceil(1000) as u64;
    let longest = Timespec {
        tv_sec: (millis / 1000) as i64,
        tv_nsec: ((millis % 1000) * 1_000_000) as i64,
    };
    // Interrupted is as good as woken: everybody who waits looks for themselves.
    poll(what, Some(&longest)).map_or(true, |ready| ready > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::time::Instant;

    const SOON: Duration = Duration::from_millis(20);

    #[test]
    fn an_event_wakes_once_however_often_it_was_set() {
        let event = Event::default();
        assert!(!event.wait(Duration::ZERO));
        for _ in 0..3 {
            event.set();
        }
        assert!(event.wait(SOON));
        assert!(!event.wait(Duration::ZERO));
        event.set();
        assert!(event.wait(SOON), "and again afterwards");
    }

    #[test]
    fn nothing_that_was_set_is_missed() {
        let event = Arc::new(Event::default());
        let done = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (setter, told) = (event.clone(), done.clone());
        let thread = std::thread::spawn(move || {
            for count in 1..=20_000 {
                told.store(count, Ordering::Release);
                setter.set();
            }
        });
        while done.load(Ordering::Acquire) < 20_000 {
            assert!(event.wait(Duration::from_secs(5)));
        }
        thread.join().unwrap();
    }

    #[test]
    fn a_socket_or_an_event_ends_the_wait() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let ours = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (mut theirs, _) = listener.accept().unwrap();
        let (watch, event) = (Watch::new(&ours).unwrap(), Event::default());
        let started = Instant::now();
        assert!(!watch.wait(Some(&event), false, SOON));
        assert!(started.elapsed() >= SOON);
        // There is room, but nobody is waiting for that.
        assert!(watch.wait(Some(&event), true, SOON));
        event.set();
        assert!(watch.wait(Some(&event), false, SOON));
        assert!(!watch.wait(Some(&event), false, Duration::ZERO));
        theirs.write_all(b"x").unwrap();
        assert!(watch.wait(None, false, Duration::from_secs(5)));
    }
}
