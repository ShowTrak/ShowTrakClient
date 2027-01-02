//! `service run`: the service itself. It passes requests to a worker in the session
//! at the machine, presses Ctrl+Alt+Del for it, and leaves when nobody needs it.

use std::io::{BufRead, BufReader, Write};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::{Value, json};
use windows::Win32::Foundation::{NO_ERROR, WIN32_ERROR};
use windows::Win32::Security::SECURITY_ATTRIBUTES;
use windows::Win32::Storage::FileSystem::{
    FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX,
};
use windows::Win32::System::Pipes::{
    CreateNamedPipeW, GetNamedPipeClientSessionId, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
    PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows::Win32::System::RemoteDesktop::WTSGetActiveConsoleSessionId;
use windows::Win32::System::Services::{
    RegisterServiceCtrlHandlerExW, SERVICE_ACCEPT_SHUTDOWN, SERVICE_ACCEPT_STOP,
    SERVICE_CONTROL_INTERROGATE, SERVICE_CONTROL_SHUTDOWN, SERVICE_CONTROL_STOP, SERVICE_RUNNING,
    SERVICE_START_PENDING, SERVICE_STATUS, SERVICE_STATUS_CURRENT_STATE, SERVICE_STATUS_HANDLE,
    SERVICE_STOP_PENDING, SERVICE_STOPPED, SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS,
    SetServiceStatus, StartServiceCtrlDispatcherW,
};
use windows::core::{BOOL, HSTRING, PWSTR};

use super::install::{self, Permissions};
use super::pipe::{Pipe, Read, accept};
use super::{NAME, PIPE, Record, worker};
use crate::lines;
use crate::stream::link;
use crate::stream::request::Start;
use crate::stream::session::sentence;
use crate::win::system::{Event, Owned, failed, system_function};

/// Nobody came: whoever started it is gone.
const FIRST_CALL: Duration = Duration::from_secs(20);
/// After a session, for the next one: changing the monitor opens a new session.
const NEXT_CALL: Duration = Duration::from_secs(3);
/// How long a caller gets for its request, and a worker for leaving.
const PATIENCE: Duration = Duration::from_secs(5);
/// One is open at a time. A second may be starting while the first is ending.
const MOST: usize = 3;

/// Read and write, but without the right to put up a pipe of the same name.
pub const PIPE_RIGHTS: u32 = 0x0012_019b;

static STOP: OnceLock<Event> = OnceLock::new();

fn stop() -> &'static Event {
    STOP.get_or_init(|| Event::new(true))
}

/// Hand over to the service manager. Fails when somebody starts it by hand.
pub fn main() -> Result<(), String> {
    let mut name: Vec<u16> = NAME.encode_utf16().chain([0]).collect();
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: PWSTR(name.as_mut_ptr()),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW::default(),
    ];
    unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) }
        .map_err(failed("this is only for the service manager to start"))
}

extern "system" fn control(
    code: u32,
    _: u32,
    _: *mut core::ffi::c_void,
    _: *mut core::ffi::c_void,
) -> u32 {
    match code {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => stop().set(),
        SERVICE_CONTROL_INTERROGATE => {}
        _ => return windows::Win32::Foundation::ERROR_CALL_NOT_IMPLEMENTED.0,
    }
    NO_ERROR.0
}

fn report(handle: SERVICE_STATUS_HANDLE, state: SERVICE_STATUS_CURRENT_STATE, error: WIN32_ERROR) {
    let status = SERVICE_STATUS {
        dwServiceType: SERVICE_WIN32_OWN_PROCESS,
        dwCurrentState: state,
        dwControlsAccepted: if state == SERVICE_RUNNING {
            SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN
        } else {
            0
        },
        dwWin32ExitCode: error.0,
        dwWaitHint: if state == SERVICE_RUNNING || state == SERVICE_STOPPED {
            0
        } else {
            15_000
        },
        ..Default::default()
    };
    unsafe {
        let _ = SetServiceStatus(handle, &status);
    }
}

/// The words somebody starts the service with are not even looked at.
extern "system" fn service_main(_: u32, _: *mut PWSTR) {
    let registered =
        unsafe { RegisterServiceCtrlHandlerExW(&HSTRING::from(NAME), Some(control), None) };
    let Ok(handle) = registered else { return };
    report(handle, SERVICE_START_PENDING, NO_ERROR);
    let outcome = serve(|| report(handle, SERVICE_RUNNING, NO_ERROR));
    report(handle, SERVICE_STOP_PENDING, NO_ERROR);
    // There is nobody to read a text here. The number shows up in the event log.
    let error = outcome.map_or(
        windows::Win32::Foundation::ERROR_SERVICE_SPECIFIC_ERROR,
        |()| NO_ERROR,
    );
    report(handle, SERVICE_STOPPED, error);
}

/// Put up the pipe. The first time it must not exist yet: then it is not ours.
fn listen(user: &str, first: bool) -> Result<Owned, String> {
    let permissions = Permissions::parse(&format!(
        "D:P(D;;GA;;;NU)(A;;GA;;;SY)(A;;{PIPE_RIGHTS:#x};;;{user})"
    ))?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: permissions.0.0,
        bInheritHandle: false.into(),
    };
    let mut flags = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED;
    if first {
        flags |= FILE_FLAG_FIRST_PIPE_INSTANCE;
    }
    let pipe = unsafe {
        CreateNamedPipeW(
            &HSTRING::from(PIPE),
            flags,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            MOST as u32 + 1,
            64 * 1024,
            64 * 1024,
            0,
            Some(&attributes),
        )
    };
    if pipe.is_invalid() {
        return Err(failed("the pipe cannot be put up")(
            windows::core::Error::from_thread(),
        ));
    }
    Ok(Owned(pipe))
}

fn serve(ready: impl FnOnce()) -> Result<(), String> {
    let record = Arc::new(Record::read()?);
    let mut pipe = listen(&record.user, true)?;
    ready();
    let ended = Arc::new(Event::new(false));
    let open = Arc::new(AtomicUsize::new(0));
    let mut sessions = Vec::new();
    let mut patience = FIRST_CALL;
    loop {
        let limit = (open.load(Ordering::Acquire) == 0).then_some(patience);
        let called = accept(&pipe, limit, &[stop().handle(), ended.handle()])
            .map_err(failed("the pipe broke"));
        if stop().wait(Duration::ZERO) {
            break;
        }
        match called {
            Ok(true) => {}
            // A session ended: from now on the time counts. Or it is up.
            Ok(false) if limit.is_none() => continue,
            Ok(false) if ended.wait(Duration::ZERO) => continue,
            Ok(false) => break,
            // Somebody called and left again at once.
            Err(_) => {
                pipe = listen(&record.user, false)?;
                continue;
            }
        }
        let taken = std::mem::replace(&mut pipe, listen(&record.user, false)?);
        patience = NEXT_CALL;
        if open.load(Ordering::Acquire) >= MOST {
            continue;
        }
        open.fetch_add(1, Ordering::AcqRel);
        let (record, ended, open) = (record.clone(), ended.clone(), open.clone());
        sessions.retain(|session: &std::thread::JoinHandle<()>| !session.is_finished());
        sessions.push(std::thread::spawn(move || {
            session(&Arc::new(Pipe::new(taken)), &record);
            open.fetch_sub(1, Ordering::AcqRel);
            ended.set();
        }));
    }
    drop(pipe);
    for session in sessions {
        let _ = session.join();
    }
    Ok(())
}

/// One caller, from its request to the end of its worker.
fn session(pipe: &Arc<Pipe>, record: &Record) {
    let refuse = |error: String| {
        pipe.write(&json!({ "t": "refused", "error": error }));
        // Let it be read before the pipe goes.
        pipe.read(Some(Duration::from_secs(1)), &[stop().handle()]);
    };
    let Read::Line(line) = pipe.read(Some(PATIENCE), &[stop().handle()]) else {
        return;
    };
    if line["t"] == "remove" {
        return remove(pipe, record);
    }
    let at_the_machine = unsafe { WTSGetActiveConsoleSessionId() };
    let mut from = u32::MAX;
    let known = unsafe { GetNamedPipeClientSessionId(pipe.handle(), &mut from) };
    if known.is_err() || from != at_the_machine {
        return refuse("the caller is not at the machine itself".into());
    }
    let start = match Start::parse(&line) {
        Ok(start) => start,
        Err(error) => return refuse(error),
    };
    let mut worker = match worker::start(from) {
        Ok(worker) => worker,
        Err(error) => return refuse(error),
    };
    let mut request = start.to_line();
    request["certificate"] = json!(record.certificate);
    if writeln!(worker.input, "{request}").is_err() {
        worker.end(Duration::ZERO);
        return refuse("the worker does not listen".into());
    }
    pipe.write(&json!({ "t": "accepted" }));

    // What the worker says goes to the caller, except what is meant for the service.
    let Ok(output) = worker.output.try_clone() else {
        return;
    };
    let Ok(errors) = worker.errors.try_clone() else {
        return;
    };
    let answers = {
        let pipe = pipe.clone();
        std::thread::spawn(move || pass_on(output, &pipe))
    };
    let log = {
        let pipe = pipe.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(errors).lines().map_while(Result::ok) {
                pipe.write(&json!({ "t": "log", "text": line }));
            }
        })
    };

    let others = [stop().handle(), worker.process.0];
    let mut error = None;
    loop {
        match pipe.read(None, &others) {
            Read::Line(line) => {
                if let Some(line) = order(&line) {
                    let _ = writeln!(worker.input, "{line}");
                }
            }
            Read::Gone => break,
            Read::Nothing => {
                if stop().wait(Duration::ZERO) {
                    error = Some("The desktop service was stopped.");
                }
                break;
            }
        }
    }
    let _ = writeln!(worker.input, "{}", json!({ "t": "stop", "error": error }));
    worker.end(PATIENCE);
    let said_goodbye = answers.join().unwrap_or(false);
    let _ = log.join();
    if !said_goodbye {
        let error = error.unwrap_or("The desktop service's worker ended unexpectedly.");
        pipe.write(&json!({ "t": "exit", "reason": "failed", "error": error, "cut": true }));
    }
    // The caller hangs up once it has read everything.
    pipe.read(Some(Duration::from_secs(1)), &[]);
}

/// The Client is being uninstalled, or its user wants the service gone. Whoever may
/// use it may also do without it: that takes rights away and gives none.
fn remove(pipe: &Pipe, record: &Record) {
    let answer = match install::remove_itself(record) {
        Ok(left) => json!({ "t": "removed", "left": left }),
        Err(error) => json!({ "t": "refused", "error": error }),
    };
    let removed = answer["t"] == "removed";
    pipe.write(&answer);
    // The caller hangs up once it has read this.
    pipe.read(Some(Duration::from_secs(1)), &[]);
    if removed {
        stop().set();
    }
}

/// The two things a caller may say once its session runs, made anew.
fn order(line: &Value) -> Option<Value> {
    match line["t"].as_str()? {
        "allow-control" => Some(json!({ "t": "allow-control", "on": line["on"] == true })),
        "stop" => Some(json!({ "t": "stop", "reason": link::reason(&line["reason"]) })),
        _ => None,
    }
}

/// True when the worker said how it ended.
fn pass_on(output: std::fs::File, pipe: &Pipe) -> bool {
    let mut output = BufReader::new(output);
    let mut ended = false;
    while let Some(line) = lines::next(&mut output) {
        match line["t"].as_str() {
            Some("sas") => secure_attention(),
            Some("exit") => {
                ended = true;
                pipe.write(&line);
            }
            _ => {
                pipe.write(&line);
            }
        }
    }
    ended
}

/// Ctrl+Alt+Del. Windows takes it from a service only, and only where the policy
/// allows it.
fn secure_attention() {
    type SendSas = unsafe extern "system" fn(BOOL);
    match system_function!("sas.dll", "SendSAS", SendSas) {
        Ok(send) => unsafe { send(false.into()) },
        Err(error) => eprintln!("{}", sentence(&error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_two_orders_get_through_and_only_as_they_should_be() {
        assert_eq!(
            order(&json!({ "t": "allow-control", "on": true, "extra": 1 })),
            Some(json!({ "t": "allow-control", "on": true }))
        );
        assert_eq!(
            order(&json!({ "t": "allow-control", "on": "true" })),
            Some(json!({ "t": "allow-control", "on": false }))
        );
        assert_eq!(
            order(&json!({ "t": "stop", "reason": "display-changed" })),
            Some(json!({ "t": "stop", "reason": "display-changed" }))
        );
        for reason in [json!(null), json!(5), json!("something else")] {
            assert_eq!(
                order(&json!({ "t": "stop", "reason": reason, "error": "x" })),
                Some(json!({ "t": "stop", "reason": null }))
            );
        }
        for other in [
            json!({ "t": "input", "events": [] }),
            json!({ "t": "start" }),
            json!({ "t": "remove" }),
            json!([]),
            json!({}),
        ] {
            assert_eq!(order(&other), None);
        }
    }
}
