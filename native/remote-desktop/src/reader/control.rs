//! Closing, ending and opening an application. Each answers one line: `ok` and process
//! numbers, or `error` and Windows' own number for it.

use std::collections::BTreeSet;

use windows::Win32::Foundation::{
    ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, HANDLE, HWND, LPARAM, WPARAM,
};
use windows::Win32::Security::{TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_QUERY};
use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance};
use windows::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
use windows::Win32::System::Threading::{
    CREATE_NEW_CONSOLE, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, GetCurrentProcess,
    NORMAL_PRIORITY_CLASS, OpenProcess, OpenProcessToken, PROCESS_INFORMATION, PROCESS_TERMINATE,
    STARTUPINFOW, TerminateProcess,
};
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::Shell::{
    AO_NONE, ApplicationActivationManager, IApplicationActivationManager,
};
use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE};
use windows::core::{Error, HRESULT, HSTRING, PCWSTR, PWSTR};

use crate::applications::{STORE_HOST, content_of, names, windows};
use crate::system::{Owned, same};

/// Windows' number for what went wrong. What COM says stays as it is.
fn number(error: &Error) -> i32 {
    let code = error.code().0;
    if (code as u32) >> 16 == 0x8007 {
        code & 0xffff
    } else {
        code
    }
}

fn answer(error: i32, processes: &BTreeSet<u32>) -> String {
    if error != 0 {
        return format!("error {error}");
    }
    let numbers = processes.iter().map(|process| format!(" {process}"));
    format!("ok{}", numbers.collect::<String>())
}

/// The windows that the list counts by.
fn windows_of(name: &str) -> Vec<(HWND, u32)> {
    let names = names().unwrap_or_default();
    let is_named = |process: &u32| names.get(process).is_some_and(|it| same(it.trim(), name));
    let mut found = windows();
    found.retain(|(_, process)| is_named(process));
    found
}

/// A window that waits for its own question to be answered takes no other.
pub fn close(name: &str) -> String {
    let mut processes = BTreeSet::new();
    let mut error = 0;
    // Windows' own process around Store apps stays: nobody has to wait for it.
    let stays = same(name, STORE_HOST);
    for (window, process) in windows_of(name) {
        if !stays {
            processes.insert(process);
        }
        if !unsafe { IsWindowEnabled(window) }.as_bool() {
            continue;
        }
        let asked = unsafe { PostMessageW(Some(window), WM_CLOSE, WPARAM(0), LPARAM(0)) };
        if asked.is_err_and(|refused| refused.code() == HRESULT::from(ERROR_ACCESS_DENIED)) {
            error = ERROR_ACCESS_DENIED.0 as i32;
        }
    }
    answer(error, &processes)
}

/// The windows of Store apps all belong to one process of Windows: the apps are the
/// processes behind their content.
pub fn end(name: &str) -> String {
    let store = same(name, STORE_HOST);
    let processes: BTreeSet<u32> = windows_of(name)
        .into_iter()
        .map(|(window, process)| {
            let content = store.then(|| content_of(window)).flatten();
            content.unwrap_or(process)
        })
        .collect();
    let mut error = 0;
    for process in &processes {
        let ended = unsafe { OpenProcess(PROCESS_TERMINATE, false, *process) }
            .map(Owned)
            .and_then(|process| unsafe { TerminateProcess(process.0, u32::MAX) });
        match ended {
            // Gone by itself in the meantime.
            Err(refused) if refused.code() == HRESULT::from(ERROR_INVALID_PARAMETER) => {}
            Err(refused) => error = number(&refused),
            Ok(()) => {}
        }
    }
    answer(error, &processes)
}

/// The environment of somebody who has just signed in, and not that of this program.
struct Environment(*mut core::ffi::c_void);

impl Environment {
    fn fresh() -> Environment {
        let mut block = std::ptr::null_mut();
        let mut token = Owned(HANDLE::default());
        unsafe {
            let rights = TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY;
            if OpenProcessToken(GetCurrentProcess(), rights, &mut token.0).is_ok()
                && CreateEnvironmentBlock(&mut block, Some(token.0), false).is_err()
            {
                block = std::ptr::null_mut();
            }
        }
        Environment(block)
    }
}

impl Drop for Environment {
    fn drop(&mut self) {
        if !self.0.is_null() {
            let _ = unsafe { DestroyEnvironmentBlock(self.0) };
        }
    }
}

/// CreateProcess and not the shell: that would ask whoever is there to approve a program
/// that wants to run as administrator, this answers that it does (740). With the
/// environment and the priority it has when opened from the desktop.
pub fn open(path: &str, folder: &str) -> String {
    let environment = Environment::fresh();
    let startup = STARTUPINFOW {
        cb: size_of::<STARTUPINFOW>() as u32,
        ..Default::default()
    };
    let mut line: Vec<u16> = format!("\"{path}\"").encode_utf16().chain([0]).collect();
    let mut created = PROCESS_INFORMATION::default();
    let done = unsafe {
        CreateProcessW(
            &HSTRING::from(path),
            Some(PWSTR(line.as_mut_ptr())),
            None,
            None,
            false,
            CREATE_NEW_CONSOLE | NORMAL_PRIORITY_CLASS | CREATE_UNICODE_ENVIRONMENT,
            (!environment.0.is_null()).then_some(environment.0.cast_const()),
            &HSTRING::from(folder),
            &startup,
            &mut created,
        )
    };
    match done {
        Ok(()) => {
            drop((Owned(created.hProcess), Owned(created.hThread)));
            format!("ok {}", created.dwProcessId)
        }
        Err(refused) => format!("error {}", number(&refused)),
    }
}

/// A Store app, by its own name.
pub fn activate(app: &str) -> String {
    let started = unsafe {
        CoCreateInstance(&ApplicationActivationManager, None, CLSCTX_ALL).and_then(
            |manager: IApplicationActivationManager| {
                manager.ActivateApplication(&HSTRING::from(app), PCWSTR::null(), AO_NONE)
            },
        )
    };
    match started {
        Ok(process) => format!("ok {process}"),
        // As it is, also where it holds one of Windows' own numbers.
        Err(refused) => format!("error {}", refused.code().0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_what_the_client_reads() {
        assert_eq!(answer(0, &BTreeSet::new()), "ok");
        assert_eq!(answer(0, &BTreeSet::from([7, 12])), "ok 7 12");
        assert_eq!(answer(5, &BTreeSet::from([7])), "error 5");
    }

    #[test]
    fn nothing_there_is_nothing_done() {
        assert_eq!(close("no such application"), "ok");
        assert_eq!(end("no such application"), "ok");
        assert_eq!(open(r"C:\no such folder\no.exe", r"C:\"), "error 3");
    }
}
