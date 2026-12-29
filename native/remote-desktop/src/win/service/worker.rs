//! The process that does the work: the same program, as the system account, in the
//! session of whoever is at the machine. Only there can it see their screen.

use std::fs::File;
use std::os::windows::io::FromRawHandle;
use std::time::Duration;

use windows::Win32::Foundation::{HANDLE, HANDLE_FLAG_INHERIT, HANDLE_FLAGS, SetHandleInformation};
use windows::Win32::Security::{
    DuplicateTokenEx, SECURITY_ATTRIBUTES, SecurityImpersonation, SetTokenInformation,
    TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE,
    TOKEN_QUERY, TokenPrimary, TokenSessionId,
};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject,
};
use windows::Win32::System::Pipes::CreatePipe;
use windows::Win32::System::Threading::{
    CREATE_NO_WINDOW, CREATE_SUSPENDED, CreateProcessAsUserW, DeleteProcThreadAttributeList,
    EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess, InitializeProcThreadAttributeList,
    LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcessToken, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROCESS_INFORMATION, ResumeThread, STARTF_FORCEOFFFEEDBACK, STARTF_USESTDHANDLES,
    STARTUPINFOEXW, STARTUPINFOW, TerminateProcess, UpdateProcThreadAttribute,
};
use windows::core::{HSTRING, PCWSTR, PWSTR};

use crate::win::system::{Owned, failed, wait};

pub struct Worker {
    pub process: Owned,
    pub input: File,
    pub output: File,
    pub errors: File,
    /// Ends the process with the service, whatever happens to either.
    _job: Owned,
}

impl Worker {
    /// Give it a moment to leave by itself.
    pub fn end(&self, patience: Duration) {
        if !wait(self.process.0, Some(patience)) {
            unsafe {
                let _ = TerminateProcess(self.process.0, 1);
            }
            wait(self.process.0, Some(patience));
        }
    }
}

/// Our end, and the end the worker gets.
fn channel(worker_reads: bool) -> Result<(File, Owned), String> {
    let (mut read, mut write) = (HANDLE::default(), HANDLE::default());
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        bInheritHandle: true.into(),
        ..Default::default()
    };
    unsafe { CreatePipe(&mut read, &mut write, Some(&attributes), 0) }
        .map_err(failed("no pipe for the worker"))?;
    let (ours, theirs) = if worker_reads {
        (write, read)
    } else {
        (read, write)
    };
    unsafe {
        let ours = File::from_raw_handle(ours.0);
        let theirs = Owned(theirs);
        SetHandleInformation(
            HANDLE(std::os::windows::io::AsRawHandle::as_raw_handle(&ours)),
            HANDLE_FLAG_INHERIT.0,
            HANDLE_FLAGS(0),
        )
        .map_err(failed("no pipe for the worker"))?;
        Ok((ours, theirs))
    }
}

/// The service's own identity, moved into another session.
fn token(session: u32) -> Result<Owned, String> {
    let what = "the service cannot work in this session";
    unsafe {
        let mut own = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_DUPLICATE | TOKEN_QUERY, &mut own)
            .map_err(failed(what))?;
        let own = Owned(own);
        let mut copy = HANDLE::default();
        let access = TOKEN_ASSIGN_PRIMARY
            | TOKEN_DUPLICATE
            | TOKEN_QUERY
            | TOKEN_ADJUST_DEFAULT
            | TOKEN_ADJUST_SESSIONID;
        DuplicateTokenEx(
            own.0,
            access,
            None,
            SecurityImpersonation,
            TokenPrimary,
            &mut copy,
        )
        .map_err(failed(what))?;
        let copy = Owned(copy);
        SetTokenInformation(copy.0, TokenSessionId, (&raw const session).cast(), 4)
            .map_err(failed(what))?;
        Ok(copy)
    }
}

fn job() -> Result<Owned, String> {
    let what = "the worker cannot be tied to the service";
    unsafe {
        let job = Owned(CreateJobObjectW(None, PCWSTR::null()).map_err(failed(what))?);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        )
        .map_err(failed(what))?;
        Ok(job)
    }
}

/// The list of handles a new process inherits: these, and no other.
struct HandleList {
    memory: Vec<usize>,
    handles: Vec<HANDLE>,
}

impl HandleList {
    fn new(handles: Vec<HANDLE>) -> Result<HandleList, String> {
        let what = "the worker cannot be given its pipes";
        let mut size = 0;
        unsafe {
            // The first call only says how much it needs.
            let _ = InitializeProcThreadAttributeList(None, 1, None, &mut size);
            let mut list = HandleList {
                memory: vec![0; size.div_ceil(size_of::<usize>())],
                handles,
            };
            InitializeProcThreadAttributeList(Some(list.raw()), 1, None, &mut size)
                .map_err(failed(what))?;
            UpdateProcThreadAttribute(
                list.raw(),
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                Some(list.handles.as_ptr().cast()),
                size_of_val(&list.handles[..]),
                None,
                None,
            )
            .map_err(failed(what))?;
            Ok(list)
        }
    }

    fn raw(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        LPPROC_THREAD_ATTRIBUTE_LIST(self.memory.as_mut_ptr().cast())
    }
}

impl Drop for HandleList {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.raw()) }
    }
}

pub fn start(session: u32) -> Result<Worker, String> {
    let program = std::env::current_exe().map_err(|error| error.to_string())?;
    let token = token(session)?;
    let job = job()?;
    let (input, their_input) = channel(true)?;
    let (output, their_output) = channel(false)?;
    let (errors, their_errors) = channel(false)?;
    let mut list = HandleList::new(vec![their_input.0, their_output.0, their_errors.0])?;

    let mut desktop: Vec<u16> = r"winsta0\default".encode_utf16().chain([0]).collect();
    let startup = STARTUPINFOEXW {
        StartupInfo: STARTUPINFOW {
            cb: size_of::<STARTUPINFOEXW>() as u32,
            lpDesktop: PWSTR(desktop.as_mut_ptr()),
            dwFlags: STARTF_USESTDHANDLES | STARTF_FORCEOFFFEEDBACK,
            hStdInput: their_input.0,
            hStdOutput: their_output.0,
            hStdError: their_errors.0,
            ..Default::default()
        },
        lpAttributeList: list.raw(),
    };
    let command = format!("\"{}\" service worker", program.display());
    let mut command: Vec<u16> = command.encode_utf16().chain([0]).collect();
    let mut started = PROCESS_INFORMATION::default();
    unsafe {
        CreateProcessAsUserW(
            Some(token.0),
            &HSTRING::from(program.as_os_str()),
            Some(PWSTR(command.as_mut_ptr())),
            None,
            None,
            true,
            CREATE_NO_WINDOW | CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT,
            // The service's own surroundings, never the user's.
            None,
            // A folder that nobody but administrators can write to.
            &HSTRING::from(program.parent().unwrap_or(&program).as_os_str()),
            &startup.StartupInfo,
            &mut started,
        )
        .map_err(failed("the worker does not start"))?;
        let process = Owned(started.hProcess);
        let thread = Owned(started.hThread);
        if let Err(error) = AssignProcessToJobObject(job.0, process.0) {
            let _ = TerminateProcess(process.0, 1);
            return Err(failed("the worker cannot be tied to the service")(error));
        }
        ResumeThread(thread.0);
        Ok(Worker {
            process,
            input,
            output,
            errors,
            _job: job,
        })
    }
}
