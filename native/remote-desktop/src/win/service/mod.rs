//! The desktop service: what lets a session go along onto UAC prompts, the lock
//! screen and the sign-in screen, which only the system account can see.
//!
//! What it must never become is a way for an ordinary program on the machine to
//! gain rights. The rules, and where they are kept:
//!   - Its program is a copy in Program Files, where only administrators can write,
//!     and so is everything it believes (`Record`). [install]
//!   - Only the user it was installed for can start it and talk to it, and only at
//!     the machine itself. [install, host]
//!   - What it is told is checked value by value. It cannot be given a program, a
//!     file or a certificate, only an address to call. [host, stream::request]
//!   - It calls that address over TLS and goes on only if the other end proves to
//!     hold the recorded certificate. Keys and mouse are taken from there and from
//!     nowhere else: there is no message for them on the pipe. [link, session]
//!
//! It is started for a session and stops by itself after the last one.

pub mod client;
pub mod host;
pub mod install;
pub mod pipe;
pub mod worker;

use std::path::PathBuf;

use serde_json::{Value, json};
use windows::Win32::Foundation::E_ACCESSDENIED;
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Services::{
    CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, SC_HANDLE,
    SC_MANAGER_CONNECT, SC_STATUS_PROCESS_INFO, SERVICE_QUERY_STATUS, SERVICE_STATUS_PROCESS,
    SERVICE_STOPPED,
};
use windows::Win32::UI::Shell::{FOLDERID_ProgramFiles, KNOWN_FOLDER_FLAG, SHGetKnownFolderPath};
use windows::core::{HSTRING, PCWSTR};

use super::system::failed;
use crate::stream::request;

pub const NAME: &str = "ShowTrakDesktop";
pub const PIPE: &str = r"\\.\pipe\ShowTrakDesktop";
const FOLDER: &str = "ShowTrak Remote Desktop";
const PROGRAM: &str = "showtrak-desktop.exe";
const CERTIFICATE: &str = "certificate.pem";
const RECORD: &str = "install.json";

/// Where the service lives. Asked of Windows, not of an environment variable that
/// whoever started this could have set.
fn folder() -> Result<PathBuf, String> {
    unsafe {
        let path = SHGetKnownFolderPath(&FOLDERID_ProgramFiles, KNOWN_FOLDER_FLAG(0), None)
            .map_err(failed("Windows does not say where Program Files is"))?;
        let text = path.to_string();
        CoTaskMemFree(Some(path.0.cast_const().cast()));
        let text = text.map_err(|_| "Windows does not say where Program Files is")?;
        Ok(PathBuf::from(text).join(FOLDER))
    }
}

/// What was settled when the service was installed. Anybody can read it, only an
/// administrator can change it.
#[derive(Debug, Clone, PartialEq)]
pub struct Record {
    pub version: String,
    /// The one user who may use the service.
    pub user: String,
    /// The same, by name: a program can tell its own name without asking anybody.
    pub account: String,
    /// What the Ctrl+Alt+Del policy was before, for the uninstall.
    pub policy_before: Option<u32>,
    /// The server's certificate, PEM.
    pub certificate: String,
}

impl Record {
    fn to_json(&self) -> Value {
        json!({
            "version": self.version,
            "user": self.user,
            "account": self.account,
            "policyBefore": self.policy_before,
        })
    }

    pub fn read() -> Result<Record, String> {
        let folder = folder()?;
        let missing = |_| "the desktop service is not installed".to_owned();
        let text = std::fs::read_to_string(folder.join(RECORD)).map_err(missing)?;
        let certificate = std::fs::read_to_string(folder.join(CERTIFICATE)).map_err(missing)?;
        Record::parse(&text, certificate).ok_or_else(|| "the installation is damaged".to_owned())
    }

    fn parse(text: &str, certificate: String) -> Option<Record> {
        let value: Value = serde_json::from_str(text).ok()?;
        Some(Record {
            version: value["version"].as_str()?.to_owned(),
            user: value["user"].as_str()?.to_owned(),
            account: value["account"].as_str().unwrap_or_default().to_owned(),
            policy_before: value["policyBefore"].as_u64().map(|value| value as u32),
            certificate,
        })
    }
}

/// SHA-256 of the certificate's DER bytes, in lower case hex.
fn fingerprint(pem: &str) -> Option<String> {
    let der = request::parse_certificate(pem)?;
    let digest = ring::digest::digest(&ring::digest::SHA256, &der);
    Some(
        digest
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    )
}

/// A handle from the service manager, closed when done with.
struct ServiceHandle(SC_HANDLE);

impl Drop for ServiceHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseServiceHandle(self.0);
        }
    }
}

fn manager(access: u32) -> windows::core::Result<ServiceHandle> {
    unsafe { OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), access) }.map(ServiceHandle)
}

fn open(access: u32) -> windows::core::Result<ServiceHandle> {
    let manager = manager(SC_MANAGER_CONNECT)?;
    unsafe { OpenServiceW(manager.0, &HSTRING::from(NAME), access) }.map(ServiceHandle)
}

fn query(service: &ServiceHandle) -> windows::core::Result<SERVICE_STATUS_PROCESS> {
    let mut status = SERVICE_STATUS_PROCESS::default();
    let bytes = unsafe {
        std::slice::from_raw_parts_mut(
            (&raw mut status).cast::<u8>(),
            size_of::<SERVICE_STATUS_PROCESS>(),
        )
    };
    let mut needed = 0;
    unsafe { QueryServiceStatusEx(service.0, SC_STATUS_PROCESS_INFO, Some(bytes), &mut needed) }?;
    Ok(status)
}

/// `service status`: one line, for anybody to ask.
pub fn status() -> Value {
    let version = env!("CARGO_PKG_VERSION");
    let state = open(SERVICE_QUERY_STATUS).and_then(|service| query(&service));
    // Somebody who is not signed in at the machine may be told no. It is there then.
    let there = match &state {
        Ok(_) => true,
        Err(error) => error.code() == E_ACCESSDENIED,
    };
    let (true, Ok(record)) = (there, Record::read()) else {
        return json!({ "t": "service", "state": "not-installed", "programVersion": version });
    };
    json!({
        "t": "service",
        "state": "installed",
        "version": record.version,
        // Of the program that was asked: the two differ after the Client updated itself.
        "programVersion": version,
        "certificateSha256": fingerprint(&record.certificate),
        "user": record.user,
        "running": state.ok().map(|state| state.dwCurrentState != SERVICE_STOPPED),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_record_survives_being_written() {
        for policy_before in [None, Some(0), Some(3)] {
            let record = Record {
                version: "1.2.3".into(),
                user: "S-1-5-21-1-2-3-1001".into(),
                account: r"SHOW-PC\operator".into(),
                policy_before,
                certificate: "x".into(),
            };
            let text = record.to_json().to_string();
            assert_eq!(Record::parse(&text, "x".into()), Some(record));
        }
        assert!(Record::parse("{}", String::new()).is_none());
    }

    #[test]
    fn a_certificate_has_the_fingerprint_openssl_gives_it() {
        let pem = include_str!("../../stream/test-certificate.pem");
        assert_eq!(
            fingerprint(pem).unwrap(),
            include_str!("../../stream/test-certificate.sha256").trim()
        );
    }
}
