//! Small things every other Windows module needs.

use std::ffi::c_void;
use std::net::TcpStream;
use std::os::windows::io::AsRawSocket;
use std::time::Duration;

use windows::Win32::Foundation::{CloseHandle, HANDLE, LPARAM, WAIT_OBJECT_0, WPARAM};
use windows::Win32::Networking::WinSock::{
    FD_CLOSE, FD_READ, FD_WRITE, SOCKET, WSAEVENT, WSAEventSelect,
};
use windows::Win32::System::Console::{
    ATTACH_PARENT_PROCESS, AttachConsole, GetStdHandle, STD_OUTPUT_HANDLE,
};
use windows::Win32::System::Diagnostics::Debug::{
    SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SEM_NOOPENFILEERRORBOX, SetErrorMode,
};
use windows::Win32::System::LibraryLoader::{
    GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW, SetDefaultDllDirectories,
};
use windows::Win32::System::Threading::{
    BELOW_NORMAL_PRIORITY_CLASS, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, CreateEventW,
    CreateWaitableTimerExW, GetCurrentProcess, GetCurrentThreadId, SetEvent, SetPriorityClass,
    SetWaitableTimer, TIMER_ALL_ACCESS, TerminateProcess, WaitForMultipleObjects,
    WaitForSingleObject,
};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetMessageW, MSG, PM_NOREMOVE, PeekMessageW, PostThreadMessageW, WM_NULL,
};
use windows::core::{HSTRING, PCSTR, PCWSTR};

/// `what` went wrong and what Windows said about it, on one line.
pub fn failed(what: &str) -> impl FnOnce(windows::core::Error) -> String + use<'_> {
    move |error| format!("{what}: {} ({:#010x})", error.message(), error.code().0)
}

/// The first thing the program does: nothing of it may ever show on the screen, and
/// no library may come from a folder that a user can write to.
pub fn prepare() {
    unsafe {
        SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
        let _ = SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32);
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        // Windows shows the busy pointer for some seconds after a program with windows
        // starts, until it looks for its first message. So this one looks at once.
        let mut message = MSG::default();
        let _ = PeekMessageW(&mut message, None, 0, 0, PM_NOREMOVE);
        if PostThreadMessageW(GetCurrentThreadId(), WM_NULL, WPARAM(0), LPARAM(0)).is_ok() {
            let _ = GetMessageW(&mut message, None, 0, 0);
        }
        // Tried by hand in a console, it answers there.
        if GetStdHandle(STD_OUTPUT_HANDLE).map_or(true, |out| out.0.is_null()) {
            let _ = AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
}

/// The machine's real job is playing a show: that goes first.
pub fn step_back() {
    unsafe {
        let _ = SetPriorityClass(GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS);
    }
}

/// Be gone at once. Leaving politely would run the clean-up of every graphics driver
/// loaded, and one that hangs would leave a process behind.
pub fn leave() -> ! {
    super::timing::report();
    unsafe {
        let _ = TerminateProcess(GetCurrentProcess(), 0);
    }
    std::process::exit(0)
}

/// A function from a system library, looked up when it is needed: some editions of
/// Windows lack a few of them, and a program that names one outright does not start.
pub fn function(library: &str, name: &str) -> Option<unsafe extern "system" fn() -> isize> {
    let name = std::ffi::CString::new(name).ok()?;
    unsafe {
        let module =
            LoadLibraryExW(&HSTRING::from(library), None, LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
        GetProcAddress(module, PCSTR(name.as_ptr().cast()))
    }
}

/// Look up a system function and give it its type.
macro_rules! system_function {
    ($library:literal, $name:literal, $type:ty) => {
        $crate::win::system::function($library, $name)
            .map(|found| unsafe {
                std::mem::transmute::<unsafe extern "system" fn() -> isize, $type>(found)
            })
            .ok_or_else(|| format!("this Windows has no {}", $name))
    };
}
pub(crate) use system_function;

/// A handle that closes itself.
#[derive(Debug)]
pub struct Owned(pub HANDLE);

// A handle is a number that belongs to the whole process.
unsafe impl Send for Owned {}
unsafe impl Sync for Owned {}

impl Owned {
    pub fn raw(&self) -> *mut c_void {
        self.0.0
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

/// Wakes one waiting thread. `sticky` ones stay set.
#[derive(Debug)]
pub struct Event(Owned);

impl Event {
    pub fn new(sticky: bool) -> Event {
        // Fails only when the machine is out of handles, and then nothing else works.
        let event = unsafe { CreateEventW(None, sticky, false, PCWSTR::null()) };
        Event(Owned(event.expect("no event")))
    }

    pub fn set(&self) {
        unsafe {
            let _ = SetEvent(self.0.0);
        }
    }

    pub fn wait(&self, longest: Duration) -> bool {
        wait(self.0.0, Some(longest))
    }

    pub fn handle(&self) -> HANDLE {
        self.0.0
    }
}

impl Default for Event {
    /// One that is over once somebody has been woken.
    fn default() -> Event {
        Event::new(false)
    }
}

/// Says when a socket has something to say or has room again.
pub struct Watch(Event);

impl Watch {
    /// Also makes the socket non-blocking.
    pub fn new(socket: &TcpStream) -> Option<Watch> {
        let ready = Event::default();
        let raw = SOCKET(socket.as_raw_socket() as usize);
        let events = (FD_READ | FD_WRITE | FD_CLOSE) as i32;
        let event = WSAEVENT(ready.handle().0 as isize);
        (unsafe { WSAEventSelect(raw, Some(event), events) } == 0).then_some(Watch(ready))
    }

    /// False when the time is up. Windows says by itself when a full socket has room.
    pub fn wait(&self, or: Option<&Event>, _full: bool, longest: Duration) -> bool {
        let mut handles = vec![self.0.handle()];
        handles.extend(or.map(Event::handle));
        wait_any(&handles, Some(longest)).is_some()
    }
}

/// Waits to the millisecond. Any other wait ends with the next tick of Windows' clock,
/// up to 16 ms late, which is half a frame. Making that clock faster would do as well,
/// but for every program on the machine.
pub struct Alarm(Option<Owned>);

impl Alarm {
    pub fn new() -> Alarm {
        // Missing before Windows 10 1803: then it is the ordinary wait.
        let timer = unsafe {
            CreateWaitableTimerExW(
                None,
                PCWSTR::null(),
                CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                TIMER_ALL_ACCESS.0,
            )
        };
        Alarm(timer.ok().map(Owned))
    }

    /// True once the event is set, false when the time is up.
    pub fn wait(&self, event: &Event, longest: Duration) -> bool {
        // Below zero: from now on, in 100 ns.
        let due = -(longest.as_nanos().div_ceil(100) as i64);
        match &self.0 {
            Some(timer)
                if unsafe { SetWaitableTimer(timer.0, &due, 0, None, None, false) }.is_ok() =>
            {
                wait_any(&[event.0.0, timer.0], None) == Some(0)
            }
            _ => event.wait(longest),
        }
    }
}

fn millis(longest: Option<Duration>) -> u32 {
    // Rounded up: a wait of 0.4 ms must not become a busy loop.
    longest.map_or(u32::MAX, |time| {
        time.as_micros()
            .div_ceil(1000)
            .min(u128::from(u32::MAX - 1)) as u32
    })
}

/// True once the handle is signalled, false when the time is up.
pub fn wait(handle: HANDLE, longest: Option<Duration>) -> bool {
    unsafe { WaitForSingleObject(handle, millis(longest)) == WAIT_OBJECT_0 }
}

/// Which of the handles is signalled first.
pub fn wait_any(handles: &[HANDLE], longest: Option<Duration>) -> Option<usize> {
    let result = unsafe { WaitForMultipleObjects(handles, false, millis(longest)) };
    let index = result.0.wrapping_sub(WAIT_OBJECT_0.0) as usize;
    (index < handles.len()).then_some(index)
}
