//! `showtrak-desktop files`: looks through the files of this machine and works with
//! them, for the Files tab of ShowTrak Server.
//!
//! JSON lines in both directions. A request is `{"id":1,"op":"list",...}`, and its
//! answer `{"id":1,"ok":{...}}` or `{"id":1,"error":{"code":"denied","message":"..."}}`.
//! What takes a while says `{"id":1,"progress":{...}}` in between, and ends early on
//! `{"op":"cancel","id":1}`. Each request has a thread of its own: a share that is gone
//! can take half a minute to say so, and nothing else waits for it.
//!
//! It holds nothing open between requests and ends with its standard input. The same
//! program is what the administrator helper starts for what this user may not do.

mod access;
#[cfg(windows)]
mod bin;
mod count;
mod jobs;
mod list;
mod names;
mod places;
mod problem;
#[cfg(test)]
mod tests;
mod transfer;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use crate::lines;
use problem::Problem;

/// What is asked of a request that is under way.
type Cancel = Arc<AtomicBool>;

fn path(request: &Value, field: &str) -> Result<PathBuf, Problem> {
    let path = PathBuf::from(request[field].as_str().unwrap_or_default());
    if path.is_absolute() {
        Ok(path)
    } else {
        Err(Problem::failed("That is not a whole path"))
    }
}

fn texts(request: &Value, field: &str) -> Vec<String> {
    let list = request[field].as_array().map(Vec::as_slice);
    list.unwrap_or_default()
        .iter()
        .filter_map(|item| item.as_str().map(str::to_owned))
        .collect()
}

fn paths(request: &Value) -> Result<Vec<PathBuf>, Problem> {
    let paths: Vec<PathBuf> = texts(request, "paths")
        .into_iter()
        .map(PathBuf::from)
        .collect();
    if paths.is_empty() || paths.iter().any(|path| !path.is_absolute()) {
        return Err(Problem::failed("Nothing was named"));
    }
    Ok(paths)
}

fn answer(request: &Value, cancel: &Cancel) -> Result<Value, Problem> {
    let text = |field: &str| request[field].as_str().unwrap_or_default();
    let say = |progress: Value| lines::say(&json!({ "id": request["id"], "progress": progress }));
    match text("op") {
        "drives" => Ok(json!({ "drives": places::drives() })),
        "list" => list::list(&path(request, "path")?, request["unless"].as_str()),
        "writable" => Ok(json!({ "writable": access::can_write(&path(request, "path")?) })),
        "exists" => list::exists(&path(request, "folder")?, &texts(request, "names")),
        "make" => jobs::make(&path(request, "folder")?, text("name")),
        "rename" => jobs::rename(&path(request, "path")?, text("name")),
        "reach" => {
            let folder = path(request, "folder").ok();
            let reaches = access::reaches(&paths(request)?, folder.as_deref(), text("for"), cancel);
            Ok(json!({ "reaches": reaches }))
        }
        "copy" | "move" => transfer::run(
            &paths(request)?,
            &path(request, "folder")?,
            &transfer::Wish {
                moves: text("op") == "move",
                replaces: text("conflicts") == "replace",
                // A move that makes new files, which belong where they go.
                always_copies: request["fresh"] == true,
            },
            cancel,
            &say,
        ),
        "delete" => jobs::delete(&paths(request)?, cancel, &say),
        #[cfg(windows)]
        "bin" => bin::bin(&paths(request)?, cancel, &say),
        _ => Err(Problem::failed("That cannot be done")),
    }
}

pub fn main() -> Result<(), String> {
    #[cfg(windows)]
    quiet();
    let running: Arc<Mutex<HashMap<String, Cancel>>> = Arc::default();
    let mut input = std::io::stdin().lock();
    while let Some(request) = lines::next(&mut input) {
        let id = request["id"].to_string();
        if request["op"] == "cancel" {
            if let Some(cancel) = running.lock().unwrap().get(&id) {
                cancel.store(true, Ordering::Relaxed);
            }
            continue;
        }
        let cancel = Cancel::default();
        running.lock().unwrap().insert(id.clone(), cancel.clone());
        let running = running.clone();
        std::thread::spawn(move || {
            let said = match answer(&request, &cancel) {
                Ok(ok) => json!({ "id": request["id"], "ok": ok }),
                Err(problem) => json!({ "id": request["id"], "error": problem.json() }),
            };
            running.lock().unwrap().remove(&id);
            lines::say(&said);
        });
    }
    // Nobody is there any more. What is under way ends where nothing is half done.
    for cancel in running.lock().unwrap().values() {
        cancel.store(true, Ordering::Relaxed);
    }
    for _ in 0..100 {
        if running.lock().unwrap().is_empty() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    Ok(())
}

/// No "There is no disk in the drive" on the screen of the client.
#[cfg(windows)]
fn quiet() {
    use windows::Win32::System::Diagnostics::Debug::{
        SEM_FAILCRITICALERRORS, SEM_NOOPENFILEERRORBOX, SetErrorMode,
    };
    unsafe { SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX) };
}
