//! `showtrak-desktop`: the parts of ShowTrak Client that Electron cannot be, or is too
//! slow for: Remote Desktop, and looking through files.
//!
//! See README.md for the commands and ShowTrak-Protocol's docs/remote-desktop.md
//! for the contract. It is only ever started when somebody uses it, and ends with that.

// A console program started without one gets a console window from Windows, and
// nothing may ever show on the screen. Pipes work the same either way.
#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(target_os = "linux")]
mod damage;
mod files;
mod input;
mod keys;
mod lines;
#[cfg(target_os = "macos")]
mod mac;
mod stills;
mod stream;
#[cfg(target_os = "linux")]
mod watch;
#[cfg(windows)]
mod win;

#[cfg(target_os = "linux")]
const USAGE: &str = "usage: showtrak-desktop input | watch | stills | files | version";
#[cfg(target_os = "macos")]
const USAGE: &str = "usage: showtrak-desktop session | release | input | stills | files | version";
#[cfg(windows)]
const USAGE: &str =
    "usage: showtrak-desktop session [--service] | release | stills | probe | files | version
       showtrak-desktop service status | uninstall
       showtrak-desktop service install --certificate-file <pem> --user <sid>";

/// Exit code for `service install` and `uninstall` without the rights for it. Their
/// caller gets nothing but that code when Windows asked for approval in between.
#[cfg(windows)]
const NO_RIGHTS: i32 = 5;

#[cfg(windows)]
fn administer(work: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    if !win::service::install::is_administrator() {
        eprintln!("this needs an administrator");
        std::process::exit(NO_RIGHTS);
    }
    work()?;
    lines::say(&win::service::status());
    Ok(())
}

fn main() {
    #[cfg(windows)]
    win::system::prepare();
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let words: Vec<&str> = arguments.iter().map(String::as_str).collect();
    let outcome = match words[..] {
        ["version" | "--version"] => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        ["files"] => files::main(),
        #[cfg(target_os = "linux")]
        ["input"] => input::run::run(input::x11::X11::open),
        #[cfg(target_os = "linux")]
        ["watch"] => watch::main(),
        ["stills"] => stills::main(),
        #[cfg(target_os = "macos")]
        ["input"] => input::run::run(input::mac::Mac::open),
        #[cfg(target_os = "macos")]
        ["session"] => mac::session::main(),
        #[cfg(target_os = "macos")]
        ["release"] => input::mac::release(),
        #[cfg(windows)]
        ["session"] => win::session::main(false),
        #[cfg(windows)]
        ["session", "--service"] => win::service::client::main(),
        #[cfg(windows)]
        ["service", "worker"] => win::session::main(true),
        #[cfg(windows)]
        ["service", "run"] => win::service::host::main(),
        #[cfg(windows)]
        ["service", "status"] => {
            lines::say(&win::service::status());
            Ok(())
        }
        #[cfg(windows)]
        [
            "service",
            "install",
            "--certificate-file",
            file,
            "--user",
            user,
        ] => administer(|| win::service::install::install(file, user)),
        #[cfg(windows)]
        ["service", "uninstall"] if !win::service::install::is_administrator() => {
            // The service can do it itself, when the user it was installed for asks.
            if let Err(error) = win::service::client::remove() {
                eprintln!("{error}, and without it this needs an administrator");
                std::process::exit(NO_RIGHTS);
            }
            lines::say(&win::service::status());
            Ok(())
        }
        #[cfg(windows)]
        ["service", "uninstall"] => administer(win::service::install::uninstall),
        #[cfg(windows)]
        ["release", ref codes @ ..] => {
            let codes = codes.iter().filter_map(|code| code.parse().ok());
            input::windows::release(codes.collect());
            Ok(())
        }
        #[cfg(windows)]
        ["probe"] => win::probe::main(),
        _ => {
            eprintln!("{USAGE}");
            std::process::exit(2);
        }
    };
    if let Err(error) = outcome {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
