//! What went wrong, in a sentence for the person who asked.

use std::io::{Error, ErrorKind};
use std::path::Path;

use serde_json::{Value, json};

#[derive(Debug, Clone, PartialEq)]
pub struct Problem {
    pub code: &'static str,
    pub message: String,
}

impl Problem {
    pub fn failed(message: &str) -> Self {
        Problem {
            code: "failed",
            message: message.to_owned(),
        }
    }

    pub fn exists() -> Self {
        Problem {
            code: "exists",
            message: "There is something of that name already".to_owned(),
        }
    }

    pub fn cancelled() -> Self {
        Problem {
            code: "cancelled",
            message: "It was cancelled".to_owned(),
        }
    }

    pub fn json(&self) -> Value {
        json!({ "code": self.code, "message": self.message })
    }
}

impl From<Error> for Problem {
    fn from(error: Error) -> Self {
        let known = |code, message: &str| Problem {
            code,
            message: message.to_owned(),
        };
        match error.kind() {
            ErrorKind::PermissionDenied => known("denied", "Permission denied"),
            ErrorKind::NotFound => known("missing", "It is no longer there"),
            ErrorKind::AlreadyExists => Problem::exists(),
            ErrorKind::DirectoryNotEmpty => known("failed", "The folder is not empty"),
            ErrorKind::NotADirectory => known("failed", "That is not a folder"),
            ErrorKind::ReadOnlyFilesystem => known("failed", "The disk is read-only"),
            ErrorKind::StorageFull | ErrorKind::QuotaExceeded => {
                known("failed", "The disk is full")
            }
            ErrorKind::FileTooLarge => known("failed", "It is too large for the disk"),
            ErrorKind::InvalidFilename => known("failed", "Its name cannot be used here"),
            ErrorKind::ResourceBusy | ErrorKind::ExecutableFileBusy => {
                known("failed", "Another program is using it")
            }
            _ => from_system(&error),
        }
    }
}

#[cfg(windows)]
fn from_system(error: &Error) -> Problem {
    Problem::failed(match error.raw_os_error() {
        // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
        Some(32 | 33) => "Another program is using it",
        // ERROR_NOT_READY
        Some(21) => "There is no disk in it",
        // ERROR_BAD_NETPATH, ERROR_BAD_NET_NAME, ERROR_NETWORK_UNREACHABLE
        Some(53 | 67 | 1231) => "The network share cannot be reached",
        _ => return unknown(error),
    })
}

#[cfg(not(windows))]
fn from_system(error: &Error) -> Problem {
    unknown(error)
}

fn unknown(error: &Error) -> Problem {
    // `Something went wrong (os error 5)`: the number is of no use to anybody.
    let message = error.to_string();
    let end = message.find(" (os error").unwrap_or(message.len());
    Problem::failed(message[..end].trim_end_matches('.'))
}

/// What a job could not do: how many, and the first few.
#[derive(Default)]
pub struct Problems {
    pub failed: u64,
    list: Vec<(String, String)>,
}

impl Problems {
    const MOST: usize = 20;

    pub fn note(&mut self, path: &Path, problem: &Problem) {
        self.failed += 1;
        if self.list.len() < Self::MOST {
            let name = path.file_name().unwrap_or(path.as_os_str());
            self.list
                .push((name.to_string_lossy().into_owned(), problem.message.clone()));
        }
    }

    pub fn json(&self) -> Value {
        self.list
            .iter()
            .map(|(path, error)| json!({ "Path": path, "Error": error }))
            .collect()
    }
}
