//! Copying and moving on this machine.

#[cfg(unix)]
use std::fs::File;
use std::fs::{self, Metadata};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use serde_json::{Value, json};

use super::count::Pace;
use super::jobs::adopt;
use super::names::{is_there, unused};
use super::problem::{Problem, Problems};

pub struct Wish {
    pub moves: bool,
    /// Files of the same name are replaced and folders merged. Otherwise both are kept.
    pub replaces: bool,
    /// Never only another name for the same file: on Windows that would keep the rights
    /// it had where it was.
    pub always_copies: bool,
}

/// Whether both are on one disk, where moving is only another name.
pub fn same_disk(path: &Path, folder: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let (Ok(one), Ok(other)) = (path.symlink_metadata(), folder.metadata()) else {
            return false;
        };
        one.dev() == other.dev()
    }
    #[cfg(windows)]
    {
        path.components().next() == folder.components().next()
    }
}

pub fn outcome(pace: &Pace, problems: &Problems) -> Value {
    let mut said = pace.json();
    said["Failed"] = json!(problems.failed);
    said["Problems"] = problems.json();
    said
}

pub fn run(
    paths: &[PathBuf],
    folder: &Path,
    wish: &Wish,
    cancel: &AtomicBool,
    say: &(dyn Fn(Value) + Sync),
) -> Result<Value, Problem> {
    if !folder.metadata()?.is_dir() {
        return Err(Problem::failed("That is not a folder"));
    }
    let renames = |path: &Path| wish.moves && !wish.always_copies && same_disk(path, folder);
    let mut pace = Pace::new(cancel, say);
    for path in paths.iter().filter(|path| !renames(path)) {
        pace.total.add(path, cancel);
    }
    check_room(folder, pace.total.bytes)?;
    let mut run = Run {
        wish,
        pace,
        problems: Problems::default(),
    };
    let into = folder.canonicalize()?;
    let mut placed = Vec::new();
    for path in paths {
        match run.place(path, folder, &into)? {
            Ok(at) => placed.push(at),
            Err(problem) => run.problems.note(path, &problem),
        }
    }
    let mut said = outcome(&run.pace, &run.problems);
    said["placed"] = json!(placed);
    Ok(said)
}

/// The same margin as for what arrives over the network.
fn check_room(folder: &Path, bytes: u64) -> Result<(), Problem> {
    const KEEP: u64 = 500 * 1024 * 1024;
    let Some((total, free)) = super::places::space(folder) else {
        return Ok(());
    };
    if bytes > 0 && bytes + KEEP.min(total / 20) > free {
        return Err(Problem::failed("Not enough disk space"));
    }
    Ok(())
}

struct Run<'a> {
    wish: &'a Wish,
    pace: Pace<'a>,
    problems: Problems,
}

/// The outer error ends all of it: it was cancelled. The inner one is about one thing.
type Step<T> = Result<Result<T, Problem>, Problem>;

impl Run<'_> {
    /// One of the things that were picked.
    fn place(&mut self, path: &Path, folder: &Path, into: &Path) -> Step<PathBuf> {
        let Some(name) = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
        else {
            return Ok(Err(Problem::failed(
                "A whole drive cannot be moved or copied",
            )));
        };
        let info = match path.symlink_metadata() {
            Ok(info) => info,
            Err(error) => return Ok(Err(error.into())),
        };
        let real = path.parent().and_then(|above| above.canonicalize().ok());
        let is_there_already = real.as_deref() == Some(into);
        if is_there_already && self.wish.moves {
            return Ok(Ok(path.to_owned()));
        }
        if info.is_dir() && path.canonicalize().is_ok_and(|real| into.starts_with(real)) {
            return Ok(Err(Problem::failed("A folder cannot go into itself")));
        }
        let to = folder.join(&name);
        // A copy beside itself is always a second one.
        if is_there(&to) && (is_there_already || !self.wish.replaces) {
            return match unused(folder, &name) {
                Ok(to) => Ok(self.carry(path, &info, &to)?.map(|()| to)),
                Err(problem) => Ok(Err(problem)),
            };
        }
        Ok(self.carry(path, &info, &to)?.map(|()| to))
    }

    fn carry(&mut self, from: &Path, info: &Metadata, to: &Path) -> Step<()> {
        self.pace.check()?;
        if let Ok(there) = to.symlink_metadata() {
            if there.is_dir() != info.is_dir() {
                let what = if there.is_dir() { "folder" } else { "file" };
                return Ok(Err(Problem::failed(&format!(
                    "There is a {what} of that name"
                ))));
            }
            if there.is_dir() {
                return self.carry_folder(from, to, true);
            }
        }
        if self.wish.moves && !self.wish.always_copies {
            match put(from, to) {
                Ok(()) => return Ok(Ok(())),
                Err(error) if error.kind() == std::io::ErrorKind::CrossesDevices => {}
                // Windows says so with folders, and no more than that.
                Err(_) if !to.parent().is_some_and(|folder| same_disk(from, folder)) => {}
                Err(error) => return Ok(Err(error.into())),
            }
        }
        if info.is_dir() {
            return self.carry_folder(from, to, false);
        }
        let copied = if info.is_symlink() {
            copy_link(from, to)
        } else {
            self.copy_file(from, info, to)?
        };
        if let Err(problem) = copied {
            return Ok(Err(problem));
        }
        adopt(to);
        self.pace.more(1, 0)?;
        Ok(if self.wish.moves {
            fs::remove_file(from).map_err(Problem::from)
        } else {
            Ok(())
        })
    }

    /// What goes wrong inside is noted there. The folder itself went well then.
    fn carry_folder(&mut self, from: &Path, to: &Path, is_there: bool) -> Step<()> {
        let entries = match from.read_dir() {
            Ok(entries) => entries,
            Err(error) => return Ok(Err(error.into())),
        };
        if !is_there {
            if let Err(error) = fs::create_dir(to) {
                return Ok(Err(error.into()));
            }
            adopt(to);
        }
        let before = self.problems.failed;
        for entry in entries.flatten() {
            let path = entry.path();
            let carried = match path.symlink_metadata() {
                Ok(info) => self.carry(&path, &info, &to.join(entry.file_name()))?,
                Err(error) => Err(error.into()),
            };
            if let Err(problem) = carried {
                self.problems.note(&path, &problem);
            }
        }
        if !is_there {
            copy_look(from, to);
        }
        if self.wish.moves && self.problems.failed == before {
            // Empty by now, unless somebody put something in it.
            return Ok(fs::remove_dir(from).map_err(Problem::from));
        }
        Ok(Ok(()))
    }

    fn copy_file(&mut self, from: &Path, info: &Metadata, to: &Path) -> Step<()> {
        if !info.is_file() {
            return Ok(Err(Problem::failed("It is not a file that can be copied")));
        }
        // One that is replaced stays until the other is all there.
        let part = if is_there(to) {
            let name = to.file_name().unwrap_or_default().to_string_lossy();
            // Left out of what is listed, as long as it goes on (see list.rs).
            to.with_file_name(format!(
                ".ShowTrak {}.{name}.incomplete",
                std::process::id()
            ))
        } else {
            to.to_owned()
        };
        let done = self.pace.done.bytes;
        let copied = system::copy(from, info, &part, &mut |bytes| self.pace.more(0, bytes));
        let copied = match copied {
            Ok(()) if part != to => put(&part, to).map_err(Problem::from),
            other => other,
        };
        if copied.is_err() {
            let _ = fs::remove_file(&part);
        }
        // Whatever became of it, it is dealt with.
        self.pace.done.bytes = done + info.len();
        match copied {
            Err(problem) if problem == Problem::cancelled() => Err(problem),
            other => Ok(other),
        }
    }
}

/// Give it its place, and take that of a file that is there. On Windows a file that is
/// read-only would be in the way: replacing it is what was asked for.
fn put(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    if let Ok(there) = to.symlink_metadata() {
        let mut rights = there.permissions();
        if there.is_file() && rights.readonly() {
            #[allow(clippy::permissions_set_readonly_false)]
            rights.set_readonly(false);
            fs::set_permissions(to, rights)?;
        }
    }
    fs::rename(from, to)
}

fn copy_link(from: &Path, to: &Path) -> Result<(), Problem> {
    let target = fs::read_link(from)?;
    if is_there(to) {
        fs::remove_file(to)?;
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, to)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::{symlink_dir, symlink_file};
        let made = if from.is_dir() {
            symlink_dir(target, to)
        } else {
            symlink_file(target, to)
        };
        // ERROR_PRIVILEGE_NOT_HELD
        made.map_err(|error| match error.raw_os_error() {
            Some(1314) => Problem::failed("Windows lets only an administrator copy a link"),
            _ => error.into(),
        })?;
    }
    Ok(())
}

/// The time and the rights of a folder, as far as they can be had.
fn copy_look(from: &Path, to: &Path) {
    let Ok(info) = from.metadata() else { return };
    let _ = fs::set_permissions(to, info.permissions());
    #[cfg(unix)]
    if let (Ok(folder), Ok(time)) = (File::open(to), info.modified()) {
        let _ = folder.set_modified(time);
    }
}

#[cfg(unix)]
mod system {
    use super::*;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    const PIECE: usize = 1024 * 1024;

    /// Copy the contents, the time and the rights into a new file.
    pub fn copy(
        from: &Path,
        info: &Metadata,
        to: &Path,
        more: &mut dyn FnMut(u64) -> Result<(), Problem>,
    ) -> Result<(), Problem> {
        let source = File::open(from)?;
        // On the same disk a Mac makes a copy without copying anything.
        #[cfg(target_os = "macos")]
        if rustix::fs::fclonefileat(
            &source,
            rustix::fs::CWD,
            to,
            rustix::fs::CloneFlags::empty(),
        )
        .is_ok()
        {
            return more(info.len());
        }
        let target = File::options()
            .write(true)
            .create_new(true)
            .mode(info.permissions().mode() & 0o777)
            .open(to)?;
        contents(&source, &target, more)?;
        #[cfg(target_os = "macos")]
        look(&source, &target);
        if let Ok(time) = info.modified() {
            let _ = target.set_modified(time);
        }
        Ok(())
    }

    /// Tags, resource forks and the rest of what a Mac keeps beside a file.
    #[cfg(target_os = "macos")]
    fn look(source: &File, target: &File) {
        use rustix::fs::{CopyfileFlags, copyfile_state_alloc, copyfile_state_free, fcopyfile};
        let Ok(state) = copyfile_state_alloc() else {
            return;
        };
        // SAFETY: the state is the one just made, and freed once.
        unsafe {
            let _ = fcopyfile(source, target, state, CopyfileFlags::METADATA);
            let _ = copyfile_state_free(state);
        }
    }

    fn contents(
        source: &File,
        target: &File,
        more: &mut dyn FnMut(u64) -> Result<(), Problem>,
    ) -> Result<(), Problem> {
        use std::io::{Read, Write};
        // Within the system, and on some disks without copying anything. Not between all.
        #[cfg(target_os = "linux")]
        loop {
            match rustix::fs::copy_file_range(source, None, target, None, 32 * PIECE) {
                Ok(0) => break,
                Ok(bytes) => more(bytes as u64)?,
                Err(_) => break,
            }
        }
        let (mut source, mut target) = (source, target);
        let mut piece = vec![0; PIECE];
        loop {
            match source.read(&mut piece)? {
                0 => return Ok(()),
                bytes => {
                    target.write_all(&piece[..bytes])?;
                    more(bytes as u64)?;
                }
            }
        }
    }
}

#[cfg(windows)]
mod system {
    use super::*;
    use crate::files::access::wide;
    use std::ffi::c_void;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        COPY_FILE_ALLOW_DECRYPTED_DESTINATION, COPY_FILE_FAIL_IF_EXISTS,
        COPYPROGRESSROUTINE_PROGRESS, CopyFileExW, LPPROGRESS_ROUTINE_CALLBACK_REASON,
        PROGRESS_CANCEL, PROGRESS_CONTINUE,
    };
    use windows::core::{BOOL, PCWSTR};

    struct Told<'a> {
        copied: u64,
        more: &'a mut dyn FnMut(u64) -> Result<(), Problem>,
        ended: Result<(), Problem>,
    }

    unsafe extern "system" fn progress(
        _total: i64,
        copied: i64,
        _stream_size: i64,
        _stream_copied: i64,
        _stream: u32,
        _reason: LPPROGRESS_ROUTINE_CALLBACK_REASON,
        _source: HANDLE,
        _target: HANDLE,
        data: *const c_void,
    ) -> COPYPROGRESSROUTINE_PROGRESS {
        // SAFETY: what `copy` passed, which waits for this.
        let told = unsafe { &mut *data.cast::<Told>().cast_mut() };
        let bytes = (copied as u64).saturating_sub(told.copied);
        told.copied = copied as u64;
        told.ended = (told.more)(bytes);
        if told.ended.is_ok() {
            PROGRESS_CONTINUE
        } else {
            PROGRESS_CANCEL
        }
    }

    /// As Explorer does it: with the time, the attributes and what is kept beside a file.
    pub fn copy(
        from: &Path,
        _info: &Metadata,
        to: &Path,
        more: &mut dyn FnMut(u64) -> Result<(), Problem>,
    ) -> Result<(), Problem> {
        let mut told = Told {
            copied: 0,
            more,
            ended: Ok(()),
        };
        let (from, to) = (wide(from), wide(to));
        let mut stop = BOOL(0);
        let copied = unsafe {
            CopyFileExW(
                PCWSTR(from.as_ptr()),
                PCWSTR(to.as_ptr()),
                Some(progress),
                Some((&raw mut told).cast()),
                Some(&mut stop),
                COPY_FILE_FAIL_IF_EXISTS | COPY_FILE_ALLOW_DECRYPTED_DESTINATION,
            )
        };
        told.ended.clone()?;
        copied.map_err(|error| {
            // An HRESULT with the number the rest goes by in its lower half.
            std::io::Error::from_raw_os_error(error.code().0 & 0xffff).into()
        })
    }
}
