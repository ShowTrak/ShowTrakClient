//! What is in a folder.

use std::fs::{DirEntry, Metadata};
use std::io::ErrorKind;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde_json::{Value, json};

use super::access;
use super::names::is_there;
use super::problem::Problem;

struct Entry {
    name: String,
    folder: bool,
    size: u64,
    modified: u64,
    /// See `FileEntry` in the shared protocol.
    flags: String,
}

/// Unix leaves the hiding to a dot, Windows and macOS have a mark for it as well.
#[cfg(windows)]
fn is_hidden(_name: &str, info: &Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    // FILE_ATTRIBUTE_HIDDEN. What is hidden as a system file has this one too.
    info.file_attributes() & 2 != 0
}

#[cfg(target_os = "macos")]
fn is_hidden(name: &str, info: &Metadata) -> bool {
    use std::os::macos::fs::MetadataExt;
    // UF_HIDDEN
    name.starts_with('.') || info.st_flags() & 0x8000 != 0
}

#[cfg(target_os = "linux")]
fn is_hidden(name: &str, _info: &Metadata) -> bool {
    name.starts_with('.')
}

/// A folder Finder shows as one thing.
fn is_package(name: &str) -> bool {
    const PACKAGES: [&str; 3] = ["app", "bundle", "framework"];
    cfg!(target_os = "macos")
        && name
            .rsplit_once('.')
            .is_some_and(|(stem, end)| !stem.is_empty() && PACKAGES.contains(&end))
}

fn modified(info: &Metadata) -> u64 {
    let since = info
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok());
    since.map_or(0, |since| since.as_millis() as u64)
}

fn look(entry: &DirEntry) -> Option<Entry> {
    // On Windows it came with the list, and costs nothing.
    let mut info = entry.metadata().ok()?;
    let name = entry.file_name();
    let mut flags = String::new();
    if name.to_str().is_none() {
        flags.push('u');
    }
    let name = name.to_string_lossy().into_owned();
    if is_hidden(&name, &info) {
        flags.push('h');
    }
    if info.is_symlink() {
        flags.push('l');
        info = entry.path().metadata().unwrap_or(info);
    }
    if info.is_dir() && is_package(&name) {
        flags.push('p');
    }
    Some(Entry {
        folder: info.is_dir(),
        size: if info.is_file() { info.len() } else { 0 },
        modified: modified(&info),
        name,
        flags,
    })
}

/// FNV-1a: enough to see that something is another than it was.
fn stamp(entries: &[Entry]) -> String {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    let mut take = |bytes: &[u8]| {
        for byte in bytes {
            hash = (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3);
        }
    };
    for entry in entries {
        take(entry.name.as_bytes());
        take(&[0, u8::from(entry.folder)]);
        take(&entry.size.to_le_bytes());
        take(&entry.modified.to_le_bytes());
        take(entry.flags.as_bytes());
    }
    format!("{hash:016x}")
}

pub fn list(folder: &Path, unless: Option<&str>) -> Result<Value, Problem> {
    let mut entries = Vec::new();
    for entry in folder.read_dir()? {
        let entry = entry?;
        // It went between the one and the other.
        let Some(entry) = look(&entry) else { continue };
        if !is_part(&entry.name) {
            entries.push(entry);
        }
    }
    let stamp = stamp(&entries);
    if unless == Some(&stamp) {
        return Ok(json!({ "same": true, "stamp": stamp }));
    }
    let names: Vec<_> = entries
        .iter()
        .map(|entry| (entry.name.as_str(), entry.folder))
        .collect();
    let denied = access::denied(folder, &names);
    for (entry, denied) in entries.iter_mut().zip(denied) {
        if denied {
            entry.flags.push('x');
        }
    }
    let entries: Vec<Value> = entries
        .iter()
        .map(|entry| {
            let kind = if entry.folder { "d" } else { "f" };
            json!([entry.name, kind, entry.size, entry.modified, entry.flags])
        })
        .collect();
    Ok(json!({
        "stamp": stamp,
        "entries": entries,
        "writable": access::can_write(folder),
        "free": super::places::space(folder).map(|(_, free)| free),
    }))
}

/// What a transfer has in the folder until all of it is there (the shared `FolderPlace`).
fn is_part(name: &str) -> bool {
    name.starts_with(".ShowTrak ") && name.ends_with(".incomplete")
}

pub fn exists(folder: &Path, names: &[String]) -> Result<Value, Problem> {
    // One that is not there has nothing in it, and is no answer to the question.
    match folder.metadata() {
        Err(error) if error.kind() != ErrorKind::NotFound => return Err(error.into()),
        Err(_) => {
            return Err(Problem {
                code: "missing",
                message: "The folder is gone".into(),
            });
        }
        Ok(_) => {}
    }
    let there: Vec<_> = names
        .iter()
        .filter(|name| is_there(&folder.join(name)))
        .collect();
    Ok(json!({ "names": there }))
}
