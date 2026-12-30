//! Names that are given to files and folders.

use std::path::{Path, PathBuf};

use super::problem::Problem;

/// Characters Windows has no names with. macOS and Linux only miss the slash.
const FORBIDDEN: &str = if cfg!(windows) { "\\/:*?\"<>|" } else { "/" };
const DEVICES: [&str; 6] = ["con", "prn", "aux", "nul", "com", "lpt"];

/// Whether a file can have this name here, said by somebody who typed it.
pub fn check(name: &str) -> Result<(), Problem> {
    if name.is_empty() || name == "." || name == ".." {
        return Err(Problem::failed("It needs a name"));
    }
    if name.contains(|c: char| FORBIDDEN.contains(c) || c == '\0') {
        let message = if cfg!(windows) {
            "A name cannot have \\ / : * ? \" < > | in it"
        } else {
            "A name cannot have / in it"
        };
        return Err(Problem::failed(message));
    }
    if cfg!(windows) && !fits_windows(name) {
        return Err(Problem::failed("Windows cannot use that name"));
    }
    Ok(())
}

fn fits_windows(name: &str) -> bool {
    if name.ends_with(['.', ' ']) || name.chars().any(|c| c.is_control()) {
        return false;
    }
    let stem = name.split('.').next().unwrap_or_default().to_lowercase();
    let device = stem.trim_end_matches(|c: char| c.is_ascii_digit() && c != '0');
    let digits = stem.len() - device.len();
    !DEVICES.contains(&device) || (digits != usize::from(device == "com" || device == "lpt"))
}

/// `Report.pdf` as `Report (2).pdf`. As the shared transfer code does it.
pub fn numbered(name: &str, number: u32) -> String {
    match name.rfind('.') {
        _ if number < 2 => name.to_owned(),
        Some(dot) if dot > 0 => format!("{} ({number}){}", &name[..dot], &name[dot..]),
        _ => format!("{name} ({number})"),
    }
}

/// Whether there is something, a link that leads nowhere included.
pub fn is_there(path: &Path) -> bool {
    path.symlink_metadata().is_ok()
}

/// The first name like this one that is free in a folder.
pub fn unused(folder: &Path, name: &str) -> Result<PathBuf, Problem> {
    (1..=1000)
        .map(|number| folder.join(numbered(name, number)))
        .find(|path| !is_there(path))
        .ok_or_else(|| Problem::failed("There are too many of that name"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_come_before_the_extension() {
        assert_eq!(numbered("show.tar.gz", 1), "show.tar.gz");
        assert_eq!(numbered("show.wav", 2), "show (2).wav");
        assert_eq!(numbered(".profile", 3), ".profile (3)");
        assert_eq!(numbered("Media", 2), "Media (2)");
    }

    #[test]
    fn what_is_not_a_name() {
        for name in ["", ".", "..", "a/b", "a\0b"] {
            assert!(check(name).is_err(), "{name:?}");
        }
        for name in ["show.wav", ".hidden", "Ünïcode 日本", "a'b"] {
            assert!(check(name).is_ok(), "{name:?}");
        }
        assert_eq!(check("a:b").is_err(), cfg!(windows));
    }

    #[test]
    fn devices_are_not_names_on_windows() {
        for name in ["con", "NUL.txt", "com1", "LPT9.log", "end.", "end "] {
            assert!(!fits_windows(name), "{name:?}");
        }
        for name in ["console", "com", "com10", "null", "com0", "nul1", "a.con"] {
            assert!(fits_windows(name), "{name:?}");
        }
    }
}
