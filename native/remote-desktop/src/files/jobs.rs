//! New folders, other names, and deleting for good.

use std::fs::{self, Metadata};
use std::path::Path;
use std::sync::atomic::AtomicBool;

use serde_json::{Value, json};

use super::count::{Pace, Totals};
use super::names::{check, is_there, unused};
use super::problem::{Problem, Problems};

pub fn make(folder: &Path, name: &str) -> Result<Value, Problem> {
    check(name)?;
    let path = unused(folder, name)?;
    fs::create_dir(&path)?;
    adopt(&path);
    Ok(json!({ "path": path }))
}

pub fn rename(path: &Path, name: &str) -> Result<Value, Problem> {
    check(name)?;
    let (Some(folder), Some(before)) = (path.parent(), path.file_name()) else {
        return Err(Problem::failed("A drive cannot be renamed here"));
    };
    let to = folder.join(name);
    if to == path {
        return Ok(json!({ "path": path }));
    }
    path.symlink_metadata()?;
    // `show` to `Show`: on most disks of Windows and macOS that is the same file.
    let is_itself =
        before.to_string_lossy().to_lowercase() == name.to_lowercase() && !lists(folder, name);
    if is_there(&to) && !is_itself {
        return Err(Problem::exists());
    }
    fs::rename(path, &to)?;
    Ok(json!({ "path": to }))
}

/// Whether something is there under exactly this name.
fn lists(folder: &Path, name: &str) -> bool {
    let entries = folder.read_dir().into_iter().flatten().flatten();
    entries.into_iter().any(|entry| entry.file_name() == name)
}

/// What an administrator makes in somebody's folder is theirs, and not the administrator's.
#[cfg(unix)]
pub fn adopt(path: &Path) {
    use rustix::fs::{AtFlags, CWD, chownat};
    use rustix::process::{Gid, Uid, geteuid};
    use std::os::unix::fs::MetadataExt;
    if !geteuid().is_root() {
        return;
    }
    if let Some(folder) = path.parent().and_then(|folder| folder.metadata().ok()) {
        let (user, group) = (Uid::from_raw(folder.uid()), Gid::from_raw(folder.gid()));
        let _ = chownat(
            CWD,
            path,
            Some(user),
            Some(group),
            AtFlags::SYMLINK_NOFOLLOW,
        );
    }
}

/// On Windows it is: a new file has the rights its folder gives it.
#[cfg(windows)]
pub fn adopt(_path: &Path) {}

pub fn delete(
    paths: &[std::path::PathBuf],
    cancel: &AtomicBool,
    say: &(dyn Fn(Value) + Sync),
) -> Result<Value, Problem> {
    let mut pace = Pace::new(cancel, say);
    let mut problems = Problems::default();
    for path in paths {
        pace.total.add(path, cancel);
    }
    // What is freed is of no interest while it goes: what counts is how many are left.
    pace.total = Totals {
        bytes: 0,
        ..pace.total
    };
    for path in paths {
        if path.parent().is_none() {
            problems.note(path, &Problem::failed("A drive cannot be deleted"));
            continue;
        }
        remove(path, &mut pace, &mut problems)?;
    }
    Ok(super::transfer::outcome(&pace, &problems))
}

/// Remove it and all that is in it. Only being cancelled is an error: anything else is
/// noted, and the rest goes on. Answers whether it is gone.
pub fn remove(path: &Path, pace: &mut Pace, problems: &mut Problems) -> Result<bool, Problem> {
    pace.check()?;
    let info = match path.symlink_metadata() {
        Ok(info) => info,
        // Gone is gone.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(true),
        Err(error) => {
            problems.note(path, &error.into());
            return Ok(false);
        }
    };
    if !info.is_dir() {
        return match remove_file(path, &info) {
            Ok(()) => pace.more(1, 0).map(|()| true),
            Err(error) => {
                problems.note(path, &error.into());
                Ok(false)
            }
        };
    }
    if is_other_disk(path, &info) {
        problems.note(path, &Problem::failed("It is a drive of its own"));
        return Ok(false);
    }
    let entries = match path.read_dir() {
        Ok(entries) => entries,
        Err(error) => {
            problems.note(path, &error.into());
            return Ok(false);
        }
    };
    let mut is_empty = true;
    for entry in entries.flatten() {
        is_empty &= remove(&entry.path(), pace, problems)?;
    }
    if !is_empty {
        return Ok(false);
    }
    match writable(path, &info, || fs::remove_dir(path)) {
        Ok(()) => Ok(true),
        Err(error) => {
            problems.note(path, &error.into());
            Ok(false)
        }
    }
}

fn remove_file(path: &Path, info: &Metadata) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        // The link, and not what is behind it.
        if info.file_type().is_symlink_dir() {
            return fs::remove_dir(path);
        }
    }
    writable(path, info, || fs::remove_file(path))
}

/// Windows does not delete what is marked read-only. Whoever deletes it meant to.
#[cfg_attr(unix, allow(unused_variables))]
fn writable(
    path: &Path,
    info: &Metadata,
    work: impl Fn() -> std::io::Result<()>,
) -> std::io::Result<()> {
    let tried = work();
    #[cfg(windows)]
    if tried.is_err() && info.permissions().readonly() {
        let mut permissions = info.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
        fs::set_permissions(path, permissions)?;
        return work();
    }
    tried
}

/// Another disk is mounted here: deleting it would empty that.
#[cfg(unix)]
fn is_other_disk(path: &Path, info: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    let above = path.parent().and_then(|folder| folder.metadata().ok());
    above.is_some_and(|above| above.dev() != info.dev())
}

/// On Windows such a folder is a kind of link, and only that goes.
#[cfg(windows)]
fn is_other_disk(_path: &Path, _info: &Metadata) -> bool {
    false
}
