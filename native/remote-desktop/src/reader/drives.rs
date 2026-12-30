//! The drives with a letter: local, removable and mapped ones.

use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows::Win32::NetworkManagement::WNet::WNetGetConnectionW;
use windows::Win32::Storage::FileSystem::{
    GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW,
};
use windows::core::{HSTRING, PWSTR};

use crate::system::{Com, text};

const REMOVABLE: u32 = 2;
const NETWORK: u32 = 4;
/// A share that is gone can take longer than this to say so. It is then left out.
const LONGEST: Duration = Duration::from_secs(10);

fn with_letters() -> impl Iterator<Item = (char, u32)> {
    let there = unsafe { GetLogicalDrives() };
    (0..26u8)
        .filter(move |index| there >> index & 1 == 1)
        .map(|index| {
            let letter = char::from(b'A' + index);
            let kind = unsafe { GetDriveTypeW(&HSTRING::from(format!("{letter}:\\"))) };
            (letter, kind)
        })
}

/// "C3,E2": each letter and what kind of drive it is. Reads no drive.
pub fn letters() -> String {
    let each = with_letters().map(|(letter, kind)| format!("{letter}{kind}"));
    each.collect::<Vec<_>>().join(",")
}

fn row(letter: char, kind: u32) -> Value {
    let root = HSTRING::from(format!("{letter}:\\"));
    let (mut label, mut system) = ([0u16; 261], [0u16; 261]);
    let (mut free, mut size) = (0u64, 0u64);
    let named = unsafe {
        GetVolumeInformationW(&root, Some(&mut label), None, None, None, Some(&mut system))
    };
    let sized = unsafe { GetDiskFreeSpaceExW(&root, None, Some(&mut size), Some(&mut free)) };
    let named = named.is_ok();
    let sized = sized.is_ok();
    json!({
        "Drive": format!("{letter}:"),
        "Label": named.then(|| text(&label)),
        "FileSystem": named.then(|| text(&system)),
        "Size": sized.then_some(size),
        "Free": sized.then_some(free),
        "Type": kind,
        "Provider": (kind == NETWORK).then(|| share_of(letter)).flatten(),
    })
}

/// What a letter is mapped to: `\\server\share`.
fn share_of(letter: char) -> Option<String> {
    let mut share = [0u16; 1024];
    let mut length = share.len() as u32;
    let into = Some(PWSTR(share.as_mut_ptr()));
    let name = HSTRING::from(format!("{letter}:"));
    let found = unsafe { WNetGetConnectionW(&name, into, &mut length) };
    found.is_ok().then(|| text(&share))
}

pub fn list() -> Result<String, String> {
    let (say, hear) = mpsc::channel();
    let mut waiting = 0;
    for (letter, kind) in with_letters().filter(|(_, kind)| (REMOVABLE..=NETWORK).contains(kind)) {
        let say = say.clone();
        waiting += 1;
        std::thread::spawn(move || {
            let _com = Com::start();
            let _ = say.send((letter, row(letter, kind)));
        });
    }
    let end = Instant::now() + LONGEST;
    let mut rows = Vec::new();
    while rows.len() < waiting {
        let left = end.saturating_duration_since(Instant::now());
        match hear.recv_timeout(left) {
            Ok(read) => rows.push(read),
            Err(_) => break,
        }
    }
    rows.sort_by_key(|(letter, _)| *letter);
    Ok(Value::Array(rows.into_iter().map(|(_, row)| row).collect()).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_the_drive_windows_is_on() {
        let drive = std::env::var("SystemDrive").unwrap();
        let rows: Vec<Value> = serde_json::from_str(&list().unwrap()).unwrap();
        let system = rows.iter().find(|row| row["Drive"] == *drive).unwrap();
        assert!(system["Size"].as_u64() > system["Free"].as_u64());
        assert!(letters().contains(&format!("{}3", &drive[..1])));
    }
}
