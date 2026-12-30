//! The running applications: every process that has a main window as .NET defines one, the
//! first visible window without an owner.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use serde_json::{Value, json};
use windows::Win32::Foundation::{HANDLE, HWND, LPARAM};
use windows::Win32::Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY, TokenElevation};
use windows::Win32::Storage::Packaging::Appx::GetApplicationUserModelId;
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, FindWindowExW, GW_OWNER, GetForegroundWindow, GetWindow, GetWindowThreadProcessId,
    IsHungAppWindow, IsWindowVisible,
};
use windows::core::{BOOL, PCWSTR, PWSTR, w};

use crate::system::{Owned, failed, text};

/// Windows' own process that the windows of all Store apps belong to.
pub const STORE_HOST: &str = "ApplicationFrameHost";

/// What does not change while a process runs, and is only looked up once.
#[derive(Clone)]
struct Program {
    name: String,
    path: Option<String>,
    app: Option<String>,
    elevated: bool,
}

/// By process, of those that had a window the last time.
static KNOWN: Mutex<Option<HashMap<u32, Program>>> = Mutex::new(None);
static ELEVATED: LazyLock<bool> = LazyLock::new(|| is_elevated(unsafe { GetCurrentProcess() }));

/// What this account may not even ask has rights this account does not have.
fn is_elevated(process: HANDLE) -> bool {
    unsafe {
        let mut token = Owned(HANDLE::default());
        if OpenProcessToken(process, TOKEN_QUERY, &mut token.0).is_err() {
            return true;
        }
        let mut elevation = TOKEN_ELEVATION::default();
        let size = size_of::<TOKEN_ELEVATION>() as u32;
        let into = Some((&raw mut elevation).cast());
        GetTokenInformation(token.0, TokenElevation, into, size, &mut 0).is_err()
            || elevation.TokenIsElevated != 0
    }
}

fn open(process: u32) -> Option<Owned> {
    unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process) }
        .ok()
        .map(Owned)
}

fn app_of(process: &Owned) -> Option<String> {
    let mut id = [0u16; 512];
    let mut length = id.len() as u32;
    let into = Some(PWSTR(id.as_mut_ptr()));
    let found = unsafe { GetApplicationUserModelId(process.0, &mut length, into) };
    found.is_ok().then(|| text(&id))
}

/// The process behind the content of a Store app's window, which changes from app to app.
pub fn content_of(window: HWND) -> Option<u32> {
    let class = w!("Windows.UI.Core.CoreWindow");
    let content = unsafe { FindWindowExW(Some(window), None, class, PCWSTR::null()) };
    content.ok().map(owner_of)
}

fn look_up(process: u32, name: &str) -> Program {
    let mut program = Program {
        name: name.to_owned(),
        path: None,
        app: None,
        elevated: true,
    };
    let Some(process) = open(process) else {
        return program;
    };
    program.elevated = is_elevated(process.0);
    let mut path = vec![0u16; 32768];
    let mut length = path.len() as u32;
    let into = PWSTR(path.as_mut_ptr());
    if unsafe { QueryFullProcessImageNameW(process.0, PROCESS_NAME_WIN32, into, &mut length) }
        .is_ok()
    {
        program.path = Some(String::from_utf16_lossy(&path[..length as usize]));
    }
    program.app = app_of(&process);
    program
}

pub fn owner_of(window: HWND) -> u32 {
    let mut process = 0;
    unsafe { GetWindowThreadProcessId(window, Some(&mut process)) };
    process
}

/// Every visible window without an owner and the process it belongs to, front to back.
pub fn windows() -> Vec<(HWND, u32)> {
    unsafe extern "system" fn each(window: HWND, found: LPARAM) -> BOOL {
        unsafe {
            let found = &mut *(found.0 as *mut Vec<(HWND, u32)>);
            let owned = GetWindow(window, GW_OWNER).is_ok_and(|owner| !owner.is_invalid());
            if !owned && IsWindowVisible(window).as_bool() {
                found.push((window, owner_of(window)));
            }
        }
        true.into()
    }
    let mut found: Vec<(HWND, u32)> = Vec::new();
    let _ = unsafe { EnumWindows(Some(each), LPARAM(&raw mut found as isize)) };
    found
}

/// The name of a process as .NET says it: its file's, without ".exe".
fn without_exe(file: String) -> String {
    match file
        .len()
        .checked_sub(4)
        .and_then(|at| file.split_at_checked(at))
    {
        Some((name, end)) if end.eq_ignore_ascii_case(".exe") => name.to_owned(),
        _ => file,
    }
}

/// The name of every process.
pub fn names() -> Result<HashMap<u32, String>, String> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    let snapshot = Owned(snapshot.map_err(failed("Windows did not list the processes"))?);
    let mut names = HashMap::new();
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut more = unsafe { Process32FirstW(snapshot.0, &mut entry) };
    while more.is_ok() {
        names.insert(entry.th32ProcessID, without_exe(text(&entry.szExeFile)));
        more = unsafe { Process32NextW(snapshot.0, &mut entry) };
    }
    Ok(names)
}

/// As `Get-Process` puts them: by name whatever its letters look like, then by number.
fn order(one: &(u32, &String), other: &(u32, &String)) -> Ordering {
    let by_name = one.1.to_uppercase().cmp(&other.1.to_uppercase());
    by_name.then(one.0.cmp(&other.0))
}

pub fn list() -> Result<String, String> {
    let mut main: HashMap<u32, HWND> = HashMap::new();
    for (window, process) in windows() {
        main.entry(process).or_insert(window);
    }
    let front = unsafe { GetForegroundWindow() };
    let names = names()?;
    let mut shown: Vec<(u32, &String)> = names
        .iter()
        .filter(|(process, name)| main.contains_key(process) && !name.is_empty())
        .map(|(process, name)| (*process, name))
        .collect();
    shown.sort_by(order);

    let mut known = KNOWN.lock().unwrap();
    let before = known.take().unwrap_or_default();
    let mut now = HashMap::new();
    let mut rows = Vec::new();
    for (process, name) in shown {
        let window = main[&process];
        let mut program = match before.get(&process) {
            Some(program) if program.name == *name => program.clone(),
            _ => look_up(process, name),
        };
        if name == STORE_HOST {
            program.app = content_of(window).and_then(open).and_then(|it| app_of(&it));
        }
        let mut row = json!({
            "Name": name,
            // The window manager's own verdict, which it gives at once.
            "Responding": !unsafe { IsHungAppWindow(window) }.as_bool(),
        });
        if program.elevated && !*ELEVATED {
            row["Administrator"] = Value::Bool(true);
        }
        if let Some(path) = &program.path {
            row["Path"] = json!(path);
        }
        if let Some(app) = &program.app {
            row["AppId"] = json!(app);
        }
        rows.push(row);
        now.insert(process, program);
    }
    *known = Some(now);

    let front = (!front.is_invalid()).then(|| names.get(&owner_of(front)));
    let front = front.flatten().filter(|name| !name.is_empty());
    Ok(json!({ "Processes": rows, "Foreground": front, "Shim": true }).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_process_is_called_after_its_file() {
        for (file, name) in [
            ("QLab.exe", "QLab"),
            ("A.EXE", "A"),
            ("System", "System"),
            ("a.b.exe", "a.b"),
            (".exe", ""),
            ("é.x", "é.x"),
        ] {
            assert_eq!(without_exe(file.into()), name);
        }
    }

    #[test]
    fn this_process_is_among_them() {
        let names = names().unwrap();
        let file = std::env::current_exe().unwrap();
        let name = file.file_stem().unwrap().to_string_lossy();
        assert_eq!(names[&std::process::id()], name);
        let answer: Value = serde_json::from_str(&list().unwrap()).unwrap();
        assert!(answer["Processes"].is_array());
        assert_eq!(answer["Shim"], true);
    }
}
