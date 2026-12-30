//! The services: one call that has everything that moves, for every service this account
//! may see. What rarely moves, how a service starts, comes from the registry, at most once
//! a minute or at once for a service not seen before.
//!
//! Services whose permissions keep this account out are simply missing from what Windows
//! lists. They are the ones in the registry that the service manager, asked by name, says
//! exist and may not be opened. One it does not know is a leftover of something
//! uninstalled, and is not reported.
//!
//! A line for each, with tabs: name, display name, type, state (0: hidden), process, exit
//! code, the service's own exit code, start, delayed (-1: unknown).

use std::collections::{HashMap, HashSet};
use std::fmt::Write;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_MORE_DATA, ERROR_SUCCESS};
use windows::Win32::System::Registry::{
    HKEY, HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_REG_DWORD, RegEnumKeyExW, RegGetValueW,
    RegOpenKeyExW,
};
use windows::Win32::System::Services::{
    CloseServiceHandle, ENUM_SERVICE_STATUS_PROCESSW, EnumServicesStatusExW,
    GetServiceDisplayNameW, OpenSCManagerW, OpenServiceW, SC_ENUM_PROCESS_INFO, SC_HANDLE,
    SC_MANAGER_CONNECT, SC_MANAGER_ENUMERATE_SERVICE, SERVICE_QUERY_STATUS, SERVICE_STATE_ALL,
    SERVICE_WIN32,
};
use windows::core::{HRESULT, HSTRING, PCWSTR, PWSTR, w};

use crate::system::{Key, failed, text, text_at};

const CONFIG_AGE: Duration = Duration::from_secs(60);
const PER_USER: i64 = 0x40;
const INSTANCE: i64 = 0x80;

struct Config {
    name: String,
    kind: i64,
    start: i64,
    delayed: i64,
}

/// By name in capitals. `None` for one that the registry does not have.
type Configs = HashMap<String, Option<Config>>;

static CONFIGS: Mutex<Option<(Instant, Configs)>> = Mutex::new(None);

struct Manager(SC_HANDLE);

impl Drop for Manager {
    fn drop(&mut self) {
        let _ = unsafe { CloseServiceHandle(self.0) };
    }
}

fn number(key: HKEY, name: PCWSTR) -> i64 {
    let mut value = 0u32;
    let mut size = 4;
    let into = Some((&raw mut value).cast());
    let read = unsafe {
        RegGetValueW(
            key,
            None,
            name,
            RRF_RT_REG_DWORD,
            None,
            into,
            Some(&mut size),
        )
    };
    if read == ERROR_SUCCESS {
        i64::from(value.cast_signed())
    } else {
        -1
    }
}

fn open(key: HKEY, name: PCWSTR) -> Option<Key> {
    let mut opened = HKEY::default();
    let result = unsafe { RegOpenKeyExW(key, name, None, KEY_READ, &mut opened) };
    (result == ERROR_SUCCESS).then(|| Key(opened))
}

fn read_configs() -> Configs {
    let mut found = Configs::new();
    let path = w!(r"SYSTEM\CurrentControlSet\Services");
    let Some(root) = open(HKEY_LOCAL_MACHINE, path) else {
        return found;
    };
    for index in 0.. {
        let mut name = [0u16; 256];
        let mut length = name.len() as u32;
        let into = Some(PWSTR(name.as_mut_ptr()));
        let next =
            unsafe { RegEnumKeyExW(root.0, index, into, &mut length, None, None, None, None) };
        if next == ERROR_MORE_DATA {
            continue;
        }
        if next != ERROR_SUCCESS {
            break;
        }
        let Some(key) = open(root.0, PCWSTR(name.as_ptr())) else {
            continue;
        };
        let kind = number(key.0, w!("Type"));
        // A driver, or a per-user service's template: only its instances run.
        if kind < 0 || kind & 0x30 == 0 || kind & (PER_USER | INSTANCE) == PER_USER {
            continue;
        }
        let config = Config {
            name: text(&name),
            kind,
            start: number(key.0, w!("Start")),
            delayed: number(key.0, w!("DelayedAutostart")),
        };
        found.insert(config.name.to_uppercase(), Some(config));
    }
    found
}

/// On one line, whatever is in it.
fn clean(text: &str) -> String {
    text.replace(|letter| letter < ' ', " ")
}

struct Row {
    name: String,
    display: String,
    numbers: [i64; 5],
}

fn say(out: &mut String, row: &Row, config: Option<&Config>) {
    let _ = write!(out, "{}\t{}", clean(&row.name), clean(&row.display));
    let (start, delayed) = config.map_or((-1, -1), |config| (config.start, config.delayed));
    for number in row.numbers.iter().chain([&start, &delayed]) {
        let _ = write!(out, "\t{number}");
    }
    out.push('\n');
}

fn running(manager: &Manager) -> Result<Vec<Row>, String> {
    // Of numbers this wide, so that what Windows writes there is where it may be.
    let mut buffer = vec![0u64; 32768];
    for _ in 0..6 {
        let (mut needed, mut count, mut resume) = (0, 0, 0);
        let bytes = unsafe {
            std::slice::from_raw_parts_mut(buffer.as_mut_ptr().cast::<u8>(), buffer.len() * 8)
        };
        let listed = unsafe {
            EnumServicesStatusExW(
                manager.0,
                SC_ENUM_PROCESS_INFO,
                SERVICE_WIN32,
                SERVICE_STATE_ALL,
                Some(bytes),
                &mut needed,
                &mut count,
                Some(&mut resume),
                None,
            )
        };
        match listed {
            Ok(()) => {
                let entries = unsafe {
                    std::slice::from_raw_parts(
                        buffer.as_ptr().cast::<ENUM_SERVICE_STATUS_PROCESSW>(),
                        count as usize,
                    )
                };
                let row = |entry: &ENUM_SERVICE_STATUS_PROCESSW| {
                    let status = &entry.ServiceStatusProcess;
                    Row {
                        name: text_at(entry.lpServiceName),
                        display: text_at(entry.lpDisplayName),
                        numbers: [
                            status.dwServiceType.0.into(),
                            status.dwCurrentState.0.into(),
                            status.dwProcessId.into(),
                            status.dwWin32ExitCode.into(),
                            status.dwServiceSpecificExitCode.into(),
                        ],
                    }
                };
                return Ok(entries.iter().map(row).collect());
            }
            Err(error) if error.code() == HRESULT::from(ERROR_MORE_DATA) => {
                buffer.resize(buffer.len() + needed as usize / 8 + 8192, 0);
            }
            Err(error) => return Err(failed("Windows did not list its services")(error)),
        }
    }
    Err("Windows listed more and more services".into())
}

/// The name of a service that may not be opened, or `None` when there is no such service.
fn hidden(manager: &Manager, name: &str) -> Option<String> {
    let name = HSTRING::from(name);
    match unsafe { OpenServiceW(manager.0, &name, SERVICE_QUERY_STATUS) } {
        Ok(service) => {
            let _ = unsafe { CloseServiceHandle(service) };
            None
        }
        Err(error) if error.code() == HRESULT::from(ERROR_ACCESS_DENIED) => {
            let mut display = [0u16; 512];
            let mut length = display.len() as u32;
            let into = Some(PWSTR(display.as_mut_ptr()));
            let found = unsafe { GetServiceDisplayNameW(manager.0, &name, into, &mut length) };
            Some(if found.is_ok() {
                text(&display)
            } else {
                String::new()
            })
        }
        Err(_) => None,
    }
}

pub fn list() -> Result<String, String> {
    let rights = SC_MANAGER_CONNECT | SC_MANAGER_ENUMERATE_SERVICE;
    let manager = unsafe { OpenSCManagerW(None, None, rights) };
    let manager = Manager(manager.map_err(failed("Windows did not list its services"))?);
    let rows = running(&manager)?;
    let names: Vec<String> = rows.iter().map(|row| row.name.to_uppercase()).collect();

    let mut kept = CONFIGS.lock().unwrap();
    let (read_at, mut configs) = match kept.take() {
        Some((at, known))
            if at.elapsed() < CONFIG_AGE && names.iter().all(|name| known.contains_key(name)) =>
        {
            (at, known)
        }
        _ => (Instant::now(), read_configs()),
    };
    // Unreadable there: remembered as such, not looked for again on every call.
    for name in &names {
        if !configs.contains_key(name) {
            configs.insert(name.clone(), None);
        }
    }

    let mut out = String::with_capacity(rows.len() * 100);
    let mut total = rows.len();
    for (row, name) in rows.iter().zip(&names) {
        say(&mut out, row, configs[name].as_ref());
    }
    let seen: HashSet<&String> = names.iter().collect();
    for (key, config) in &configs {
        let Some(config) = config.as_ref().filter(|_| !seen.contains(key)) else {
            continue;
        };
        if let Some(display) = hidden(&manager, &config.name) {
            let row = Row {
                name: config.name.clone(),
                display,
                numbers: [config.kind, 0, 0, 0, 0],
            };
            say(&mut out, &row, Some(config));
            total += 1;
        }
    }
    *kept = Some((read_at, configs));
    Ok(format!("services {total}\n{out}end"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_stays_on_its_line() {
        assert_eq!(clean("a\tb\r\nc"), "a b  c");
    }

    #[test]
    fn says_as_many_as_it_lists() {
        for _ in 0..2 {
            let said = list().unwrap();
            let lines: Vec<&str> = said.lines().collect();
            assert_eq!(lines[0], format!("services {}", lines.len() - 2));
            assert_eq!(*lines.last().unwrap(), "end");
            let rows = &lines[1..lines.len() - 1];
            assert!(rows.iter().all(|row| row.split('\t').count() == 9));
            assert!(rows.iter().any(|row| row.starts_with("RpcSs\t")));
        }
    }
}
