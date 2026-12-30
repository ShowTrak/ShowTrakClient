//! Where the time goes in a session, for whoever makes it quicker. Only in a build with
//! `--features timing`: the program that is shipped has none of it.
//!
//! The first seconds are left out. The rest is one line of JSON on standard error when
//! the session ends: the stages of a frame in microseconds, and what it cost in all.

#[cfg(feature = "timing")]
pub use real::*;

#[cfg(not(feature = "timing"))]
pub use nothing::*;

#[cfg(not(feature = "timing"))]
mod nothing {
    pub struct Span;
    pub fn span(_stage: &'static str) -> Span {
        Span
    }
    pub fn presented(_at: i64) {}
    pub fn queued(_bytes: usize) {}
    pub fn sent() {}
    pub fn report() {}
}

#[cfg(feature = "timing")]
mod real {
    use std::collections::{BTreeMap, VecDeque};
    use std::sync::{Mutex, MutexGuard, OnceLock};
    use std::time::{Duration, Instant};

    use serde_json::json;
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
    use windows::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows::Win32::System::SystemInformation::GetSystemTimePreciseAsFileTime;
    use windows::Win32::System::Threading::{
        GetCurrentProcess, GetProcessHandleCount, GetProcessTimes,
    };
    use windows::Win32::System::WindowsProgramming::QueryProcessCycleTime;

    const WARM_UP: Duration = Duration::from_secs(3);

    struct Log {
        opened: Instant,
        /// When the warm-up was over, the processor's clock and what was used by then.
        from: Option<(Instant, u64, u64)>,
        stages: BTreeMap<&'static str, Vec<f64>>,
        bytes: usize,
        /// When Windows showed the picture of the last capture; 0 for a repeated one.
        presented: i64,
        waiting: VecDeque<i64>,
        first_sent: Option<f64>,
    }

    fn log() -> MutexGuard<'static, Log> {
        static LOG: OnceLock<Mutex<Log>> = OnceLock::new();
        LOG.get_or_init(|| {
            // On a still screen nothing else would notice that the warm-up is over.
            std::thread::spawn(|| {
                std::thread::sleep(WARM_UP);
                log().warm();
            });
            Mutex::new(Log {
                opened: Instant::now(),
                from: None,
                stages: BTreeMap::new(),
                bytes: 0,
                presented: 0,
                waiting: VecDeque::new(),
                first_sent: None,
            })
        })
        .lock()
        .unwrap_or_else(|held| held.into_inner())
    }

    impl Log {
        fn warm(&mut self) -> bool {
            if self.from.is_none() && self.opened.elapsed() >= WARM_UP {
                self.from = Some((Instant::now(), clock(), cycles()));
            }
            self.from.is_some()
        }

        fn add(&mut self, stage: &'static str, micros: f64) {
            if self.warm() {
                self.stages.entry(stage).or_default().push(micros);
            }
        }
    }

    fn ticks(time: FILETIME) -> u64 {
        u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime)
    }

    /// What the whole process used so far. Windows counts its processor time in ticks
    /// of 16 ms, which says little about work that is done in a few.
    fn cycles() -> u64 {
        let mut used = 0;
        unsafe {
            let _ = QueryProcessCycleTime(GetCurrentProcess(), &mut used);
        }
        used
    }

    fn clock() -> u64 {
        unsafe { std::arch::x86_64::_rdtsc() }
    }

    /// When the process was started, in 100 ns.
    fn started() -> u64 {
        let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
        unsafe {
            let own = GetCurrentProcess();
            let _ = GetProcessTimes(own, &mut created, &mut exited, &mut kernel, &mut user);
        }
        ticks(created)
    }

    fn since(at: i64) -> f64 {
        let (mut now, mut second) = (0, 1);
        unsafe {
            let _ = QueryPerformanceCounter(&mut now);
            let _ = QueryPerformanceFrequency(&mut second);
        }
        (now - at) as f64 * 1e6 / second as f64
    }

    pub struct Span(&'static str, Instant);

    pub fn span(stage: &'static str) -> Span {
        Span(stage, Instant::now())
    }

    impl Drop for Span {
        fn drop(&mut self) {
            log().add(self.0, self.1.elapsed().as_secs_f64() * 1e6);
        }
    }

    /// A picture was captured that Windows showed then. 0: an old one, once more.
    pub fn presented(at: i64) {
        let mut log = log();
        log.presented = at;
        if at != 0 {
            log.add("change to captured", since(at));
        }
    }

    pub fn queued(bytes: usize) {
        let mut log = log();
        let at = std::mem::take(&mut log.presented);
        log.waiting.push_back(at);
        if log.warm() {
            log.bytes += bytes;
        }
    }

    pub fn sent() {
        let mut log = log();
        if let Some(at) = log.waiting.pop_front().filter(|at| *at != 0) {
            log.add("change to sent", since(at));
        }
        if log.first_sent.is_none() {
            let now = ticks(unsafe { GetSystemTimePreciseAsFileTime() });
            log.first_sent = Some((now - started()) as f64 / 1e4);
        }
    }

    pub fn report() {
        let mut log = log();
        let (share, seconds) = log.from.map_or((0.0, 0.0), |(at, clock_then, before)| {
            let share = (cycles() - before) as f64 / (clock() - clock_then) as f64;
            (share, at.elapsed().as_secs_f64())
        });
        let mut memory = PROCESS_MEMORY_COUNTERS_EX::default();
        let mut handles = 0;
        unsafe {
            let own = GetCurrentProcess();
            let size = size_of_val(&memory) as u32;
            let counters: *mut PROCESS_MEMORY_COUNTERS = (&raw mut memory).cast();
            let _ = GetProcessMemoryInfo(own, counters, size);
            let _ = GetProcessHandleCount(own, &mut handles);
        }
        let stages: serde_json::Map<String, serde_json::Value> = std::mem::take(&mut log.stages)
            .into_iter()
            .map(|(stage, mut times)| {
                times.sort_by(f64::total_cmp);
                let at = |share: f64| times[((times.len() - 1) as f64 * share) as usize].round();
                let all = times.iter().sum::<f64>() / 1000.0;
                let line = json!({
                    "n": times.len(), "median": at(0.5), "p95": at(0.95), "totalMs": all.round(),
                });
                (stage.to_owned(), line)
            })
            .collect();
        eprintln!(
            "timing {}",
            json!({
                "seconds": seconds, "cpuPercent": share * 100.0,
                "kbits": log.bytes as f64 * 0.008 / seconds.max(0.001),
                "firstFrameMs": log.first_sent, "privateMb": memory.PrivateUsage as f64 / 1e6,
                "peakMb": memory.PeakWorkingSetSize as f64 / 1e6, "handles": handles,
                "stages": stages,
            })
        );
    }
}
