//! To the Recycle Bin, without a word on the screen: whoever asked is somewhere else, and
//! this screen may be the one an audience sees. What Electron has for it asks here about
//! administrator rights and about files that are in use.

use std::cell::RefCell;
use std::io::ErrorKind;
use std::path::Path;
use std::rc::Rc;
use std::sync::atomic::AtomicBool;

use serde_json::{Value, json};
use windows::Win32::Foundation::{E_ABORT, E_ACCESSDENIED, E_FAIL};
use windows::Win32::Storage::FileSystem::{
    GetDiskFreeSpaceExW, GetVolumeNameForVolumeMountPointW, GetVolumePathNameW,
};
use windows::Win32::System::Com::{
    CLSCTX_ALL, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
};
use windows::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW};
use windows::Win32::UI::Shell::{
    COPYENGINE_E_ACCESS_DENIED_DEST, COPYENGINE_E_ACCESS_DENIED_SRC,
    COPYENGINE_E_ACCESSDENIED_READONLY, COPYENGINE_E_REQUIRES_ELEVATION,
    COPYENGINE_E_SHARING_VIOLATION_DEST, COPYENGINE_E_SHARING_VIOLATION_SRC, FOF_NO_UI,
    FOFX_RECYCLEONDELETE, FileOperation, IFileOperation, IFileOperationProgressSink,
    IFileOperationProgressSink_Impl, IShellItem, SHCreateItemFromParsingName,
    TSF_DELETE_RECYCLE_IF_POSSIBLE,
};
use windows::core::{HRESULT, HSTRING, PCWSTR, Ref, Result, implement, w};

use super::access::wide;
use super::count::{Pace, Totals};
use super::problem::{Problem, Problems};

#[derive(Debug, Clone, Copy, PartialEq)]
enum Went {
    Binned,
    /// It can only be deleted for good. It is still there.
    Never,
    Denied,
    InUse,
}

fn went(result: HRESULT) -> Went {
    let is = |some: &[HRESULT]| some.contains(&result);
    if result.is_ok() {
        Went::Binned
    } else if is(&[
        E_ACCESSDENIED,
        COPYENGINE_E_REQUIRES_ELEVATION,
        COPYENGINE_E_ACCESS_DENIED_SRC,
        COPYENGINE_E_ACCESS_DENIED_DEST,
        COPYENGINE_E_ACCESSDENIED_READONLY,
    ]) {
        Went::Denied
    } else if is(&[
        // ERROR_SHARING_VIOLATION
        HRESULT::from_win32(32),
        COPYENGINE_E_SHARING_VIOLATION_SRC,
        COPYENGINE_E_SHARING_VIOLATION_DEST,
    ]) {
        Went::InUse
    } else {
        Went::Never
    }
}

/// Hears of the one thing that is being deleted.
#[implement(IFileOperationProgressSink)]
struct Sink(Rc<RefCell<Option<Went>>>);

#[allow(non_snake_case)]
impl IFileOperationProgressSink_Impl for Sink_Impl {
    fn PreDeleteItem(&self, flags: u32, _item: Ref<IShellItem>) -> Result<()> {
        // Where there is no bin, or it does not fit in it, it would be gone for good.
        if flags & TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32 != 0 {
            return Ok(());
        }
        *self.0.borrow_mut() = Some(Went::Never);
        Err(E_ABORT.into())
    }
    fn PostDeleteItem(
        &self,
        _flags: u32,
        _item: Ref<IShellItem>,
        result: HRESULT,
        _binned: Ref<IShellItem>,
    ) -> Result<()> {
        self.0.borrow_mut().get_or_insert(went(result));
        Ok(())
    }

    fn StartOperations(&self) -> Result<()> {
        Ok(())
    }
    fn FinishOperations(&self, _: HRESULT) -> Result<()> {
        Ok(())
    }
    fn PreRenameItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR) -> Result<()> {
        Ok(())
    }
    fn PostRenameItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: &PCWSTR,
        _: HRESULT,
        _: Ref<IShellItem>,
    ) -> Result<()> {
        Ok(())
    }
    fn PreMoveItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: Ref<IShellItem>,
        _: &PCWSTR,
    ) -> Result<()> {
        Ok(())
    }
    fn PostMoveItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: Ref<IShellItem>,
        _: &PCWSTR,
        _: HRESULT,
        _: Ref<IShellItem>,
    ) -> Result<()> {
        Ok(())
    }
    fn PreCopyItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: Ref<IShellItem>,
        _: &PCWSTR,
    ) -> Result<()> {
        Ok(())
    }
    fn PostCopyItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: Ref<IShellItem>,
        _: &PCWSTR,
        _: HRESULT,
        _: Ref<IShellItem>,
    ) -> Result<()> {
        Ok(())
    }
    fn PreNewItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR) -> Result<()> {
        Ok(())
    }
    fn PostNewItem(
        &self,
        _: u32,
        _: Ref<IShellItem>,
        _: &PCWSTR,
        _: &PCWSTR,
        _: u32,
        _: HRESULT,
        _: Ref<IShellItem>,
    ) -> Result<()> {
        Ok(())
    }
    fn UpdateProgress(&self, _: u32, _: u32) -> Result<()> {
        Ok(())
    }
    fn ResetTimer(&self) -> Result<()> {
        Ok(())
    }
    fn PauseTimer(&self) -> Result<()> {
        Ok(())
    }
    fn ResumeTimer(&self) -> Result<()> {
        Ok(())
    }
}

/// The most the bin of this path's drive takes, in bytes. Windows deletes what is larger
/// for good, and says beforehand that it goes in the bin.
fn largest(path: &Path) -> Option<u64> {
    // Where a link is, not where it leads.
    let folder = wide(path.parent()?);
    let mut root = [0u16; 1024];
    let mut volume = [0u16; 64];
    // SAFETY: every text ends with a zero, and the buffers outlive the calls.
    unsafe {
        GetVolumePathNameW(PCWSTR(folder.as_ptr()), &mut root).ok()?;
        GetVolumeNameForVolumeMountPointW(PCWSTR(root.as_ptr()), &mut volume).ok()?;
    }
    let volume = String::from_utf16_lossy(&volume);
    let id = &volume[volume.find('{')?..=volume.find('}')?];
    let key = HSTRING::from(format!(
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume\{id}"
    ));
    let number = |name: PCWSTR| {
        let (mut value, mut size) = (0u32, 4u32);
        // SAFETY: the value is four bytes, as its type says.
        let read = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                &key,
                name,
                RRF_RT_REG_DWORD,
                None,
                Some((&raw mut value).cast()),
                Some(&mut size),
            )
        };
        read.is_ok().then_some(value)
    };
    if number(w!("NukeOnDelete")) == Some(1) {
        return Some(0);
    }
    if let Some(megabytes) = number(w!("MaxCapacity")) {
        return Some(u64::from(megabytes) << 20);
    }
    // Nothing was ever deleted here: Windows starts with at least a twentieth.
    let mut whole = 0;
    // SAFETY: as above.
    unsafe { GetDiskFreeSpaceExW(PCWSTR(root.as_ptr()), None, Some(&mut whole), None) }.ok()?;
    Some(whole / 20)
}

fn fits(path: &Path, cancel: &AtomicBool) -> bool {
    let Some(largest) = largest(path) else {
        // Not on a drive of this machine. Windows has no bin for those, and says so itself.
        return true;
    };
    let mut size = Totals::default();
    size.add(path, cancel);
    size.bytes + (size.files + size.folders) * 4096 <= largest
}

fn throw_away(path: &Path) -> Result<Went> {
    let heard = Rc::new(RefCell::new(None));
    let path = wide(path);
    // SAFETY: COM was started on this thread, and the path ends with a zero.
    let done = unsafe {
        let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(path.as_ptr()), None)?;
        let work: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL)?;
        work.SetOperationFlags(FOF_NO_UI | FOFX_RECYCLEONDELETE)?;
        work.DeleteItem(
            &item,
            &IFileOperationProgressSink::from(Sink(heard.clone())),
        )?;
        work.PerformOperations()
    };
    let heard = heard.borrow_mut().take();
    Ok(match (heard, done) {
        (Some(went), _) => went,
        // Nothing was even tried.
        (None, Err(error)) => went(error.code()),
        (None, Ok(())) => went(E_FAIL),
    })
}

/// Answers what could not go there, apart from what this user may not delete at all.
pub fn bin(
    paths: &[std::path::PathBuf],
    cancel: &AtomicBool,
    say: &(dyn Fn(Value) + Sync),
) -> std::result::Result<Value, Problem> {
    // SAFETY: undone below, on the same thread.
    let started = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
    let mut pace = Pace::new(cancel, say);
    pace.total.files = paths.len() as u64;
    let mut problems = Problems::default();
    let (mut never, mut denied) = (Vec::new(), Vec::new());
    let mut work = || -> std::result::Result<(), Problem> {
        for path in paths {
            pace.check()?;
            let there = !matches!(path.symlink_metadata(), Err(error) if error.kind() == ErrorKind::NotFound);
            let fits = there && fits(path, cancel);
            // A size that was not counted to the end says nothing.
            pace.check()?;
            let went = match (there, fits) {
                // Gone is gone.
                (false, _) => Went::Binned,
                (true, false) => Went::Never,
                (true, true) => throw_away(path).unwrap_or_else(|error| went(error.code())),
            };
            match went {
                Went::Binned => pace.more(1, 0)?,
                Went::Never => never.push(path),
                Went::Denied => denied.push(path),
                Went::InUse => {
                    problems.note(path, &Problem::failed("Another program is using it"));
                }
            }
        }
        Ok(())
    };
    let ended = work();
    if started {
        unsafe { CoUninitialize() };
    }
    ended?;
    let mut said = super::transfer::outcome(&pace, &problems);
    said["never"] = json!(never);
    said["denied"] = json!(denied);
    Ok(said)
}
