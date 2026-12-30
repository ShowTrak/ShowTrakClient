//! What this user may do with a file, found out without trying it.
//!
//! A listing greys out what cannot be looked into, and whoever asks for a job is told
//! beforehand whether it needs an administrator. It is no more than a forecast: what
//! really decides is the system, when it is done.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

pub use system::*;

/// From this many on, it is worth asking on several threads.
const MANY: usize = 200;
const THREADS: usize = 4;

/// Which of these things in a folder cannot be looked into.
pub fn denied(folder: &Path, entries: &[(&str, bool)]) -> Vec<bool> {
    if is_far_away(folder) {
        // Each question goes over the network, and what opens a folder says it as well.
        return vec![false; entries.len()];
    }
    let ask = |entries: &[(&str, bool)]| -> Vec<bool> {
        let checker = Checker::new();
        let is_denied = |(name, is_folder): &(&str, bool)| {
            let path = folder.join(name);
            // Of a link that leads nowhere there is nothing to say.
            !checker.can_read(&path, *is_folder) && path.exists()
        };
        entries.iter().map(is_denied).collect()
    };
    if entries.len() < MANY {
        return ask(entries);
    }
    std::thread::scope(|scope| {
        let parts = entries.chunks(entries.len().div_ceil(THREADS));
        let asked: Vec<_> = parts.map(|part| scope.spawn(move || ask(part))).collect();
        asked
            .into_iter()
            .flat_map(|part| part.join().unwrap_or_default())
            .collect()
    })
}

pub fn can_write(folder: &Path) -> bool {
    Checker::new().can_add(folder)
}

/// Whether this user can do that with all of it: `read`, `move` or `delete`.
pub fn reaches(
    paths: &[std::path::PathBuf],
    folder: Option<&Path>,
    what: &str,
    cancel: &AtomicBool,
) -> bool {
    let checker = Checker::new();
    let all = |path: &Path, removes| everything(&checker, path, removes, cancel);
    folder.is_none_or(|folder| checker.can_add(folder))
        && paths.iter().all(|path| match what {
            "delete" => checker.can_remove(path) && all(path, true),
            // Onto another disk it is read, and then removed.
            "move" => {
                let stays = folder.is_some_and(|folder| super::transfer::same_disk(path, folder));
                checker.can_remove(path) && (stays || (all(path, false) && all(path, true)))
            }
            _ => all(path, false),
        })
}

/// What is not known to be out of reach is taken to be within it.
fn everything(checker: &Checker, path: &Path, removes: bool, cancel: &AtomicBool) -> bool {
    let Ok(info) = path.symlink_metadata() else {
        return true;
    };
    if !info.is_dir() {
        return removes || info.is_symlink() || checker.can_read(path, false);
    }
    if !checker.can_read(path, true) {
        return false;
    }
    let Ok(entries) = path.read_dir() else {
        return false;
    };
    let mut entries = entries.flatten().peekable();
    if removes && entries.peek().is_some() && !checker.can_add(path) {
        return false;
    }
    entries.all(|entry| {
        cancel.load(Ordering::Relaxed) || everything(checker, &entry.path(), removes, cancel)
    })
}

#[cfg(unix)]
mod system {
    use rustix::fs::{Access, access};
    use std::os::unix::fs::MetadataExt;
    use std::path::Path;

    pub struct Checker;

    impl Checker {
        pub fn new() -> Self {
            Checker
        }

        pub fn can_read(&self, path: &Path, is_folder: bool) -> bool {
            let wanted = if is_folder {
                Access::READ_OK | Access::EXEC_OK
            } else {
                Access::READ_OK
            };
            access(path, wanted).is_ok()
        }

        pub fn can_add(&self, folder: &Path) -> bool {
            access(folder, Access::WRITE_OK | Access::EXEC_OK).is_ok()
        }

        pub fn can_remove(&self, path: &Path) -> bool {
            let Some(folder) = path.parent() else {
                return false;
            };
            if !self.can_add(folder) {
                return false;
            }
            // In a folder like /tmp, only the owner of a thing may remove it.
            let user = rustix::process::geteuid().as_raw();
            let (Ok(above), Ok(info)) = (folder.metadata(), path.symlink_metadata()) else {
                return true;
            };
            above.mode() & 0o1000 == 0 || user == 0 || info.uid() == user || above.uid() == user
        }
    }

    pub fn is_far_away(_path: &Path) -> bool {
        false
    }
}

#[cfg(windows)]
mod system {
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Component, Path, Prefix};
    use windows::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED, GetLastError, HANDLE};
    use windows::Win32::Security::{
        AccessCheck, DACL_SECURITY_INFORMATION, DuplicateToken, GENERIC_MAPPING,
        GROUP_SECURITY_INFORMATION, GetFileSecurityW, LABEL_SECURITY_INFORMATION,
        OWNER_SECURITY_INFORMATION, PRIVILEGE_SET, PSECURITY_DESCRIPTOR, SecurityIdentification,
        TOKEN_DUPLICATE, TOKEN_QUERY,
    };
    use windows::Win32::Storage::FileSystem::{
        DELETE, FILE_ADD_FILE, FILE_ADD_SUBDIRECTORY, FILE_ALL_ACCESS, FILE_DELETE_CHILD,
        FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_READ_DATA, GetDriveTypeW,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    use windows::core::{BOOL, PCWSTR};

    /// A path for Windows itself, whatever its length. The standard library does this for
    /// what goes through it.
    pub fn wide(path: &Path) -> Vec<u16> {
        const LONG: usize = 240;
        let units: Vec<u16> = path.as_os_str().encode_wide().collect();
        let text = String::from_utf16_lossy(&units);
        let before = match () {
            () if units.len() < LONG || text.starts_with(r"\\?\") => "",
            () if text.starts_with(r"\\") => r"\\?\UNC",
            () => r"\\?\",
        };
        // `\\server` as `\\?\UNC\server`.
        let units = if before.ends_with('C') {
            &units[1..]
        } else {
            &units[..]
        };
        let separator = |unit: u16| {
            if unit == u16::from(b'/') {
                u16::from(b'\\')
            } else {
                unit
            }
        };
        before
            .encode_utf16()
            .chain(units.iter().map(|unit| separator(*unit)))
            .chain([0])
            .collect()
    }

    /// On another machine.
    pub fn is_far_away(path: &Path) -> bool {
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return false;
        };
        match prefix.kind() {
            Prefix::UNC(..) | Prefix::VerbatimUNC(..) => true,
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
                let root = [u16::from(letter), u16::from(b':'), u16::from(b'\\'), 0];
                // DRIVE_REMOTE
                unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) == 4 }
            }
            _ => false,
        }
    }

    pub struct Checker {
        token: HANDLE,
    }

    impl Drop for Checker {
        fn drop(&mut self) {
            if !self.token.is_invalid() {
                let _ = unsafe { CloseHandle(self.token) };
            }
        }
    }

    impl Checker {
        pub fn new() -> Self {
            let mut token = HANDLE::default();
            unsafe {
                let mut own = HANDLE::default();
                if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE, &mut own)
                    .is_ok()
                {
                    let _ = DuplicateToken(own, SecurityIdentification, &mut token);
                    let _ = CloseHandle(own);
                }
            }
            Checker { token }
        }

        pub fn can_read(&self, path: &Path, _is_folder: bool) -> bool {
            // For a folder, the same bit is the right to list it.
            self.allows(path, FILE_READ_DATA.0)
        }

        pub fn can_add(&self, folder: &Path) -> bool {
            self.allows(folder, FILE_ADD_FILE.0 | FILE_ADD_SUBDIRECTORY.0)
        }

        pub fn can_remove(&self, path: &Path) -> bool {
            self.allows(path, DELETE.0)
                || path
                    .parent()
                    .is_some_and(|folder| self.allows(folder, FILE_DELETE_CHILD.0))
        }

        /// True too when nobody can say.
        fn allows(&self, path: &Path, wanted: u32) -> bool {
            if self.token.is_invalid() {
                return true;
            }
            let path = wide(path);
            let about = OWNER_SECURITY_INFORMATION
                | GROUP_SECURITY_INFORMATION
                | DACL_SECURITY_INFORMATION
                | LABEL_SECURITY_INFORMATION;
            // Aligned, as what it holds has to be.
            let mut held = vec![0_u64; 128];
            for _ in 0..2 {
                let mut needed = 0;
                let descriptor = PSECURITY_DESCRIPTOR(held.as_mut_ptr().cast());
                let bytes = (held.len() * 8) as u32;
                let read = unsafe {
                    GetFileSecurityW(
                        PCWSTR(path.as_ptr()),
                        about.0,
                        Some(descriptor),
                        bytes,
                        &mut needed,
                    )
                };
                if read.as_bool() {
                    return self.is_granted(descriptor, wanted);
                }
                if unsafe { GetLastError() } == ERROR_ACCESS_DENIED {
                    return false;
                }
                if needed <= bytes {
                    return true;
                }
                held = vec![0; needed.div_ceil(8) as usize];
            }
            true
        }

        fn is_granted(&self, descriptor: PSECURITY_DESCRIPTOR, wanted: u32) -> bool {
            let mapping = GENERIC_MAPPING {
                GenericRead: FILE_GENERIC_READ.0,
                GenericWrite: FILE_GENERIC_WRITE.0,
                GenericExecute: FILE_GENERIC_EXECUTE.0,
                GenericAll: FILE_ALL_ACCESS.0,
            };
            let mut privileges = PRIVILEGE_SET::default();
            let mut size = size_of::<PRIVILEGE_SET>() as u32;
            let mut granted = 0;
            let mut allowed = BOOL(0);
            let asked = unsafe {
                AccessCheck(
                    descriptor,
                    self.token,
                    wanted,
                    &mapping,
                    Some(&mut privileges),
                    &mut size,
                    &mut granted,
                    &mut allowed,
                )
            };
            asked.is_err() || allowed.as_bool()
        }
    }
}
