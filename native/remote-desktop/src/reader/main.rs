//! `showtrak-reader`: what the Client's monitors want to know about a Windows machine -
//! its applications, services, sound, drives, battery, temperatures, USB devices and
//! monitors - and the few things they do with an application or a volume.
//!
//! JSON lines in both directions. A request is `{"id":1,"op":"services"}`, and its answer
//! `{"id":1,"ok":"..."}`, or `{"id":1,"error":{"code":"refused","message":"..."}}`. What is
//! in `ok` is, to the letter, what the Client's PowerShell scripts print for the same
//! question: the Client reads both with the same code, and asks PowerShell where this
//! program is missing, blocked or at a loss (src/Modules/PowerShell/reader.ts).
//!
//! Each request has a thread of its own: WMI or a share that is gone can take many
//! seconds, and nothing else waits for them. It ends with its standard input.

// Nothing may ever show on the screen, a console window least of all.
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod applications;
#[cfg(windows)]
mod audio;
#[cfg(windows)]
mod control;
#[cfg(windows)]
mod displays;
#[cfg(windows)]
mod drives;
#[cfg(windows)]
#[path = "../lines.rs"]
mod lines;
#[cfg(windows)]
mod sensors;
#[cfg(windows)]
mod services;
#[cfg(windows)]
mod system;
#[cfg(windows)]
mod usb;
#[cfg(windows)]
mod wmi;

#[cfg(windows)]
fn answer(request: &serde_json::Value) -> Result<String, String> {
    let text = |field: &str| request[field].as_str().unwrap_or_default();
    match text("op") {
        "applications" => applications::list(),
        "application-close" => Ok(control::close(text("name"))),
        "application-end" => Ok(control::end(text("name"))),
        "application-open" => Ok(control::open(text("path"), text("folder"))),
        "application-activate" => Ok(control::activate(text("app"))),
        "audio" => audio::list(),
        "audio-level" => audio::set(
            text("device"),
            request["volume"].as_f64(),
            request["muted"].as_bool(),
        ),
        "services" => services::list(),
        "drives" => drives::list(),
        "drive-letters" => Ok(drives::letters()),
        "drive-health" => Ok(sensors::drive_health()),
        "battery" => sensors::battery(),
        "temperatures" => {
            let sources = request["sources"].as_array().map(Vec::as_slice);
            let sources = sources.unwrap_or_default().iter();
            Ok(sensors::temperatures(
                sources.filter_map(serde_json::Value::as_str),
            ))
        }
        "usb" => usb::list(),
        "monitors" => sensors::monitors(),
        "screen-layout" => Ok(displays::layout()),
        op => Err(format!("there is no {op}")),
    }
}

#[cfg(windows)]
fn main() {
    use serde_json::json;

    system::prepare();
    let mut input = std::io::stdin().lock();
    while let Some(request) = lines::next(&mut input) {
        let work = move || {
            let _com = system::Com::start();
            lines::say(&match answer(&request) {
                Ok(ok) => json!({ "id": request["id"], "ok": ok }),
                Err(error) => {
                    let error = json!({ "code": "refused", "message": error });
                    json!({ "id": request["id"], "error": error })
                }
            });
        };
        // Without a thread there is no answer, and the Client asks PowerShell.
        let _ = std::thread::Builder::new().spawn(work);
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("showtrak-reader is for Windows");
    std::process::exit(2);
}
