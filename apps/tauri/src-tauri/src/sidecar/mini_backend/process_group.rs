#[cfg(any(unix, test))]
pub(crate) mod unix_core {
    use std::{
        sync::{Arc, Mutex},
        time::{Duration, Instant},
    };

    /// Grace period between SIGTERM and SIGKILL when shutting down an isolated
    /// POSIX sidecar process group.
    pub(crate) const UNIX_TERMINATE_GRACE: Duration = Duration::from_secs(2);

    /// Poll interval while waiting for an isolated POSIX process group to exit.
    const UNIX_TERMINATE_POLL_INTERVAL: Duration = Duration::from_millis(25);

    /// Brief settle window after SIGKILL so the kernel finishes reaping signals.
    pub(crate) const UNIX_KILL_SETTLE_TIMEOUT: Duration = Duration::from_millis(500);

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) struct ProcessIdentity {
        pub(crate) ppid: u32,
        /// Monotonic/OS process creation timestamp: `(starttime_ticks, 0)` on Linux
        /// `/proc/<pid>/stat` field 22; `(pbi_start_tvsec, pbi_start_tvusec)` on macOS.
        pub(crate) start_time: (u64, u64),
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) enum ProcessLookup {
        /// Process exists and its parent PID + start time were read.
        Found(ProcessIdentity),
        /// Process does not exist (ESRCH / ENOENT).
        NotFound,
        /// Process may exist (e.g. EPERM / unreadable), so identity is unproven.
        Inaccessible,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) enum UnixPgidCheck {
        /// Confirmed isolated process group leader directly owned by this app generation.
        OwnedIsolated { pgid: i32, start_time: (u64, u64) },
        /// Candidate PID is invalid (<= 1 or overflows i32).
        InvalidPid,
        /// Candidate PID matches this app process or its process group.
        MatchesAppProcessOrGroup,
        /// Candidate is not a direct child of this app (foreign or recycled PID).
        NotOwnedChild { observed: ProcessLookup },
        /// Candidate PID belongs to another child started at a different timestamp (PID reuse).
        StartTimeMismatch {
            expected: (u64, u64),
            observed: (u64, u64),
        },
        /// Candidate is owned, but has not isolated into its own PGID yet.
        NotIsolatedGroupLeader { observed_pgid: Option<i32> },
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) enum SignalOutcome {
        /// Signal delivered (or probe confirmed at least one process in the group).
        Delivered,
        /// No process exists in the target process group (ESRCH).
        NoSuchProcess,
        /// Kernel rejected the signal with a non-ESRCH errno.
        Error(i32),
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) enum TerminateGroupOutcome {
        /// Already terminated earlier (idempotent no-op).
        AlreadyTerminated,
        /// Refused to signal because no owned isolated process group was proven.
        RefusedUnverified,
        /// Refused to signal because PID ownership check detected reuse or an inaccessible owner.
        RefusedRecycledPid,
        /// Process group exited cleanly after SIGTERM (or had already exited).
        ExitedGracefully,
        /// Process group survived the grace period and was escalated to SIGKILL.
        EscalatedToSigkill { settled: bool },
        /// Initial SIGTERM failed with a non-ESRCH errno.
        SignalFailed(i32),
    }

    pub(crate) fn verify_unix_pgid_ownership(
        candidate_pid: u32,
        app_pid: u32,
        app_pgid: i32,
        expected_start_time: Option<(u64, u64)>,
        observed_process: ProcessLookup,
        observed_pgid: Option<i32>,
    ) -> UnixPgidCheck {
        let Ok(pid_i32) = i32::try_from(candidate_pid) else {
            return UnixPgidCheck::InvalidPid;
        };
        if pid_i32 <= 1 {
            return UnixPgidCheck::InvalidPid;
        }
        if candidate_pid == app_pid || pid_i32 == app_pgid {
            return UnixPgidCheck::MatchesAppProcessOrGroup;
        }
        let identity = match observed_process {
            ProcessLookup::Found(id) if id.ppid == app_pid => id,
            other => return UnixPgidCheck::NotOwnedChild { observed: other },
        };
        if let Some(expected) = expected_start_time
            && expected != identity.start_time
        {
            return UnixPgidCheck::StartTimeMismatch {
                expected,
                observed: identity.start_time,
            };
        }
        match observed_pgid {
            Some(pgid) if pgid == pid_i32 && pgid != app_pgid && pgid > 1 => {
                UnixPgidCheck::OwnedIsolated {
                    pgid,
                    start_time: identity.start_time,
                }
            }
            other => UnixPgidCheck::NotIsolatedGroupLeader {
                observed_pgid: other,
            },
        }
    }

    #[cfg(any(target_os = "linux", test))]
    pub(crate) fn parse_linux_proc_stat_identity(stat_content: &str) -> Option<ProcessIdentity> {
        let close_paren = stat_content.rfind(')')?;
        let after_comm = stat_content.get(close_paren + 1..)?.trim_start();
        // Fields after `)`: 0=state(3), 1=ppid(4), ..., 19=starttime(22).
        let mut fields = after_comm.split_whitespace();
        let _state = fields.next()?;
        let ppid = fields.next()?.parse::<u32>().ok().filter(|v| *v > 0)?;
        let starttime = fields.nth(17)?.parse::<u64>().ok()?;
        Some(ProcessIdentity {
            ppid,
            start_time: (starttime, 0),
        })
    }

    pub(crate) trait UnixProcessOps {
        fn current_pid(&self) -> u32;
        fn current_pgid(&self) -> i32;
        fn try_setpgid_self_leader(&self, pid: i32);
        fn getpgid(&self, pid: i32) -> Option<i32>;
        fn process_lookup(&self, pid: u32) -> ProcessLookup;
        fn signal_group_term(&self, pgid: i32) -> SignalOutcome;
        fn signal_group_kill(&self, pgid: i32) -> SignalOutcome;
        fn probe_group_alive(&self, pgid: i32) -> SignalOutcome;
        fn sleep(&self, duration: Duration);
    }

    #[derive(Debug)]
    struct UnixGroupInner {
        child_pid: Option<u32>,
        app_pid: u32,
        app_pgid: i32,
        expected_start_time: Option<(u64, u64)>,
        identity_failed: bool,
        verified_pgid: Option<i32>,
        terminated: bool,
    }

    #[derive(Debug, Clone)]
    pub(crate) struct UnixProcessGroupCore {
        inner: Arc<Mutex<UnixGroupInner>>,
    }

    impl UnixProcessGroupCore {
        pub(crate) fn new(app_pid: u32, app_pgid: i32) -> Self {
            Self {
                inner: Arc::new(Mutex::new(UnixGroupInner {
                    child_pid: None,
                    app_pid,
                    app_pgid,
                    expected_start_time: None,
                    identity_failed: false,
                    verified_pgid: None,
                    terminated: false,
                })),
            }
        }

        pub(crate) fn assign_pid(
            &self,
            pid: u32,
            ops: &impl UnixProcessOps,
        ) -> Result<(), String> {
            let Ok(pid_i32) = i32::try_from(pid) else {
                return Err(format!("invalid Unix sidecar pid {pid}: overflows pid_t"));
            };
            if pid_i32 <= 1 {
                return Err(format!("refusing to track non-process Unix pid {pid}"));
            }
            let app_pid = {
                let mut guard = self
                    .inner
                    .lock()
                    .map_err(|_| "sidecar process group state lock poisoned".to_string())?;
                if pid == guard.app_pid || pid_i32 == guard.app_pgid {
                    return Err(format!(
                        "refusing to track pid {pid} matching app pid/pgid ({}/{})",
                        guard.app_pid, guard.app_pgid
                    ));
                }
                guard.child_pid = Some(pid);
                guard.expected_start_time = None;
                guard.identity_failed = false;
                guard.verified_pgid = None;
                guard.terminated = false;
                guard.app_pid
            };
            // Capture the generation's process start time immediately at spawn. If initial
            // identity capture fails, latch `identity_failed` irreversibly so no later call
            // can adopt a recycled PID as the original generation.
            match ops.process_lookup(pid) {
                ProcessLookup::Found(identity) if identity.ppid == app_pid => {
                    let mut guard = self
                        .inner
                        .lock()
                        .map_err(|_| "sidecar process group state lock poisoned".to_string())?;
                    if guard.child_pid == Some(pid) {
                        guard.expected_start_time = Some(identity.start_time);
                    }
                }
                other => {
                    if let Ok(mut guard) = self.inner.lock()
                        && guard.child_pid == Some(pid)
                    {
                        guard.identity_failed = true;
                        guard.expected_start_time = None;
                        guard.verified_pgid = None;
                    }
                    return Err(format!(
                        "failed to verify initial Unix identity for pid {pid} (expected ppid {app_pid}, observed {other:?})"
                    ));
                }
            }
            ops.try_setpgid_self_leader(pid_i32);
            let _ = self.confirm_isolation(ops);
            Ok(())
        }

        pub(crate) fn confirm_isolation(&self, ops: &impl UnixProcessOps) -> bool {
            let (pid, app_pid, app_pgid, expected_start_time) = match self.inner.lock() {
                Ok(guard) => {
                    if guard.terminated || guard.identity_failed {
                        return false;
                    }
                    if guard.verified_pgid.is_some() && guard.expected_start_time.is_some() {
                        return true;
                    }
                    let (Some(pid), Some(start_time)) =
                        (guard.child_pid, guard.expected_start_time)
                    else {
                        return false;
                    };
                    (pid, guard.app_pid, guard.app_pgid, start_time)
                }
                Err(_) => {
                    log::warn!("mini-backend: process group state lock poisoned during confirm");
                    return false;
                }
            };

            let process = ops.process_lookup(pid);
            let observed_pgid = i32::try_from(pid).ok().and_then(|p| ops.getpgid(p));
            match verify_unix_pgid_ownership(
                pid,
                app_pid,
                app_pgid,
                Some(expected_start_time),
                process,
                observed_pgid,
            ) {
                UnixPgidCheck::OwnedIsolated { pgid, start_time } => match self.inner.lock() {
                    Ok(mut guard) => {
                        if !guard.terminated
                            && !guard.identity_failed
                            && guard.child_pid == Some(pid)
                            && guard.expected_start_time == Some(start_time)
                        {
                            guard.verified_pgid = Some(pgid);
                            true
                        } else {
                            false
                        }
                    }
                    Err(_) => {
                        log::warn!(
                            "mini-backend: process group state lock poisoned while recording pgid {pgid}"
                        );
                        false
                    }
                },
                UnixPgidCheck::InvalidPid => {
                    log::warn!("mini-backend: rejected invalid candidate pid {pid}");
                    false
                }
                UnixPgidCheck::MatchesAppProcessOrGroup => {
                    log::warn!(
                        "mini-backend: refused to isolate candidate pid {pid} matching app pid/pgid ({app_pid}/{app_pgid})"
                    );
                    false
                }
                UnixPgidCheck::NotOwnedChild { observed } => {
                    log::debug!(
                        "mini-backend: candidate pid {pid} is not owned by app pid {app_pid} (observed: {observed:?})"
                    );
                    false
                }
                UnixPgidCheck::StartTimeMismatch { expected, observed } => {
                    log::warn!(
                        "mini-backend: candidate pid {pid} start time changed ({expected:?} -> {observed:?}); refusing recycled pid"
                    );
                    false
                }
                UnixPgidCheck::NotIsolatedGroupLeader { observed_pgid } => {
                    log::debug!(
                        "mini-backend: child pid {pid} has not isolated into its own process group yet (observed pgid: {observed_pgid:?}, app pgid: {app_pgid})"
                    );
                    false
                }
            }
        }

        fn revalidate_pgid_ownership(
            ops: &impl UnixProcessOps,
            pgid: i32,
            pgid_u32: u32,
            expected_start_time: (u64, u64),
            app_pid: u32,
            app_pgid: i32,
        ) -> Result<(), TerminateGroupOutcome> {
            match ops.process_lookup(pgid_u32) {
                ProcessLookup::Found(identity) => {
                    if identity.ppid != app_pid || identity.start_time != expected_start_time {
                        return Err(TerminateGroupOutcome::RefusedRecycledPid);
                    }
                    match ops.getpgid(pgid) {
                        Some(observed_pgid)
                            if observed_pgid == pgid && observed_pgid != app_pgid =>
                        {
                            Ok(())
                        }
                        None | Some(_) => Err(TerminateGroupOutcome::RefusedUnverified),
                    }
                }
                ProcessLookup::NotFound => {
                    // The leader child has already exited and been reaped; any surviving process
                    // in PGID `pgid` is an orphaned descendant of this generation.
                    Ok(())
                }
                ProcessLookup::Inaccessible => Err(TerminateGroupOutcome::RefusedRecycledPid),
            }
        }

        pub(crate) fn terminate_with_grace(
            &self,
            ops: &impl UnixProcessOps,
            grace: Duration,
            settle_timeout: Duration,
        ) -> TerminateGroupOutcome {
            let needs_confirm = match self.inner.lock() {
                Ok(mut guard) => {
                    if guard.terminated {
                        return TerminateGroupOutcome::AlreadyTerminated;
                    }
                    if guard.identity_failed {
                        guard.terminated = true;
                        return TerminateGroupOutcome::RefusedUnverified;
                    }
                    guard.verified_pgid.is_none()
                        && guard.child_pid.is_some()
                        && guard.expected_start_time.is_some()
                }
                Err(_) => {
                    log::warn!("mini-backend: process group state lock poisoned during terminate");
                    return TerminateGroupOutcome::RefusedUnverified;
                }
            };

            if needs_confirm {
                let _ = self.confirm_isolation(ops);
            }

            let (pgid, expected_start_time, app_pid, app_pgid) = match self.inner.lock() {
                Ok(mut guard) => {
                    if guard.terminated {
                        return TerminateGroupOutcome::AlreadyTerminated;
                    }
                    guard.terminated = true;
                    if guard.identity_failed {
                        return TerminateGroupOutcome::RefusedUnverified;
                    }
                    let (Some(pgid), Some(start_time)) =
                        (guard.verified_pgid, guard.expected_start_time)
                    else {
                        return TerminateGroupOutcome::RefusedUnverified;
                    };
                    (pgid, start_time, guard.app_pid, guard.app_pgid)
                }
                Err(_) => {
                    log::warn!("mini-backend: process group state lock poisoned before signal");
                    return TerminateGroupOutcome::RefusedUnverified;
                }
            };

            let Ok(pgid_u32) = u32::try_from(pgid) else {
                return TerminateGroupOutcome::RefusedUnverified;
            };
            if pgid <= 1 || pgid == app_pgid || pgid_u32 == app_pid {
                return TerminateGroupOutcome::RefusedUnverified;
            }

            if let Err(refused) = Self::revalidate_pgid_ownership(
                ops,
                pgid,
                pgid_u32,
                expected_start_time,
                app_pid,
                app_pgid,
            ) {
                return refused;
            }

            match ops.signal_group_term(pgid) {
                SignalOutcome::NoSuchProcess => return TerminateGroupOutcome::ExitedGracefully,
                SignalOutcome::Error(err) => return TerminateGroupOutcome::SignalFailed(err),
                SignalOutcome::Delivered => {}
            }

            let grace_deadline = Instant::now() + grace;
            loop {
                if ops.probe_group_alive(pgid) == SignalOutcome::NoSuchProcess {
                    return TerminateGroupOutcome::ExitedGracefully;
                }
                let remaining = grace_deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                ops.sleep(remaining.min(UNIX_TERMINATE_POLL_INTERVAL));
            }

            // Re-verify full generation ownership immediately before escalating to SIGKILL
            // so a PID/PGID recycled during the grace period is never signaled.
            if let Err(refused) = Self::revalidate_pgid_ownership(
                ops,
                pgid,
                pgid_u32,
                expected_start_time,
                app_pid,
                app_pgid,
            ) {
                return refused;
            }

            match ops.signal_group_kill(pgid) {
                SignalOutcome::NoSuchProcess => return TerminateGroupOutcome::ExitedGracefully,
                SignalOutcome::Error(_) => {
                    return TerminateGroupOutcome::EscalatedToSigkill { settled: false };
                }
                SignalOutcome::Delivered => {}
            }

            let settle_deadline = Instant::now() + settle_timeout;
            loop {
                if ops.probe_group_alive(pgid) == SignalOutcome::NoSuchProcess {
                    return TerminateGroupOutcome::EscalatedToSigkill { settled: true };
                }
                let remaining = settle_deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return TerminateGroupOutcome::EscalatedToSigkill { settled: false };
                }
                ops.sleep(remaining.min(UNIX_TERMINATE_POLL_INTERVAL));
            }
        }
    }
}

#[cfg(windows)]
mod platform {
    use std::{mem::size_of, ptr};

    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, HANDLE},
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
                SetInformationJobObject, TerminateJobObject,
            },
            Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE},
        },
    };

    #[derive(Debug, Clone, Copy)]
    pub(crate) struct SidecarGroupHandle;

    impl SidecarGroupHandle {
        pub(crate) fn confirm_isolation(&self) -> bool {
            false
        }
    }

    #[derive(Debug)]
    pub(crate) struct SidecarJobObject(HANDLE);

    // SAFETY: `SidecarJobObject` owns the Win32 kernel handle exclusively and
    // closes it on drop, so transferring it between threads is sound.
    unsafe impl Send for SidecarJobObject {}
    // SAFETY: Win32 job handles synchronize kernel operations safely under the
    // surrounding mutex.
    unsafe impl Sync for SidecarJobObject {}

    struct ProcessHandle(HANDLE);

    impl Drop for ProcessHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was opened with `OpenProcess` and is closed once.
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    impl SidecarJobObject {
        pub(crate) fn create() -> Result<Self, String> {
            // SAFETY: null security attributes and null name create an anonymous job object.
            let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
            if handle.is_null() {
                // SAFETY: `GetLastError` reads the calling thread's last-error code.
                let code = unsafe { GetLastError() };
                return Err(format!("CreateJobObjectW failed with Win32 error {code}"));
            }
            let job = Self(handle);

            // SAFETY: `JOBOBJECT_EXTENDED_LIMIT_INFORMATION` is a plain Win32 struct.
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            // SAFETY: `job.0` is valid and `info` matches `JobObjectExtendedLimitInformation`.
            let ok = unsafe {
                SetInformationJobObject(
                    job.0,
                    JobObjectExtendedLimitInformation,
                    (&raw const info).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if ok == 0 {
                // SAFETY: `GetLastError` reads the calling thread's last-error code.
                let code = unsafe { GetLastError() };
                return Err(format!(
                    "SetInformationJobObject failed with Win32 error {code}"
                ));
            }
            Ok(job)
        }

        pub(crate) fn assign_pid(&self, pid: u32) -> Result<(), String> {
            // SAFETY: opens the spawned child PID with rights required by `AssignProcessToJobObject`.
            let raw_proc = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) };
            if raw_proc.is_null() {
                // SAFETY: `GetLastError` reads the calling thread's last-error code.
                let code = unsafe { GetLastError() };
                return Err(format!("OpenProcess({pid}) failed with Win32 error {code}"));
            }
            let proc = ProcessHandle(raw_proc);

            // SAFETY: `self.0` is a valid job handle and `proc.0` is a live process handle.
            let assigned = unsafe { AssignProcessToJobObject(self.0, proc.0) };
            if assigned == 0 {
                // SAFETY: `GetLastError` reads the calling thread's last-error code.
                let code = unsafe { GetLastError() };
                return Err(format!(
                    "AssignProcessToJobObject({pid}) failed with Win32 error {code}"
                ));
            }
            Ok(())
        }

        pub(crate) fn confirmation_handle(&self) -> SidecarGroupHandle {
            SidecarGroupHandle
        }

        pub(crate) fn terminate(&self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is a valid job handle owned by this wrapper.
                unsafe {
                    TerminateJobObject(self.0, 1);
                }
            }
        }
    }

    impl Drop for SidecarJobObject {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was created by `CreateJobObjectW` and is closed once on drop.
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }
}

#[cfg(unix)]
mod platform {
    use std::time::Duration;

    use super::unix_core::{
        ProcessLookup, SignalOutcome, TerminateGroupOutcome, UNIX_KILL_SETTLE_TIMEOUT,
        UNIX_TERMINATE_GRACE, UnixProcessGroupCore, UnixProcessOps,
    };

    #[derive(Debug, Clone, Copy, Default)]
    struct RealUnixProcessOps;

    fn signal_outcome_from_rc(rc: libc::c_int) -> SignalOutcome {
        if rc == 0 {
            return SignalOutcome::Delivered;
        }
        let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
        if errno == libc::ESRCH {
            SignalOutcome::NoSuchProcess
        } else {
            SignalOutcome::Error(errno)
        }
    }

    #[cfg(target_os = "linux")]
    fn os_process_lookup(pid: u32) -> ProcessLookup {
        match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Ok(content) => match super::unix_core::parse_linux_proc_stat_identity(&content) {
                Some(identity) => ProcessLookup::Found(identity),
                None => ProcessLookup::Inaccessible,
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => ProcessLookup::NotFound,
            Err(_) => {
                if let Ok(pid_t) = libc::pid_t::try_from(pid) {
                    // SAFETY: `kill(pid, 0)` probes process existence without sending a signal.
                    let probe = unsafe { libc::kill(pid_t, 0) };
                    if probe == -1
                        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
                    {
                        return ProcessLookup::NotFound;
                    }
                }
                ProcessLookup::Inaccessible
            }
        }
    }

    #[cfg(target_os = "macos")]
    fn os_process_lookup(pid: u32) -> ProcessLookup {
        let Ok(pid_i32) = libc::c_int::try_from(pid) else {
            return ProcessLookup::NotFound;
        };
        let Ok(expected) = libc::c_int::try_from(std::mem::size_of::<libc::proc_bsdinfo>()) else {
            return ProcessLookup::Inaccessible;
        };
        // SAFETY: `proc_bsdinfo` is a plain C struct safe to zero-initialize.
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        // SAFETY: `info` points to `expected` writable bytes for `PROC_PIDTBSDINFO`.
        let written = unsafe {
            libc::proc_pidinfo(
                pid_i32,
                libc::PROC_PIDTBSDINFO,
                0,
                (&raw mut info).cast::<libc::c_void>(),
                expected,
            )
        };
        if written == expected {
            if info.pbi_ppid > 0 {
                return ProcessLookup::Found(super::unix_core::ProcessIdentity {
                    ppid: info.pbi_ppid,
                    start_time: (info.pbi_start_tvsec, info.pbi_start_tvusec),
                });
            }
            return ProcessLookup::Inaccessible;
        }
        // SAFETY: `kill(pid, 0)` probes existence without delivering a signal.
        let probe = unsafe { libc::kill(pid_i32, 0) };
        if probe == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
            return ProcessLookup::NotFound;
        }
        ProcessLookup::Inaccessible
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    fn os_process_lookup(_pid: u32) -> ProcessLookup {
        ProcessLookup::Inaccessible
    }

    impl UnixProcessOps for RealUnixProcessOps {
        fn current_pid(&self) -> u32 {
            std::process::id()
        }

        fn current_pgid(&self) -> i32 {
            // SAFETY: `getpgrp()` takes no arguments and is always safe to call.
            unsafe { libc::getpgrp() }
        }

        fn try_setpgid_self_leader(&self, pid: i32) {
            // Best-effort: succeeds only before `exec`; `EACCES` is expected after `exec`
            // because the child calls `os.setpgid(0, 0)` before starting workers.
            // SAFETY: `setpgid(pid, pid)` only affects a direct child before `exec`.
            let _ = unsafe { libc::setpgid(pid, pid) };
        }

        fn getpgid(&self, pid: i32) -> Option<i32> {
            // SAFETY: `getpgid` reads kernel process-group metadata for `pid`.
            let pgid = unsafe { libc::getpgid(pid) };
            if pgid < 0 { None } else { Some(pgid) }
        }

        fn process_lookup(&self, pid: u32) -> ProcessLookup {
            os_process_lookup(pid)
        }

        fn signal_group_term(&self, pgid: i32) -> SignalOutcome {
            // SAFETY: caller proved `pgid > 1`, owned by this generation, and != app PGID.
            signal_outcome_from_rc(unsafe { libc::killpg(pgid, libc::SIGTERM) })
        }

        fn signal_group_kill(&self, pgid: i32) -> SignalOutcome {
            // SAFETY: caller proved `pgid > 1`, owned by this generation, and != app PGID.
            signal_outcome_from_rc(unsafe { libc::killpg(pgid, libc::SIGKILL) })
        }

        fn probe_group_alive(&self, pgid: i32) -> SignalOutcome {
            // SAFETY: signal 0 probes process-group existence without delivering a signal.
            signal_outcome_from_rc(unsafe { libc::killpg(pgid, 0) })
        }

        fn sleep(&self, duration: Duration) {
            std::thread::sleep(duration);
        }
    }

    #[derive(Debug, Clone)]
    pub(crate) struct SidecarGroupHandle {
        core: UnixProcessGroupCore,
    }

    impl SidecarGroupHandle {
        pub(crate) fn confirm_isolation(&self) -> bool {
            self.core.confirm_isolation(&RealUnixProcessOps)
        }
    }

    #[derive(Debug)]
    pub(crate) struct SidecarJobObject {
        core: UnixProcessGroupCore,
    }

    impl SidecarJobObject {
        pub(crate) fn create() -> Result<Self, String> {
            let ops = RealUnixProcessOps;
            Ok(Self {
                core: UnixProcessGroupCore::new(ops.current_pid(), ops.current_pgid()),
            })
        }

        pub(crate) fn assign_pid(&self, pid: u32) -> Result<(), String> {
            self.core.assign_pid(pid, &RealUnixProcessOps)
        }

        pub(crate) fn confirmation_handle(&self) -> SidecarGroupHandle {
            SidecarGroupHandle {
                core: self.core.clone(),
            }
        }

        pub(crate) fn terminate(&self) {
            self.terminate_with_grace(UNIX_TERMINATE_GRACE, UNIX_KILL_SETTLE_TIMEOUT);
        }

        pub(crate) fn terminate_with_grace(
            &self,
            grace: Duration,
            settle_timeout: Duration,
        ) -> TerminateGroupOutcome {
            let outcome = self
                .core
                .terminate_with_grace(&RealUnixProcessOps, grace, settle_timeout);
            match outcome {
                TerminateGroupOutcome::AlreadyTerminated
                | TerminateGroupOutcome::ExitedGracefully => {}
                TerminateGroupOutcome::RefusedUnverified => {
                    log::debug!(
                        "mini-backend: skipping POSIX killpg because process group isolation was not verified"
                    );
                }
                TerminateGroupOutcome::RefusedRecycledPid => {
                    log::warn!(
                        "mini-backend: refused POSIX killpg because tracked pid ownership changed (possible pid reuse)"
                    );
                }
                TerminateGroupOutcome::EscalatedToSigkill { settled } => {
                    log::warn!(
                        "mini-backend: POSIX process group survived SIGTERM grace window; escalated to SIGKILL (settled={settled})"
                    );
                }
                TerminateGroupOutcome::SignalFailed(errno) => {
                    log::warn!("mini-backend: POSIX killpg(SIGTERM) failed with errno {errno}");
                }
            }
            outcome
        }
    }

    impl Drop for SidecarJobObject {
        fn drop(&mut self) {
            self.terminate();
        }
    }
}

#[cfg(not(any(windows, unix)))]
mod platform {
    #[derive(Debug, Clone, Copy)]
    pub(crate) struct SidecarGroupHandle;

    impl SidecarGroupHandle {
        pub(crate) fn confirm_isolation(&self) -> bool {
            false
        }
    }

    #[derive(Debug)]
    pub(crate) struct SidecarJobObject;

    impl SidecarJobObject {
        pub(crate) fn create() -> Result<Self, String> {
            Ok(Self)
        }

        pub(crate) fn assign_pid(&self, _pid: u32) -> Result<(), String> {
            Ok(())
        }

        pub(crate) fn confirmation_handle(&self) -> SidecarGroupHandle {
            SidecarGroupHandle
        }

        pub(crate) fn terminate(&self) {}
    }
}

pub(crate) use platform::SidecarJobObject;

#[cfg(test)]
#[path = "process_group_tests.rs"]
mod tests;
