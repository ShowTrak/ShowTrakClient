//! How much there is to do, and how far it is.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::problem::Problem;

const SAY_EVERY: Duration = Duration::from_millis(200);

#[derive(Default, Clone, Copy, PartialEq, Debug)]
pub struct Totals {
    pub files: u64,
    pub folders: u64,
    pub bytes: u64,
}

impl Totals {
    fn json(self) -> Value {
        json!({ "Files": self.files, "Folders": self.folders, "Bytes": self.bytes })
    }

    /// Add what is at a path and below. What cannot be read is not counted.
    pub fn add(&mut self, path: &Path, cancel: &AtomicBool) {
        let Ok(info) = path.symlink_metadata() else {
            return;
        };
        if !info.is_dir() {
            self.files += 1;
            self.bytes += if info.is_file() { info.len() } else { 0 };
            return;
        }
        self.folders += 1;
        let Ok(entries) = path.read_dir() else { return };
        for entry in entries.flatten() {
            if cancel.load(Ordering::Relaxed) {
                return;
            }
            self.add(&entry.path(), cancel);
        }
    }
}

/// Says how far a job is, now and then, and stops it when it is no longer wanted.
pub struct Pace<'a> {
    pub total: Totals,
    pub done: Totals,
    said: Instant,
    cancel: &'a AtomicBool,
    say: &'a (dyn Fn(Value) + Sync),
}

impl<'a> Pace<'a> {
    pub fn new(cancel: &'a AtomicBool, say: &'a (dyn Fn(Value) + Sync)) -> Self {
        let (total, done) = Default::default();
        Pace {
            total,
            done,
            said: Instant::now(),
            cancel,
            say,
        }
    }

    pub fn check(&self) -> Result<(), Problem> {
        if self.cancel.load(Ordering::Relaxed) {
            Err(Problem::cancelled())
        } else {
            Ok(())
        }
    }

    /// So much more is done.
    pub fn more(&mut self, files: u64, bytes: u64) -> Result<(), Problem> {
        self.done.files += files;
        self.done.bytes += bytes;
        if self.said.elapsed() >= SAY_EVERY {
            self.said = Instant::now();
            (self.say)(self.json());
        }
        self.check()
    }

    pub fn json(&self) -> Value {
        json!({
            "Total": self.total.json(),
            "DoneBytes": self.done.bytes.min(self.total.bytes),
            "DoneFiles": self.done.files.min(self.total.files),
        })
    }
}
