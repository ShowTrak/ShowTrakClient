//! Small things the readings share.

use windows::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE};
use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};
use windows::Win32::System::Diagnostics::Debug::{
    SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SEM_NOOPENFILEERRORBOX, SetErrorMode,
};
use windows::Win32::System::LibraryLoader::{
    LOAD_LIBRARY_SEARCH_SYSTEM32, SetDefaultDllDirectories,
};
use windows::Win32::System::Registry::{HKEY, RegCloseKey};
use windows::Win32::System::Threading::{
    BELOW_NORMAL_PRIORITY_CLASS, GetCurrentProcess, SetPriorityClass,
};
use windows::Win32::UI::WindowsAndMessaging::{PM_NOREMOVE, PeekMessageW};
use windows::core::PWSTR;

/// The first thing the program does: no "There is no disk in the drive" on the screen of
/// the client, no library from a folder that a user can write to, and the show goes first.
pub fn prepare() {
    unsafe {
        SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
        let _ = SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32);
        let _ = SetPriorityClass(GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS);
        // Ends the busy pointer Windows shows for a program that has just started.
        let _ = PeekMessageW(&mut Default::default(), None, 0, 0, PM_NOREMOVE);
    }
}

/// COM for as long as a thread works.
pub struct Com(bool);

impl Com {
    pub fn start() -> Com {
        Com(unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok())
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

/// A handle that closes itself.
pub struct Owned(pub HANDLE);

impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            let _ = unsafe { CloseHandle(self.0) };
        }
    }
}

/// A registry key that closes itself.
pub struct Key(pub HKEY);

impl Drop for Key {
    fn drop(&mut self) {
        let closed = unsafe { RegCloseKey(self.0) };
        debug_assert_eq!(closed, ERROR_SUCCESS);
    }
}

/// What went wrong, as Windows says it.
pub fn failed(what: &str) -> impl FnOnce(windows::core::Error) -> String + use<'_> {
    move |error| format!("{what}: {} ({:#010x})", error.message(), error.code().0)
}

/// Text up to its end mark.
pub fn text(units: &[u16]) -> String {
    let end = units.iter().position(|unit| *unit == 0);
    String::from_utf16_lossy(&units[..end.unwrap_or(units.len())])
}

/// Text that Windows keeps; empty when there is none.
pub fn text_at(at: PWSTR) -> String {
    if at.is_null() {
        return String::new();
    }
    String::from_utf16_lossy(unsafe { at.as_wide() })
}

/// The same name to Windows, whatever its letters look like.
pub fn same(one: &str, other: &str) -> bool {
    one == other || one.to_uppercase() == other.to_uppercase()
}
