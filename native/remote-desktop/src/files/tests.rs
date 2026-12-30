//! On a real disk, in a temporary folder.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};

#[cfg(unix)]
use super::access;
use super::problem::Problem;
use super::transfer::Wish;
use super::{jobs, list, transfer};

struct Dir(PathBuf);

impl Dir {
    fn new(files: &[(&str, &str)]) -> Self {
        static NUMBER: AtomicU32 = AtomicU32::new(0);
        let number = NUMBER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("st-files-{}-{number}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        let dir = Dir(path.canonicalize().unwrap());
        for (name, text) in files {
            fs::create_dir_all(dir.at(name).parent().unwrap()).unwrap();
            fs::write(dir.at(name), text).unwrap();
        }
        dir
    }

    fn at(&self, name: &str) -> PathBuf {
        name.split('/')
            .fold(self.0.clone(), |path, part| path.join(part))
    }

    /// Every file below, with what is in it.
    fn contents(&self) -> Vec<(String, String)> {
        fn walk(top: &Path, folder: &Path, found: &mut Vec<(String, String)>) {
            for entry in folder.read_dir().unwrap().flatten() {
                let path = entry.path();
                if entry.file_type().unwrap().is_dir() {
                    walk(top, &path, found);
                } else {
                    let name = path
                        .strip_prefix(top)
                        .unwrap()
                        .to_string_lossy()
                        .replace('\\', "/");
                    found.push((name, fs::read_to_string(&path).unwrap_or_default()));
                }
            }
        }
        let mut found = Vec::new();
        walk(&self.0, &self.0, &mut found);
        found.sort();
        found
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn files(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(name, text)| (name.to_string(), text.to_string()))
        .collect()
}

const COPY: Wish = Wish {
    moves: false,
    replaces: false,
    always_copies: false,
};
const MOVE: Wish = Wish {
    moves: true,
    ..COPY
};

fn run(paths: &[PathBuf], folder: &Path, wish: &Wish) -> Value {
    transfer::run(paths, folder, wish, &AtomicBool::new(false), &|_| {}).unwrap()
}

fn entry<'a>(listing: &'a Value, name: &str) -> &'a Value {
    let entries = listing["entries"].as_array().unwrap();
    entries.iter().find(|entry| entry[0] == name).unwrap()
}

#[test]
fn a_listing_says_what_is_there() {
    let dir = Dir::new(&[
        ("show.wav", "12345"),
        ("Media/a", ""),
        (".ShowTrak 1.incomplete/x", ""),
    ]);
    let time = SystemTime::UNIX_EPOCH + Duration::from_millis(1_700_000_000_123);
    fs::File::options()
        .write(true)
        .open(dir.at("show.wav"))
        .unwrap()
        .set_modified(time)
        .unwrap();
    let listing = list::list(&dir.0, None).unwrap();
    assert_eq!(
        *entry(&listing, "show.wav"),
        json!(["show.wav", "f", 5, 1_700_000_000_123_u64, ""])
    );
    assert_eq!(entry(&listing, "Media")[1], "d");
    assert_eq!(listing["entries"].as_array().unwrap().len(), 2, "{listing}");
    assert_eq!(listing["writable"], true);
    assert!(listing["free"].as_u64() > Some(0));

    // Windows writes a change to a folder down in the one above it a moment later, so what
    // was just made may still be on its way.
    let mut stamp = listing["stamp"].as_str().unwrap().to_string();
    let mut again = list::list(&dir.0, Some(&stamp)).unwrap();
    for _ in 0..100 {
        if again["same"] == true {
            break;
        }
        stamp = again["stamp"].as_str().unwrap().to_string();
        std::thread::sleep(Duration::from_millis(20));
        again = list::list(&dir.0, Some(&stamp)).unwrap();
    }
    assert_eq!(again, json!({ "same": true, "stamp": stamp }));
    fs::write(dir.at("show.wav"), "123456").unwrap();
    assert_eq!(
        list::list(&dir.0, Some(&stamp)).unwrap()["entries"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn a_folder_that_is_not_there() {
    let dir = Dir::new(&[("file", "")]);
    assert_eq!(
        list::list(&dir.at("gone"), None).unwrap_err().code,
        "missing"
    );
    assert_eq!(
        list::list(&dir.at("file"), None).unwrap_err().message,
        "That is not a folder"
    );
    let names = ["file".to_owned(), "other".to_owned()];
    assert_eq!(
        list::exists(&dir.0, &names).unwrap(),
        json!({ "names": ["file"] })
    );
}

#[cfg(unix)]
#[test]
fn what_cannot_be_looked_into_is_marked() {
    use std::os::unix::fs::PermissionsExt;
    if rustix::process::geteuid().is_root() {
        return;
    }
    let dir = Dir::new(&[
        ("Mine/a", ""),
        ("Theirs/a", ""),
        ("secret", ""),
        (".hidden", ""),
    ]);
    let lock = |name: &str, mode| {
        fs::set_permissions(dir.at(name), fs::Permissions::from_mode(mode)).unwrap();
    };
    lock("Theirs", 0);
    lock("secret", 0);
    std::os::unix::fs::symlink("nowhere", dir.at("broken")).unwrap();
    std::os::unix::fs::symlink("Mine", dir.at("link")).unwrap();
    let listing = list::list(&dir.0, None).unwrap();
    let marks = |name| {
        (
            entry(&listing, name)[1].clone(),
            entry(&listing, name)[4].clone(),
        )
    };
    assert_eq!(marks("Mine"), (json!("d"), json!("")));
    assert_eq!(marks("Theirs"), (json!("d"), json!("x")));
    assert_eq!(marks("secret"), (json!("f"), json!("x")));
    assert_eq!(marks(".hidden"), (json!("f"), json!("h")));
    assert_eq!(marks("link"), (json!("d"), json!("l")));
    assert_eq!(marks("broken"), (json!("f"), json!("l")));
    assert_eq!(
        list::list(&dir.at("Theirs"), None).unwrap_err().code,
        "denied"
    );

    let reaches = |paths: &[&str], folder: Option<&str>, what| {
        let paths: Vec<_> = paths.iter().map(|name| dir.at(name)).collect();
        let folder = folder.map(|name| dir.at(name));
        access::reaches(&paths, folder.as_deref(), what, &AtomicBool::new(false))
    };
    assert!(reaches(&["Mine"], None, "read"));
    assert!(!reaches(&["Mine", "Theirs"], None, "read"));
    assert!(reaches(&["Mine"], None, "delete"));
    assert!(!reaches(&["Mine"], Some("Theirs"), "copy"));
    // Another name for it is within reach, whatever is in it.
    assert!(reaches(&["secret"], Some("Mine"), "move"));
    lock("Mine", 0o500);
    assert!(!reaches(&["Mine"], None, "delete"));
    assert!(!reaches(&["Mine/a"], None, "delete"));
    lock("Mine", 0o700);
    lock("Theirs", 0o700);
}

#[test]
fn new_folders_and_other_names() {
    let dir = Dir::new(&[("show.wav", "x"), ("other.wav", "y")]);
    assert_eq!(
        jobs::make(&dir.0, "New Folder").unwrap()["path"],
        json!(dir.at("New Folder"))
    );
    assert_eq!(
        jobs::make(&dir.0, "New Folder").unwrap()["path"],
        json!(dir.at("New Folder (2)"))
    );
    assert!(jobs::make(&dir.0, "a/b").is_err());

    assert_eq!(
        jobs::rename(&dir.at("show.wav"), "other.wav").unwrap_err(),
        Problem::exists()
    );
    assert_eq!(
        jobs::rename(&dir.at("gone"), "x").unwrap_err().code,
        "missing"
    );
    jobs::rename(&dir.at("show.wav"), "Show.wav").unwrap();
    let names = dir.contents();
    assert_eq!(names, files(&[("Show.wav", "x"), ("other.wav", "y")]));
}

#[test]
fn copies_keep_both_or_replace_and_merge() {
    let source = Dir::new(&[
        ("show.wav", "new"),
        ("Media/a", "new"),
        ("Media/Deep/b", "b"),
    ]);
    let target = Dir::new(&[("show.wav", "old"), ("Media/a", "old"), ("Media/c", "kept")]);
    let picked = [source.at("show.wav"), source.at("Media")];
    let time = SystemTime::UNIX_EPOCH + Duration::from_secs(1_600_000_000);
    fs::File::options()
        .write(true)
        .open(&picked[0])
        .unwrap()
        .set_modified(time)
        .unwrap();

    let said = run(
        &picked,
        &target.0,
        &Wish {
            replaces: true,
            ..COPY
        },
    );
    assert_eq!(said["Failed"], 0, "{said}");
    assert_eq!(
        said["Total"],
        json!({ "Files": 3, "Folders": 2, "Bytes": 7 })
    );
    assert_eq!(
        (said["DoneFiles"].clone(), said["DoneBytes"].clone()),
        (json!(3), json!(7))
    );
    let merged = [
        ("Media/Deep/b", "b"),
        ("Media/a", "new"),
        ("Media/c", "kept"),
        ("show.wav", "new"),
    ];
    assert_eq!(target.contents(), files(&merged));
    assert_eq!(
        target
            .at("show.wav")
            .metadata()
            .unwrap()
            .modified()
            .unwrap(),
        time
    );

    let said = run(&picked[..1], &target.0, &COPY);
    assert_eq!(said["placed"], json!([target.at("show (2).wav")]));
    // Beside itself it is always a second one.
    let said = run(
        &picked[..1],
        &source.0,
        &Wish {
            replaces: true,
            ..COPY
        },
    );
    assert_eq!(said["placed"], json!([source.at("show (2).wav")]));
}

#[test]
fn moving_leaves_nothing_behind() {
    for always_copies in [false, true] {
        let source = Dir::new(&[("Media/a", "a"), ("Media/Deep/b", "b"), ("Other/a", "2")]);
        let target = Dir::new(&[]);
        let wish = Wish {
            replaces: true,
            always_copies,
            ..MOVE
        };
        run(&[source.at("Media")], &target.0, &wish);
        assert_eq!(source.contents(), files(&[("Other/a", "2")]));
        assert!(!source.at("Media").exists());
        assert_eq!(
            target.contents(),
            files(&[("Media/Deep/b", "b"), ("Media/a", "a")])
        );
        // Into one that is there: merged, and gone as well.
        fs::rename(source.at("Other"), source.at("Media")).unwrap();
        run(&[source.at("Media")], &target.0, &wish);
        assert!(!source.at("Media").exists());
        assert_eq!(
            target.contents(),
            files(&[("Media/Deep/b", "b"), ("Media/a", "2")])
        );
        // Where it is already, there is nothing to do.
        run(&[target.at("Media")], &target.0, &wish);
        assert_eq!(target.contents().len(), 2);
    }
}

#[test]
fn what_cannot_be_is_said_and_the_rest_goes_on() {
    let dir = Dir::new(&[("Media/a", "a"), ("Into/Media", "a file"), ("b", "b")]);
    let picked = [dir.at("Media"), dir.at("gone"), dir.at("b")];
    let said = run(
        &picked,
        &dir.at("Into"),
        &Wish {
            replaces: true,
            ..COPY
        },
    );
    assert_eq!(said["Failed"], 2);
    let problems = [
        json!({ "Path": "Media", "Error": "There is a file of that name" }),
        json!({ "Path": "gone", "Error": "It is no longer there" }),
    ];
    assert_eq!(said["Problems"], json!(problems));
    assert!(dir.at("Into/b").exists());

    let said = run(&[dir.at("Media")], &dir.at("Media"), &COPY);
    assert_eq!(
        said["Problems"][0]["Error"],
        "A folder cannot go into itself"
    );
}

#[test]
fn deleting_takes_the_links_and_not_what_is_behind_them() {
    let dir = Dir::new(&[("Media/a", "a"), ("Media/Deep/b", "b"), ("Kept/c", "c")]);
    #[cfg(unix)]
    std::os::unix::fs::symlink(dir.at("Kept"), dir.at("Media/link")).unwrap();
    let mut locked = dir.at("Media/a").metadata().unwrap().permissions();
    locked.set_readonly(true);
    fs::set_permissions(dir.at("Media/a"), locked).unwrap();
    let gone = [dir.at("Media"), dir.at("never")];
    let said = jobs::delete(&gone, &AtomicBool::new(false), &|_| {}).unwrap();
    assert_eq!(said["Failed"], 0, "{said}");
    assert_eq!(dir.contents(), files(&[("Kept/c", "c")]));
    assert!(!dir.at("Media").exists());
}

#[test]
fn a_job_that_is_cancelled_ends() {
    let dir = Dir::new(&[("a", "a"), ("Into/b", "b")]);
    let cancel = AtomicBool::new(true);
    let ended = transfer::run(&[dir.at("a")], &dir.at("Into"), &COPY, &cancel, &|_| {});
    assert_eq!(ended.unwrap_err(), Problem::cancelled());
    assert_eq!(
        jobs::delete(&[dir.at("a")], &cancel, &|_| {}).unwrap_err(),
        Problem::cancelled()
    );
    assert_eq!(dir.contents(), files(&[("Into/b", "b"), ("a", "a")]));
}
