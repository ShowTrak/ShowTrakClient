//! The pipe between a session of the user and the service: JSON lines both ways,
//! where nothing the other end does (or fails to do) can hold this end up.

use std::sync::Mutex;
use std::time::Duration;

use serde_json::Value;
use windows::Win32::Foundation::{ERROR_IO_PENDING, HANDLE};
use windows::Win32::Storage::FileSystem::{ReadFile, WriteFile};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

use crate::win::system::{Event, Owned, wait_any};

/// A start line with a certificate in it is a few KB.
const MAX_LINE: usize = 64 * 1024;
/// An end that does not take a line for this long is not there any more.
const WRITE_PATIENCE: Duration = Duration::from_secs(5);

/// Run one overlapped operation to its end. `None`: it was given up, because of the
/// time or because one of `others` was signalled.
fn finish(
    handle: HANDLE,
    longest: Option<Duration>,
    others: &[HANDLE],
    begin: impl FnOnce(*mut OVERLAPPED) -> windows::core::Result<()>,
) -> windows::core::Result<Option<u32>> {
    let done = Event::new(true);
    let mut overlapped = OVERLAPPED {
        hEvent: done.handle(),
        ..Default::default()
    };
    let mut count = 0;
    if let Err(error) = begin(&mut overlapped)
        && error.code() != ERROR_IO_PENDING.to_hresult()
    {
        return Err(error);
    }
    let mut handles = vec![done.handle()];
    handles.extend_from_slice(others);
    let gave_up = wait_any(&handles, longest) != Some(0);
    unsafe {
        if gave_up {
            let _ = CancelIoEx(handle, Some(&overlapped));
        }
        // Waits for the cancelling too: Windows writes to `overlapped` until then.
        match GetOverlappedResult(handle, &overlapped, &mut count, true) {
            Ok(()) => Ok(Some(count)),
            Err(_) if gave_up => Ok(None),
            Err(error) => Err(error),
        }
    }
}

/// Wait for somebody at the other end. False when given up.
pub fn accept(
    pipe: &Owned,
    longest: Option<Duration>,
    others: &[HANDLE],
) -> windows::core::Result<bool> {
    use windows::Win32::Foundation::ERROR_PIPE_CONNECTED;
    use windows::Win32::System::Pipes::ConnectNamedPipe;

    let result = finish(pipe.0, longest, others, |overlapped| unsafe {
        ConnectNamedPipe(pipe.0, Some(overlapped))
    });
    match result {
        // They were quicker than this.
        Err(error) if error.code() == ERROR_PIPE_CONNECTED.to_hresult() => Ok(true),
        other => Ok(other?.is_some()),
    }
}

pub enum Read {
    Line(Value),
    /// Something else came first, or the time is up.
    Nothing,
    /// The other end is gone, or does not talk sense.
    Gone,
}

pub struct Pipe {
    handle: Owned,
    received: Mutex<Vec<u8>>,
    writing: Mutex<()>,
}

impl Pipe {
    pub fn new(handle: Owned) -> Pipe {
        Pipe {
            handle,
            received: Mutex::new(Vec::new()),
            writing: Mutex::new(()),
        }
    }

    pub fn handle(&self) -> HANDLE {
        self.handle.0
    }

    /// The next line. For one thread at a time.
    pub fn read(&self, longest: Option<Duration>, others: &[HANDLE]) -> Read {
        let mut received = self
            .received
            .lock()
            .unwrap_or_else(|held| held.into_inner());
        loop {
            if let Some(end) = received.iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = received.drain(..=end).collect();
                return match serde_json::from_slice(&line) {
                    Ok(value) => Read::Line(value),
                    Err(_) => Read::Gone,
                };
            }
            if received.len() > MAX_LINE {
                return Read::Gone;
            }
            let mut buffer = [0u8; 4096];
            let result = finish(self.handle.0, longest, others, |overlapped| unsafe {
                ReadFile(self.handle.0, Some(&mut buffer), None, Some(overlapped))
            });
            match result {
                Ok(Some(0)) | Err(_) => return Read::Gone,
                Ok(None) => return Read::Nothing,
                Ok(Some(count)) => received.extend_from_slice(&buffer[..count as usize]),
            }
        }
    }

    /// False when the other end does not take it.
    pub fn write(&self, line: &Value) -> bool {
        let data = format!("{line}\n").into_bytes();
        let _one_at_a_time = self.writing.lock();
        let mut rest = &data[..];
        while !rest.is_empty() {
            let result = finish(
                self.handle.0,
                Some(WRITE_PATIENCE),
                &[],
                |overlapped| unsafe {
                    WriteFile(self.handle.0, Some(rest), None, Some(overlapped))
                },
            );
            match result {
                Ok(Some(count)) if count > 0 => rest = &rest[count as usize..],
                _ => return false,
            }
        }
        true
    }
}
