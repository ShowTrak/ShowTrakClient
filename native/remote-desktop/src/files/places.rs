//! The drives of this machine, and how much room there is.

use std::path::Path;
use std::sync::mpsc;
use std::time::Duration;

use serde_json::{Value, json};

/// A share whose server is gone answers after half a minute. It is shown without its size.
const PATIENCE: Duration = Duration::from_millis(1500);

/// What somebody called it, and how much there is and is free.
type Found = (Option<String>, Option<(u64, u64)>);

struct Drive {
    kind: &'static str,
    name: String,
    path: String,
}

/// All there is and what is free on the disk a path is on, in bytes.
pub fn space(path: &Path) -> Option<(u64, u64)> {
    let (total, free) = system::space(path)?;
    // A CD, say, or a drive with nothing in it.
    (total > 0).then_some((total, free))
}

pub fn drives() -> Vec<Value> {
    let drives = system::drives();
    let (tell, hear) = mpsc::channel();
    for (index, drive) in drives.iter().enumerate() {
        let (tell, path) = (tell.clone(), drive.path.clone());
        std::thread::spawn(move || {
            let name = system::label(&path);
            let _ = tell.send((index, name, space(Path::new(&path))));
        });
    }
    let mut found: Vec<Option<Found>> = vec![None; drives.len()];
    let until = std::time::Instant::now() + PATIENCE;
    for _ in &drives {
        let left = until.saturating_duration_since(std::time::Instant::now());
        let Ok((index, name, space)) = hear.recv_timeout(left) else {
            break;
        };
        found[index] = Some((name, space));
    }
    drives
        .into_iter()
        .zip(found)
        .map(|(drive, found)| {
            let (name, space) = found.unwrap_or_default();
            json!({
                "Kind": drive.kind,
                "Name": name.unwrap_or(drive.name),
                "Path": drive.path,
                "Total": space.map(|(total, _)| total),
                "Free": space.map(|(_, free)| free),
            })
        })
        .collect()
}

#[cfg(unix)]
mod system {
    use super::Drive;
    use std::path::Path;

    pub fn space(path: &Path) -> Option<(u64, u64)> {
        let disk = rustix::fs::statvfs(path).ok()?;
        Some((disk.f_blocks * disk.f_frsize, disk.f_bavail * disk.f_frsize))
    }

    pub fn label(_path: &str) -> Option<String> {
        None
    }

    /// Whether another disk begins here. An ordinary folder can be among them: Time Machine
    /// keeps one there for its own use.
    #[cfg(any(target_os = "macos", test))]
    pub fn is_mounted(path: &Path) -> bool {
        use std::os::unix::fs::MetadataExt;
        let disk = |of: &Path| of.metadata().ok().map(|found| found.dev());
        match (disk(path), path.parent().and_then(disk)) {
            (Some(own), Some(around)) => own != around,
            // Not to be told, so not to be hidden either.
            _ => true,
        }
    }

    #[cfg(target_os = "macos")]
    pub fn drives() -> Vec<Drive> {
        let root = Path::new("/");
        let mut drives = Vec::new();
        let volumes = Path::new("/Volumes")
            .read_dir()
            .into_iter()
            .flatten()
            .flatten();
        for volume in volumes {
            let path = volume.path();
            let name = volume.file_name().to_string_lossy().into_owned();
            // The disk it started from is a link to /.
            if path.canonicalize().is_ok_and(|real| real == root) {
                drives.insert(
                    0,
                    Drive {
                        kind: "fixed",
                        name,
                        path: "/".into(),
                    },
                );
            } else if !name.starts_with('.') && is_mounted(&path) {
                drives.push(Drive {
                    kind: kind(&path),
                    name,
                    path: path.to_string_lossy().into_owned(),
                });
            }
        }
        if drives.first().is_none_or(|first| first.path != "/") {
            drives.insert(
                0,
                Drive {
                    kind: "fixed",
                    name: "Macintosh HD".into(),
                    path: "/".into(),
                },
            );
        }
        drives
    }

    #[cfg(target_os = "macos")]
    fn kind(path: &Path) -> &'static str {
        // MNT_LOCAL
        let is_local = rustix::fs::statfs(path).is_ok_and(|info| info.f_flags & 0x1000 != 0);
        if is_local { "removable" } else { "network" }
    }

    #[cfg(target_os = "linux")]
    pub fn drives() -> Vec<Drive> {
        parse_mounts(&std::fs::read_to_string("/proc/self/mountinfo").unwrap_or_default())
    }

    /// What somebody would call a drive, and not one of the many mounts of the system.
    #[cfg(target_os = "linux")]
    pub fn parse_mounts(mounts: &str) -> Vec<Drive> {
        const DISKS: [&str; 14] = [
            "ext2", "ext3", "ext4", "btrfs", "xfs", "f2fs", "zfs", "overlay", "vfat", "exfat",
            "ntfs", "ntfs3", "fuseblk", "hfsplus",
        ];
        const DISCS: [&str; 2] = ["iso9660", "udf"];
        const SHARES: [&str; 6] = ["nfs", "nfs4", "cifs", "smb3", "fuse.sshfs", "fuse.rclone"];
        const OF_THE_SYSTEM: [&str; 6] = ["/boot", "/var", "/usr", "/etc", "/snap", "/run"];
        let mut drives: Vec<Drive> = Vec::new();
        for line in mounts.lines() {
            // `36 35 98:0 /root /mnt rw,noatime master:1 - ext3 /dev/sda1 rw`
            let Some((mount, disk)) = line.split_once(" - ") else {
                continue;
            };
            let Some(path) = mount.split(' ').nth(4).map(unescape) else {
                continue;
            };
            let system = disk.split(' ').next().unwrap_or_default();
            let is_media = path.starts_with("/run/media/") || path.starts_with("/media/");
            let kind = match system {
                _ if DISCS.contains(&system) => "optical",
                _ if SHARES.contains(&system) => "network",
                _ if !DISKS.contains(&system) => continue,
                _ if is_media => "removable",
                _ => "fixed",
            };
            let is_system = OF_THE_SYSTEM.iter().any(|top| {
                path.strip_prefix(top)
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
            });
            if (is_system && !is_media) || drives.iter().any(|drive| drive.path == path) {
                continue;
            }
            let name = match path.rsplit('/').next() {
                Some(name) if !name.is_empty() => name.to_owned(),
                _ => "File System".to_owned(),
            };
            drives.push(Drive { kind, name, path });
        }
        // The one with everything in it first.
        drives.sort_by_key(|drive| drive.path != "/");
        drives
    }

    /// Spaces and the like are written as `\040`.
    #[cfg(target_os = "linux")]
    fn unescape(path: &str) -> String {
        let mut bytes = Vec::new();
        let mut rest = path.as_bytes();
        while let [first, after @ ..] = rest {
            let code = after
                .get(..3)
                .and_then(|code| std::str::from_utf8(code).ok());
            match code.and_then(|code| u8::from_str_radix(code, 8).ok()) {
                Some(byte) if *first == b'\\' => {
                    bytes.push(byte);
                    rest = &after[3..];
                }
                _ => {
                    bytes.push(*first);
                    rest = after;
                }
            }
        }
        String::from_utf8_lossy(&bytes).into_owned()
    }
}

#[cfg(windows)]
mod system {
    use super::Drive;
    use crate::files::access::wide;
    use std::path::Path;
    use windows::Win32::Storage::FileSystem::{
        GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW,
    };
    use windows::core::PCWSTR;

    pub fn space(path: &Path) -> Option<(u64, u64)> {
        let path = wide(path);
        let (mut free, mut total) = (0, 0);
        let known = unsafe {
            GetDiskFreeSpaceExW(
                PCWSTR(path.as_ptr()),
                Some(&mut free),
                Some(&mut total),
                None,
            )
        };
        known.ok().map(|()| (total, free))
    }

    /// What somebody called it. Without one, what Explorer calls it.
    pub fn label(path: &str) -> Option<String> {
        let mut name = [0; 261];
        let root = wide(Path::new(path));
        unsafe {
            GetVolumeInformationW(
                PCWSTR(root.as_ptr()),
                Some(&mut name),
                None,
                None,
                None,
                None,
            )
        }
        .ok()?;
        let end = name
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(name.len());
        let name = String::from_utf16_lossy(&name[..end]);
        let letter = path.trim_end_matches('\\');
        (!name.is_empty()).then(|| format!("{name} ({letter})"))
    }

    pub fn drives() -> Vec<Drive> {
        let there = unsafe { GetLogicalDrives() };
        (0..26_u8)
            .filter(|letter| there & (1 << letter) != 0)
            .filter_map(|letter| {
                let letter = char::from(b'A' + letter);
                let path = format!("{letter}:\\");
                let root = wide(Path::new(&path));
                let (kind, name) = match unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) } {
                    2 => ("removable", "USB Drive"),
                    3 | 6 => ("fixed", "Local Disk"),
                    4 => ("network", "Network Drive"),
                    5 => ("optical", "DVD Drive"),
                    _ => return None,
                };
                Some(Drive {
                    kind,
                    name: format!("{name} ({letter}:)"),
                    path,
                })
            })
            .collect()
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::system::{is_mounted, parse_mounts};
    use std::path::Path;

    #[test]
    fn a_folder_is_no_drive() {
        assert!(is_mounted(Path::new("/proc")));
        assert!(!is_mounted(Path::new("/usr/bin")));
        assert!(is_mounted(Path::new("/not there at all")));
    }

    #[test]
    fn only_what_somebody_would_call_a_drive() {
        let mounts = "\
22 1 0:20 / /proc rw - proc proc rw
30 1 0:5 / /run/user/1000 rw - tmpfs tmpfs rw
31 1 8:1 / /boot/efi rw - vfat /dev/sda1 rw
33 1 7:0 / /snap/core/1 ro - squashfs /dev/loop0 ro
40 1 8:17 / /media/tk/My\\040Stick rw,nosuid shared:5 - exfat /dev/sdb1 rw
41 1 0:50 / /mnt/show rw - nfs4 nas:/show rw
42 1 8:33 / /variety rw - ext4 /dev/sdc1 rw
23 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw
43 1 8:2 /x / rw - ext4 /dev/sda2 rw";
        let found: Vec<_> = parse_mounts(mounts)
            .into_iter()
            .map(|drive| (drive.kind, drive.name, drive.path))
            .collect();
        let drive = |kind, name: &str, path: &str| (kind, name.to_owned(), path.to_owned());
        assert_eq!(
            found,
            [
                drive("fixed", "File System", "/"),
                drive("removable", "My Stick", "/media/tk/My Stick"),
                drive("network", "show", "/mnt/show"),
                drive("fixed", "variety", "/variety"),
            ]
        );
    }

    #[test]
    fn this_machine_has_a_drive_with_room() {
        let drives = super::drives();
        assert_eq!(drives[0]["Path"], "/");
        assert!(drives[0]["Total"].as_u64() > Some(0));
    }
}
