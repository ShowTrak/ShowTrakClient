//! `service install` and `service uninstall`, run once by an administrator.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{
    ERROR_FILE_NOT_FOUND, ERROR_SERVICE_DOES_NOT_EXIST, ERROR_SERVICE_MARKED_FOR_DELETE,
    ERROR_SERVICE_NOT_ACTIVE, HLOCAL, LocalFree,
};
use windows::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, ConvertStringSidToSidW, SDDL_REVISION_1,
};
use windows::Win32::Security::{
    DACL_SECURITY_INFORMATION, LookupAccountSidW, PSECURITY_DESCRIPTOR, PSID, SetFileSecurityW,
    SidTypeUser,
};
use windows::Win32::Storage::FileSystem::{DELETE, MOVEFILE_DELAY_UNTIL_REBOOT, MoveFileExW};
use windows::Win32::System::Registry::{
    HKEY, HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_DWORD, REG_SAM_FLAGS,
    REG_VALUE_TYPE, RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW,
};
use windows::Win32::System::Services::{
    ChangeServiceConfig2W, ControlService, CreateServiceW, DeleteService, SC_MANAGER_CONNECT,
    SC_MANAGER_CREATE_SERVICE, SERVICE_ALL_ACCESS, SERVICE_CONFIG_DESCRIPTION,
    SERVICE_CONFIG_REQUIRED_PRIVILEGES_INFO, SERVICE_CONTROL_STOP, SERVICE_DEMAND_START,
    SERVICE_DESCRIPTIONW, SERVICE_ERROR_NORMAL, SERVICE_REQUIRED_PRIVILEGES_INFOW, SERVICE_STATUS,
    SERVICE_STOPPED, SERVICE_WIN32_OWN_PROCESS, SetServiceObjectSecurity,
};
use windows::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
use windows::Win32::System::Threading::{
    OpenProcess, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, TerminateProcess,
};
use windows::Win32::UI::Shell::IsUserAnAdmin;
use windows::core::{HSTRING, PCWSTR, PWSTR};

use super::{
    CERTIFICATE, NAME, PROGRAM, RECORD, Record, ServiceHandle, folder, manager, open, query,
};
use crate::stream::request;
use crate::win::system::{Owned, failed, wait};

const TITLE: &str = "ShowTrak Remote Desktop";
const DESCRIPTION: &str = "Lets ShowTrak Server see and control Windows security prompts and the \
     lock screen during a Remote Desktop session. Only runs while one is open.";
const POLICY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System";
const POLICY_VALUE: &str = "SoftwareSASGeneration";
/// The bit of it that lets services press Ctrl+Alt+Del.
const POLICY_SERVICES: u32 = 1;
/// All that starting a process in somebody's session takes. The account has far more.
const PRIVILEGES: [&str; 5] = [
    "SeTcbPrivilege",
    "SeAssignPrimaryTokenPrivilege",
    "SeIncreaseQuotaPrivilege",
    "SeImpersonatePrivilege",
    "SeChangeNotifyPrivilege",
];
const STOP_PATIENCE: Duration = Duration::from_secs(10);

/// What a step needs an administrator for, said before anything has been done.
pub fn is_administrator() -> bool {
    unsafe { IsUserAnAdmin() }.as_bool()
}

pub fn install(certificate_file: &str, user: &str) -> Result<(), String> {
    let certificate = std::fs::read_to_string(certificate_file)
        .map_err(|error| format!("the certificate file cannot be read: {error}"))?;
    if request::parse_certificate(&certificate).is_none() {
        return Err("that is not a certificate".into());
    }
    let account = account_of(user)?;
    // Installing over an older one keeps what the policy was before the first.
    let before = Record::read().ok();
    let policy_before = match &before {
        Some(record) => record.policy_before,
        None => read_policy(),
    };
    remove_service()?;
    let record = Record {
        version: env!("CARGO_PKG_VERSION").into(),
        user: user.into(),
        account,
        policy_before,
        certificate,
    };
    let installed = write_files(&record)
        .and_then(|program| create_service(&program, user))
        .and_then(|()| write_policy(Some(read_policy().unwrap_or(0) | POLICY_SERVICES)));
    if installed.is_err() {
        // Half an installation is worse than none.
        let _ = uninstall();
    }
    installed
}

pub fn uninstall() -> Result<(), String> {
    let record = Record::read().ok();
    remove_service()?;
    if let Some(record) = record {
        restore_policy(record.policy_before)?;
    }
    remove_folder(&folder()?)
}

/// `uninstall`, as the service itself: it has the rights, so nobody has to be asked.
/// Its own program is the one thing it cannot delete while it runs. That is moved out
/// of the way, and `user` may delete it there: the answer is where. It is a folder
/// that only the system can replace, or this could be led to write somewhere else.
pub fn remove_itself(record: &Record) -> Result<Option<String>, String> {
    let service = open(DELETE.0).map_err(failed("the service cannot be opened"))?;
    // Gone once it has stopped and nobody looks at it any more.
    unsafe { DeleteService(service.0) }.map_err(failed("the service cannot be removed"))?;
    if let Err(error) = restore_policy(record.policy_before) {
        eprintln!("{error}");
    }
    let folder = folder()?;
    let left = set_aside(&folder.join(PROGRAM), &record.user);
    if let Err(error) = &left {
        eprintln!("{error}");
    }
    // What could not be moved goes at the next start of Windows.
    remove_folder(&folder)?;
    Ok(left.ok())
}

fn set_aside(program: &Path, user: &str) -> Result<String, String> {
    let mut windows = [0u16; 260];
    let length = unsafe { GetSystemWindowsDirectoryW(Some(&mut windows)) } as usize;
    let windows = windows
        .get(..length)
        .filter(|path| !path.is_empty())
        .ok_or("Windows does not say where it is")?;
    let aside = PathBuf::from(String::from_utf16_lossy(windows))
        .join("Temp")
        .join(format!("showtrak-desktop-{}.tmp", std::process::id()));
    std::fs::rename(program, &aside).map_err(|error| format!("the program stays: {error}"))?;
    // Delete, and nothing else: it can still be running as the system account.
    let permissions = Permissions::parse(&format!(
        "D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x110080;;;{user})"
    ))?;
    let path = HSTRING::from(aside.as_os_str());
    unsafe { SetFileSecurityW(&path, DACL_SECURITY_INFORMATION, permissions.0) }
        .ok()
        .map_err(failed("the program cannot be handed over"))?;
    Ok(aside.to_string_lossy().into_owned())
}

/// The name of one person's account: not a group, which could be everybody.
fn account_of(user: &str) -> Result<String, String> {
    let wrong = || "that is not the SID of a user".to_owned();
    if !user.starts_with("S-1-") || !user.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(wrong());
    }
    unsafe {
        let mut sid = PSID::default();
        ConvertStringSidToSidW(&HSTRING::from(user), &mut sid).map_err(|_| wrong())?;
        let mut kind = Default::default();
        let (mut name, mut domain) = ([0u16; 512], [0u16; 512]);
        let (mut name_length, mut domain_length) = (512, 512);
        let found = LookupAccountSidW(
            PCWSTR::null(),
            sid,
            Some(PWSTR(name.as_mut_ptr())),
            &mut name_length,
            Some(PWSTR(domain.as_mut_ptr())),
            &mut domain_length,
            &mut kind,
        );
        LocalFree(Some(HLOCAL(sid.0)));
        found.map_err(failed("there is no such user on this machine"))?;
        if kind == SidTypeUser {
            let text = |all: &[u16], length: u32| {
                String::from_utf16_lossy(all.get(..length as usize).unwrap_or_default())
            };
            Ok(format!(
                r"{}\{}",
                text(&domain, domain_length),
                text(&name, name_length)
            ))
        } else {
            Err(wrong())
        }
    }
}

fn write_files(record: &Record) -> Result<PathBuf, String> {
    let folder = folder()?;
    let wrong = |error: std::io::Error| format!("cannot write to {}: {error}", folder.display());
    let own = std::env::current_exe().map_err(wrong)?;
    let program = folder.join(PROGRAM);
    std::fs::create_dir_all(&folder).map_err(wrong)?;
    if own != program {
        // Written, not copied: a copy would bring the "from the internet" mark along.
        let bytes = std::fs::read(&own).map_err(wrong)?;
        std::fs::write(&program, bytes).map_err(wrong)?;
    }
    std::fs::write(folder.join(CERTIFICATE), &record.certificate).map_err(wrong)?;
    std::fs::write(folder.join(RECORD), record.to_json().to_string()).map_err(wrong)?;
    Ok(program)
}

/// Everybody at the machine may ask how it is doing, one user may also start it.
fn permissions(user: &str) -> String {
    format!(
        "D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)\
         (A;;CCLCSWLORC;;;IU)(A;;CCLCSWLORC;;;SU)(A;;CCLCSWRPLORC;;;{user})"
    )
}

/// A security descriptor from its text form.
pub struct Permissions(pub PSECURITY_DESCRIPTOR);

impl Permissions {
    pub fn parse(text: &str) -> Result<Permissions, String> {
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                &HSTRING::from(text),
                SDDL_REVISION_1,
                &mut descriptor,
                None,
            )
        }
        .map_err(failed("the permissions make no sense"))?;
        Ok(Permissions(descriptor))
    }
}

impl Drop for Permissions {
    fn drop(&mut self) {
        unsafe {
            LocalFree(Some(HLOCAL(self.0.0)));
        }
    }
}

fn create_service(program: &Path, user: &str) -> Result<(), String> {
    let permissions = Permissions::parse(&permissions(user))?;
    let manager = manager(SC_MANAGER_CONNECT | SC_MANAGER_CREATE_SERVICE)
        .map_err(failed("the service manager does not answer"))?;
    // In quotes: without them Windows would try C:\Program.exe first.
    let command = HSTRING::from(format!("\"{}\" service run", program.display()));
    let started = Instant::now();
    let service = loop {
        let created = unsafe {
            CreateServiceW(
                manager.0,
                &HSTRING::from(NAME),
                &HSTRING::from(TITLE),
                SERVICE_ALL_ACCESS,
                SERVICE_WIN32_OWN_PROCESS,
                SERVICE_DEMAND_START,
                SERVICE_ERROR_NORMAL,
                &command,
                PCWSTR::null(),
                None,
                PCWSTR::null(),
                PCWSTR::null(),
                PCWSTR::null(),
            )
        };
        match created {
            Ok(service) => break ServiceHandle(service),
            // The old one goes once the last window that looks at it is closed.
            Err(error)
                if error.code() == ERROR_SERVICE_MARKED_FOR_DELETE.to_hresult()
                    && started.elapsed() < STOP_PATIENCE =>
            {
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(error) => return Err(failed("the service cannot be made")(error)),
        }
    };
    unsafe {
        SetServiceObjectSecurity(service.0, DACL_SECURITY_INFORMATION, permissions.0)
            .map_err(failed("the service cannot be given its permissions"))?;
        let mut text: Vec<u16> = DESCRIPTION.encode_utf16().chain([0]).collect();
        let description = SERVICE_DESCRIPTIONW {
            lpDescription: PWSTR(text.as_mut_ptr()),
        };
        let _ = ChangeServiceConfig2W(
            service.0,
            SERVICE_CONFIG_DESCRIPTION,
            Some((&raw const description).cast()),
        );
        let mut list: Vec<u16> = PRIVILEGES
            .iter()
            .flat_map(|name| name.encode_utf16().chain([0]))
            .chain([0])
            .collect();
        let privileges = SERVICE_REQUIRED_PRIVILEGES_INFOW {
            pmszRequiredPrivileges: PWSTR(list.as_mut_ptr()),
        };
        ChangeServiceConfig2W(
            service.0,
            SERVICE_CONFIG_REQUIRED_PRIVILEGES_INFO,
            Some((&raw const privileges).cast()),
        )
        .map_err(failed("the service cannot be limited"))
    }
}

/// Stop it, wait until its process is really gone, and take it off the list. Fine
/// when there is none.
fn remove_service() -> Result<(), String> {
    let service = match open(SERVICE_ALL_ACCESS) {
        Ok(service) => service,
        Err(error) if error.code() == ERROR_SERVICE_DOES_NOT_EXIST.to_hresult() => return Ok(()),
        Err(error) => return Err(failed("the service cannot be opened")(error)),
    };
    let state = query(&service).map_err(failed("the service does not say how it is"))?;
    if state.dwCurrentState != SERVICE_STOPPED {
        let rights = PROCESS_SYNCHRONIZE | PROCESS_TERMINATE;
        let process = unsafe { OpenProcess(rights, false, state.dwProcessId) }.map(Owned);
        let mut answer = SERVICE_STATUS::default();
        match unsafe { ControlService(service.0, SERVICE_CONTROL_STOP, &mut answer) } {
            Err(error) if error.code() != ERROR_SERVICE_NOT_ACTIVE.to_hresult() => {
                eprintln!("{}", failed("the service does not listen")(error));
            }
            _ => {}
        }
        if let Ok(process) = process
            && !wait(process.0, Some(STOP_PATIENCE))
        {
            unsafe {
                let _ = TerminateProcess(process.0, 1);
            }
            wait(process.0, Some(STOP_PATIENCE));
        }
    }
    match unsafe { DeleteService(service.0) } {
        Err(error) if error.code() != ERROR_SERVICE_MARKED_FOR_DELETE.to_hresult() => {
            Err(failed("the service cannot be removed")(error))
        }
        _ => Ok(()),
    }
}

fn remove_folder(folder: &Path) -> Result<(), String> {
    let started = Instant::now();
    loop {
        match std::fs::remove_dir_all(folder) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) if folder.join(PROGRAM).exists() && running_from(folder) => break,
            // A virus scanner may hold on to the program for a moment.
            Err(_) if started.elapsed() < STOP_PATIENCE => {
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(error) => return Err(format!("cannot remove {}: {error}", folder.display())),
        }
    }
    // A program cannot delete itself. Windows does it at the next start.
    for name in [CERTIFICATE, RECORD] {
        let _ = std::fs::remove_file(folder.join(name));
    }
    for path in [folder.join(PROGRAM), folder.to_path_buf()] {
        let path = HSTRING::from(path.as_os_str());
        unsafe { MoveFileExW(&path, PCWSTR::null(), MOVEFILE_DELAY_UNTIL_REBOOT) }
            .map_err(failed("the program cannot be removed"))?;
    }
    Ok(())
}

fn running_from(folder: &Path) -> bool {
    std::env::current_exe().is_ok_and(|own| own.starts_with(folder))
}

struct Key(HKEY);

impl Key {
    fn policy(access: REG_SAM_FLAGS) -> Result<Key, String> {
        let mut key = HKEY::default();
        unsafe {
            RegOpenKeyExW(
                HKEY_LOCAL_MACHINE,
                &HSTRING::from(POLICY),
                None,
                access,
                &mut key,
            )
        }
        .ok()
        .map_err(failed("the Ctrl+Alt+Del policy cannot be opened"))?;
        Ok(Key(key))
    }
}

impl Drop for Key {
    fn drop(&mut self) {
        unsafe {
            let _ = RegCloseKey(self.0);
        }
    }
}

fn read_policy() -> Option<u32> {
    let key = Key::policy(KEY_QUERY_VALUE).ok()?;
    let mut kind = REG_VALUE_TYPE::default();
    let mut value = [0u8; 4];
    let mut length = 4;
    unsafe {
        RegQueryValueExW(
            key.0,
            &HSTRING::from(POLICY_VALUE),
            None,
            Some(&mut kind),
            Some(value.as_mut_ptr()),
            Some(&mut length),
        )
    }
    .ok()
    .ok()?;
    (kind == REG_DWORD && length == 4).then(|| u32::from_le_bytes(value))
}

fn write_policy(value: Option<u32>) -> Result<(), String> {
    let key = Key::policy(KEY_SET_VALUE)?;
    let name = HSTRING::from(POLICY_VALUE);
    let result = match value {
        Some(value) => unsafe {
            RegSetValueExW(key.0, &name, None, REG_DWORD, Some(&value.to_le_bytes()))
        },
        None => unsafe { RegDeleteValueW(key.0, &name) },
    };
    if result == ERROR_FILE_NOT_FOUND {
        return Ok(());
    }
    result
        .ok()
        .map_err(failed("the Ctrl+Alt+Del policy cannot be changed"))
}

/// Put it back, unless somebody else has changed it since: then it is theirs.
fn restore_policy(before: Option<u32>) -> Result<(), String> {
    if read_policy() == Some(before.unwrap_or(0) | POLICY_SERVICES) {
        write_policy(before)?;
    }
    Ok(())
}
