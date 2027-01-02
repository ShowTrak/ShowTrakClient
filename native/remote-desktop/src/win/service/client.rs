//! `session --service`: the user's end of the pipe. To its caller it is a session
//! like any other. When the service cannot be used it becomes an ordinary one, which
//! shows everything but the secure desktop: a picture beats an error message.

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows::Win32::Foundation::{ERROR_SERVICE_ALREADY_RUNNING, HANDLE};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_OVERLAPPED, FILE_SHARE_NONE, OPEN_EXISTING, SECURITY_IDENTIFICATION,
    SECURITY_SQOS_PRESENT,
};
use windows::Win32::System::Pipes::GetNamedPipeServerProcessId;
use windows::Win32::System::Services::{SERVICE_QUERY_STATUS, SERVICE_START, StartServiceW};
use windows::core::HSTRING;

use super::host::PIPE_RIGHTS;
use super::pipe::{Pipe, Read};
use super::{PIPE, Record, ServiceHandle, open, query};
use crate::input::windows::release_everything;
use crate::lines;
use crate::stream::link::{self, End};
use crate::stream::request::{self, Start};
use crate::stream::session::{finish, read_start};
use crate::win::session::run;
use crate::win::system::{Owned, failed};

/// Starting the service, also when it was just about to stop.
const REACH: Duration = Duration::from_secs(8);
/// The worker has to be up by then.
const ANSWER: Duration = Duration::from_secs(10);

pub fn main() -> ! {
    let (start, line) = match read_start(&mut std::io::stdin().lock()) {
        None => finish(&End::closed()),
        Some(Err(error)) => finish(&End::failed(error)),
        Some(Ok(request)) => request,
    };
    let certificate = line["certificate"]
        .as_str()
        .and_then(request::parse_certificate);
    let Some(certificate) = certificate else {
        finish(&End::failed("The server's certificate cannot be read."))
    };
    match ask(&start, &certificate) {
        Ok(pipe) => finish(&relay(&Arc::new(pipe))),
        Err(error) => {
            eprintln!("going on without the desktop service: {error}");
            finish(&run(&start, certificate, false))
        }
    }
}

/// Have the service take itself off this machine: the user it was installed for may
/// ask that of it, and nobody has to approve anything.
pub fn remove() -> Result<(), String> {
    if Record::read().is_err() {
        return Ok(());
    }
    let service =
        open(SERVICE_START | SERVICE_QUERY_STATUS).map_err(failed("this user cannot start it"))?;
    let pipe = Pipe::new(reach(&service)?);
    if !pipe.write(&json!({ "t": "remove" })) {
        return Err("it does not listen".into());
    }
    let answer = match pipe.read(Some(ANSWER), &[]) {
        Read::Line(line) if line["t"] == "removed" => line,
        Read::Line(line) => return Err(line["error"].as_str().unwrap_or("it refused").to_owned()),
        _ => return Err("it does not answer".into()),
    };
    // It is off the list once nobody looks at it any more.
    drop(pipe);
    drop(service);
    // A program cannot delete its own file, so that is left to this one.
    if let Some(left) = answer["left"].as_str() {
        let started = Instant::now();
        while let Err(error) = std::fs::remove_file(left) {
            if error.kind() == std::io::ErrorKind::NotFound || started.elapsed() > REACH {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    Ok(())
}

/// A pipe on which the service has taken the session on.
fn ask(start: &Start, certificate: &[u8]) -> Result<Pipe, String> {
    let record = Record::read()?;
    if request::parse_certificate(&record.certificate).as_deref() != Some(certificate) {
        return Err("it was installed for another server".into());
    }
    let service =
        open(SERVICE_START | SERVICE_QUERY_STATUS).map_err(failed("this user cannot start it"))?;
    let pipe = Pipe::new(reach(&service)?);
    if !pipe.write(&start.to_line()) {
        return Err("it does not listen".into());
    }
    match pipe.read(Some(ANSWER), &[]) {
        Read::Line(line) if line["t"] == "accepted" => Ok(pipe),
        Read::Line(line) => Err(line["error"].as_str().unwrap_or("it refused").to_owned()),
        _ => Err("it does not answer".into()),
    }
}

fn reach(service: &ServiceHandle) -> Result<Owned, String> {
    let started = Instant::now();
    loop {
        match unsafe { StartServiceW(service.0, None) } {
            Err(error) if error.code() != ERROR_SERVICE_ALREADY_RUNNING.to_hresult() => {
                return Err(failed("it does not start")(error));
            }
            _ => {}
        }
        let error = match connect(service) {
            Ok(pipe) => return Ok(pipe),
            Err(error) => error,
        };
        if started.elapsed() > REACH {
            return Err(error);
        }
        std::thread::sleep(Duration::from_millis(30));
    }
}

/// Open the pipe, and make sure that it is the service at the other end: another
/// program could have put one up under the same name to get at the token.
fn connect(service: &ServiceHandle) -> Result<Owned, String> {
    let pipe = unsafe {
        CreateFileW(
            &HSTRING::from(PIPE),
            PIPE_RIGHTS,
            FILE_SHARE_NONE,
            None,
            OPEN_EXISTING,
            // The other end may see who this is, but not act as them.
            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
            None,
        )
    }
    .map(Owned)
    .map_err(failed("its pipe is not there"))?;
    let process = query(service)
        .map_err(failed("it does not say how it is"))?
        .dwProcessId;
    let mut other = 0;
    unsafe { GetNamedPipeServerProcessId(HANDLE(pipe.raw()), &mut other) }
        .map_err(failed("its pipe is not there"))?;
    if other == 0 || other != process {
        return Err("another program answers in its place".into());
    }
    Ok(pipe)
}

fn relay(pipe: &Arc<Pipe>) -> End {
    {
        let pipe = pipe.clone();
        std::thread::spawn(move || {
            let mut input = std::io::stdin().lock();
            while let Some(line) = lines::next(&mut input) {
                pipe.write(&line);
            }
            pipe.write(&json!({ "t": "stop" }));
        });
    }
    loop {
        match pipe.read(None, &[]) {
            Read::Line(line) => match line["t"].as_str() {
                Some("log") => eprintln!("{}", line["text"].as_str().unwrap_or_default()),
                Some("exit") => return end(&line),
                _ => lines::say(&line),
            },
            _ => {
                release_everything();
                return End::failed("The desktop service is gone.");
            }
        }
    }
}

fn end(line: &Value) -> End {
    // A worker that was cut off has let go of nothing.
    if line["cut"] == true {
        release_everything();
    }
    End {
        reason: link::reason(&line["reason"]).unwrap_or("failed"),
        error: line["error"].as_str().map(str::to_owned),
    }
}
