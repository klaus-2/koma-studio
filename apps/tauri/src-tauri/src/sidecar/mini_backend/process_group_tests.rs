use std::{
    sync::Mutex,
    time::Duration,
};

use super::unix_core::{
    ProcessIdentity, ProcessLookup, SignalOutcome, TerminateGroupOutcome, UNIX_KILL_SETTLE_TIMEOUT,
    UNIX_TERMINATE_GRACE, UnixPgidCheck, UnixProcessGroupCore, UnixProcessOps,
    parse_linux_proc_stat_identity, verify_unix_pgid_ownership,
};

struct MockUnixOps {
    app_pid: u32,
    app_pgid: i32,
    state: Mutex<MockUnixState>,
}

struct MockUnixState {
    process_by_pid: ProcessLookup,
    pgid_by_pid: Option<i32>,
    term_outcome: SignalOutcome,
    kill_outcome: SignalOutcome,
    probes_before_gone: usize,
    on_first_probe_process: Option<ProcessLookup>,
    on_first_probe_pgid: Option<Option<i32>>,
    setpgid_calls: Vec<i32>,
    term_calls: Vec<i32>,
    kill_calls: Vec<i32>,
    probe_calls: usize,
    sleep_calls: usize,
}

impl MockUnixOps {
    fn new(
        app_pid: u32,
        app_pgid: i32,
        process_by_pid: ProcessLookup,
        pgid_by_pid: Option<i32>,
    ) -> Self {
        Self {
            app_pid,
            app_pgid,
            state: Mutex::new(MockUnixState {
                process_by_pid,
                pgid_by_pid,
                term_outcome: SignalOutcome::Delivered,
                kill_outcome: SignalOutcome::Delivered,
                probes_before_gone: 0,
                on_first_probe_process: None,
                on_first_probe_pgid: None,
                setpgid_calls: Vec::new(),
                term_calls: Vec::new(),
                kill_calls: Vec::new(),
                probe_calls: 0,
                sleep_calls: 0,
            }),
        }
    }
}

impl UnixProcessOps for MockUnixOps {
    fn current_pid(&self) -> u32 {
        self.app_pid
    }

    fn current_pgid(&self) -> i32 {
        self.app_pgid
    }

    fn try_setpgid_self_leader(&self, pid: i32) {
        self.state.lock().expect("mock lock").setpgid_calls.push(pid);
    }

    fn getpgid(&self, _pid: i32) -> Option<i32> {
        self.state.lock().expect("mock lock").pgid_by_pid
    }

    fn process_lookup(&self, _pid: u32) -> ProcessLookup {
        self.state.lock().expect("mock lock").process_by_pid
    }

    fn signal_group_term(&self, pgid: i32) -> SignalOutcome {
        let mut guard = self.state.lock().expect("mock lock");
        guard.term_calls.push(pgid);
        guard.term_outcome
    }

    fn signal_group_kill(&self, pgid: i32) -> SignalOutcome {
        let mut guard = self.state.lock().expect("mock lock");
        guard.kill_calls.push(pgid);
        guard.kill_outcome
    }

    fn probe_group_alive(&self, _pid: i32) -> SignalOutcome {
        let mut guard = self.state.lock().expect("mock lock");
        guard.probe_calls += 1;
        if let Some(next_proc) = guard.on_first_probe_process.take() {
            guard.process_by_pid = next_proc;
        }
        if let Some(next_pgid) = guard.on_first_probe_pgid.take() {
            guard.pgid_by_pid = next_pgid;
        }
        if guard.probes_before_gone == 0 {
            SignalOutcome::NoSuchProcess
        } else {
            guard.probes_before_gone -= 1;
            SignalOutcome::Delivered
        }
    }

    fn sleep(&self, _duration: Duration) {
        self.state.lock().expect("mock lock").sleep_calls += 1;
    }
}

fn found_child(ppid: u32, start_ticks: u64) -> ProcessLookup {
    ProcessLookup::Found(ProcessIdentity {
        ppid,
        start_time: (start_ticks, 0),
    })
}

#[test]
fn verify_unix_pgid_ownership_rejects_app_group_foreign_unisolated_and_invalid_pids() {
    assert_eq!(
        verify_unix_pgid_ownership(0, 1000, 900, None, found_child(1000, 10), Some(0)),
        UnixPgidCheck::InvalidPid
    );
    assert_eq!(
        verify_unix_pgid_ownership(1, 1000, 900, None, found_child(1000, 10), Some(1)),
        UnixPgidCheck::InvalidPid
    );
    assert_eq!(
        verify_unix_pgid_ownership(u32::MAX, 1000, 900, None, found_child(1000, 10), Some(1)),
        UnixPgidCheck::InvalidPid
    );
    assert_eq!(
        verify_unix_pgid_ownership(1000, 1000, 900, None, found_child(1000, 10), Some(1000)),
        UnixPgidCheck::MatchesAppProcessOrGroup
    );
    assert_eq!(
        verify_unix_pgid_ownership(900, 1000, 900, None, found_child(1000, 10), Some(900)),
        UnixPgidCheck::MatchesAppProcessOrGroup
    );
    assert_eq!(
        verify_unix_pgid_ownership(4200, 1000, 900, None, found_child(777, 10), Some(4200)),
        UnixPgidCheck::NotOwnedChild {
            observed: found_child(777, 10),
        }
    );
    assert_eq!(
        verify_unix_pgid_ownership(4200, 1000, 900, None, ProcessLookup::NotFound, Some(4200)),
        UnixPgidCheck::NotOwnedChild {
            observed: ProcessLookup::NotFound,
        }
    );
    assert_eq!(
        verify_unix_pgid_ownership(4200, 1000, 900, None, ProcessLookup::Inaccessible, Some(4200)),
        UnixPgidCheck::NotOwnedChild {
            observed: ProcessLookup::Inaccessible,
        }
    );
    assert_eq!(
        verify_unix_pgid_ownership(
            4200,
            1000,
            900,
            Some((10, 0)),
            found_child(1000, 99),
            Some(4200),
        ),
        UnixPgidCheck::StartTimeMismatch {
            expected: (10, 0),
            observed: (99, 0),
        }
    );
    assert_eq!(
        verify_unix_pgid_ownership(4200, 1000, 900, Some((10, 0)), found_child(1000, 10), Some(900)),
        UnixPgidCheck::NotIsolatedGroupLeader {
            observed_pgid: Some(900),
        }
    );
    assert_eq!(
        verify_unix_pgid_ownership(4200, 1000, 900, Some((10, 0)), found_child(1000, 10), None),
        UnixPgidCheck::NotIsolatedGroupLeader {
            observed_pgid: None,
        }
    );
    assert_eq!(
        verify_unix_pgid_ownership(4200, 1000, 900, Some((10, 0)), found_child(1000, 10), Some(4200)),
        UnixPgidCheck::OwnedIsolated {
            pgid: 4200,
            start_time: (10, 0),
        }
    );
}

#[test]
fn parse_linux_proc_stat_identity_handles_spaces_nested_parentheses_and_starttime() {
    let normal = "4200 (python3.12) S 1000 4200 1000 0 -1 4194304 10 11 12 13 14 15 16 17 20 0 1 0 987654321 100000 500";
    assert_eq!(
        parse_linux_proc_stat_identity(normal),
        Some(ProcessIdentity {
            ppid: 1000,
            start_time: (987_654_321, 0),
        })
    );
    let nested = "4200 (koma (mini backend)) Z 1000 4200 1000 0 -1 4194304 10 11 12 13 14 15 16 17 20 0 1 0 424242 0 0";
    assert_eq!(
        parse_linux_proc_stat_identity(nested),
        Some(ProcessIdentity {
            ppid: 1000,
            start_time: (424_242, 0),
        })
    );
    assert_eq!(parse_linux_proc_stat_identity("4200 (orphan) S 0 4200"), None);
    assert_eq!(parse_linux_proc_stat_identity("4200 (short) S 1000 4200"), None);
    assert_eq!(parse_linux_proc_stat_identity("malformed-stat"), None);
}

#[test]
fn unix_termination_confirms_late_isolation_sends_sigterm_and_is_idempotent() {
    // Child initially shares app_pgid (900) until it executes os.setpgid(0, 0).
    let ops = MockUnixOps::new(1000, 900, found_child(1000, 500), Some(900));
    let core = UnixProcessGroupCore::new(ops.current_pid(), ops.current_pgid());
    core.assign_pid(4200, &ops).expect("assign child pid");
    assert!(!core.confirm_isolation(&ops));

    // Child isolates into its own PGID == 4200 before starting workers.
    ops.state.lock().expect("mock lock").pgid_by_pid = Some(4200);
    assert!(core.confirm_isolation(&ops));

    let outcome = core.terminate_with_grace(&ops, Duration::from_millis(50), Duration::from_millis(20));
    assert_eq!(outcome, TerminateGroupOutcome::ExitedGracefully);

    // Second terminate (e.g. Drop after stop) must be an idempotent no-op.
    assert_eq!(
        core.terminate_with_grace(&ops, Duration::from_millis(50), Duration::from_millis(20)),
        TerminateGroupOutcome::AlreadyTerminated
    );

    let state = ops.state.lock().expect("mock lock");
    assert_eq!(state.setpgid_calls, vec![4200]);
    assert_eq!(state.term_calls, vec![4200]);
    assert!(state.kill_calls.is_empty(), "graceful exit must not escalate to SIGKILL");
}

#[test]
fn unix_termination_escalates_to_sigkill_after_grace_timeout() {
    let ops = MockUnixOps::new(1000, 900, found_child(1000, 600), Some(4200));
    {
        let mut guard = ops.state.lock().expect("mock lock");
        // Survive the entire grace period, then disappear right after SIGKILL.
        guard.probes_before_gone = 1;
    }
    let core = UnixProcessGroupCore::new(ops.current_pid(), ops.current_pgid());
    core.assign_pid(4200, &ops).expect("assign child pid");

    let outcome = core.terminate_with_grace(&ops, Duration::ZERO, Duration::from_millis(20));
    assert_eq!(
        outcome,
        TerminateGroupOutcome::EscalatedToSigkill { settled: true }
    );
    let state = ops.state.lock().expect("mock lock");
    assert_eq!(state.term_calls, vec![4200]);
    assert_eq!(state.kill_calls, vec![4200]);
}

#[test]
fn unix_termination_refuses_unisolated_foreign_and_recycled_pids_but_reaps_orphaned_grandchildren() {
    // 1. Invalid / app pid / app pgid rejected on assign_pid.
    let reject_ops = MockUnixOps::new(1000, 900, found_child(1000, 1), Some(900));
    let reject_core = UnixProcessGroupCore::new(1000, 900);
    assert!(reject_core.assign_pid(0, &reject_ops).is_err());
    assert!(reject_core.assign_pid(1, &reject_ops).is_err());
    assert!(reject_core.assign_pid(1000, &reject_ops).is_err());
    assert!(reject_core.assign_pid(900, &reject_ops).is_err());

    // 2. Owned child still in app_pgid => refuses killpg (never signals app group).
    let unisolated_ops = MockUnixOps::new(1000, 900, found_child(1000, 2), Some(900));
    let unisolated_core = UnixProcessGroupCore::new(1000, 900);
    unisolated_core.assign_pid(4201, &unisolated_ops).expect("assign");
    assert_eq!(
        unisolated_core.terminate_with_grace(&unisolated_ops, Duration::ZERO, Duration::ZERO),
        TerminateGroupOutcome::RefusedUnverified
    );
    assert!(unisolated_ops.state.lock().expect("lock").term_calls.is_empty());
    assert!(unisolated_ops.state.lock().expect("lock").kill_calls.is_empty());

    // 3. Foreign process (different ppid) => assign_pid fails AND latches identity_failed
    //    irreversibly so even a later recycled child of the same app can never be adopted.
    let foreign_ops = MockUnixOps::new(1000, 900, found_child(7777, 3), Some(4202));
    let foreign_core = UnixProcessGroupCore::new(1000, 900);
    assert!(foreign_core.assign_pid(4202, &foreign_ops).is_err());
    foreign_ops.state.lock().expect("lock").process_by_pid = found_child(1000, 999);
    assert!(!foreign_core.confirm_isolation(&foreign_ops));
    assert_eq!(
        foreign_core.terminate_with_grace(&foreign_ops, Duration::ZERO, Duration::ZERO),
        TerminateGroupOutcome::RefusedUnverified
    );
    assert!(foreign_ops.state.lock().expect("lock").term_calls.is_empty());

    // 3b. Initial lookup failure (NotFound/Inaccessible) latches identity_failed irreversibly.
    let failed_init_ops = MockUnixOps::new(1000, 900, ProcessLookup::NotFound, Some(4208));
    let failed_init_core = UnixProcessGroupCore::new(1000, 900);
    assert!(failed_init_core.assign_pid(4208, &failed_init_ops).is_err());
    failed_init_ops.state.lock().expect("lock").process_by_pid = found_child(1000, 1234);
    assert!(!failed_init_core.confirm_isolation(&failed_init_ops));
    assert_eq!(
        failed_init_core.terminate_with_grace(&failed_init_ops, Duration::ZERO, Duration::ZERO),
        TerminateGroupOutcome::RefusedUnverified
    );
    assert!(failed_init_ops.state.lock().expect("lock").term_calls.is_empty());

    // 4a. Previously confirmed child whose PID was recycled by another parent => refuses killpg.
    let recycled_ops = MockUnixOps::new(1000, 900, found_child(1000, 4), Some(4203));
    let recycled_core = UnixProcessGroupCore::new(1000, 900);
    recycled_core.assign_pid(4203, &recycled_ops).expect("assign");
    recycled_ops.state.lock().expect("lock").process_by_pid = found_child(8888, 400);
    assert_eq!(
        recycled_core.terminate_with_grace(&recycled_ops, Duration::ZERO, Duration::ZERO),
        TerminateGroupOutcome::RefusedRecycledPid
    );
    assert!(recycled_ops.state.lock().expect("lock").term_calls.is_empty());

    // 4b. Previously confirmed child whose PID was recycled by ANOTHER CHILD OF THE SAME APP
    //     (same ppid == 1000, different start_time) => refuses killpg.
    let same_app_recycled_ops = MockUnixOps::new(1000, 900, found_child(1000, 50), Some(4206));
    let same_app_recycled_core = UnixProcessGroupCore::new(1000, 900);
    same_app_recycled_core
        .assign_pid(4206, &same_app_recycled_ops)
        .expect("assign");
    same_app_recycled_ops.state.lock().expect("lock").process_by_pid = found_child(1000, 999);
    assert_eq!(
        same_app_recycled_core.terminate_with_grace(
            &same_app_recycled_ops,
            Duration::ZERO,
            Duration::ZERO
        ),
        TerminateGroupOutcome::RefusedRecycledPid
    );
    assert!(same_app_recycled_ops.state.lock().expect("lock").term_calls.is_empty());

    // 4c. Revalidation where getpgid() returns None => refuses killpg (never assumes ownership).
    let none_pgid_ops = MockUnixOps::new(1000, 900, found_child(1000, 60), Some(4207));
    let none_pgid_core = UnixProcessGroupCore::new(1000, 900);
    none_pgid_core.assign_pid(4207, &none_pgid_ops).expect("assign");
    none_pgid_ops.state.lock().expect("lock").pgid_by_pid = None;
    assert_eq!(
        none_pgid_core.terminate_with_grace(&none_pgid_ops, Duration::ZERO, Duration::ZERO),
        TerminateGroupOutcome::RefusedUnverified
    );
    assert!(none_pgid_ops.state.lock().expect("lock").term_calls.is_empty());

    // 5. Previously confirmed child whose leader already exited & was reaped (NotFound)
    //    still signals -pgid to reap surviving grandchildren.
    let orphan_ops = MockUnixOps::new(1000, 900, found_child(1000, 70), Some(4204));
    let orphan_core = UnixProcessGroupCore::new(1000, 900);
    orphan_core.assign_pid(4204, &orphan_ops).expect("assign");
    orphan_ops.state.lock().expect("lock").process_by_pid = ProcessLookup::NotFound;
    assert_eq!(
        orphan_core.terminate_with_grace(&orphan_ops, Duration::ZERO, Duration::ZERO),
        TerminateGroupOutcome::ExitedGracefully
    );
    assert_eq!(orphan_ops.state.lock().expect("lock").term_calls, vec![4204]);

    // 6. Non-ESRCH error on SIGTERM (e.g. EPERM = 1) reports SignalFailed without blind SIGKILL.
    let err_ops = MockUnixOps::new(1000, 900, found_child(1000, 80), Some(4205));
    err_ops.state.lock().expect("lock").term_outcome = SignalOutcome::Error(1);
    let err_core = UnixProcessGroupCore::new(1000, 900);
    err_core.assign_pid(4205, &err_ops).expect("assign");
    assert_eq!(
        err_core.terminate_with_grace(&err_ops, Duration::ZERO, Duration::ZERO),
        TerminateGroupOutcome::SignalFailed(1)
    );
    assert!(err_ops.state.lock().expect("lock").kill_calls.is_empty());

    // 7. Post-grace revalidation before SIGKILL refuses a PID recycled during the grace period.
    let post_grace_recycled = MockUnixOps::new(1000, 900, found_child(1000, 90), Some(4209));
    {
        let mut guard = post_grace_recycled.state.lock().expect("lock");
        guard.probes_before_gone = 1;
        guard.on_first_probe_process = Some(found_child(1000, 9000));
    }
    let post_grace_core = UnixProcessGroupCore::new(1000, 900);
    post_grace_core.assign_pid(4209, &post_grace_recycled).expect("assign");
    assert_eq!(
        post_grace_core.terminate_with_grace(&post_grace_recycled, Duration::ZERO, Duration::ZERO),
        TerminateGroupOutcome::RefusedRecycledPid
    );
    {
        let guard = post_grace_recycled.state.lock().expect("lock");
        assert_eq!(guard.term_calls, vec![4209]);
        assert!(guard.kill_calls.is_empty(), "must not SIGKILL a PID recycled during grace");
    }

    // 8. Post-grace revalidation before SIGKILL refuses if getpgid() becomes None during grace.
    let post_grace_none = MockUnixOps::new(1000, 900, found_child(1000, 91), Some(4210));
    {
        let mut guard = post_grace_none.state.lock().expect("lock");
        guard.probes_before_gone = 1;
        guard.on_first_probe_pgid = Some(None);
    }
    let post_grace_none_core = UnixProcessGroupCore::new(1000, 900);
    post_grace_none_core.assign_pid(4210, &post_grace_none).expect("assign");
    assert_eq!(
        post_grace_none_core.terminate_with_grace(&post_grace_none, Duration::ZERO, Duration::ZERO),
        TerminateGroupOutcome::RefusedUnverified
    );
    {
        let guard = post_grace_none.state.lock().expect("lock");
        assert_eq!(guard.term_calls, vec![4210]);
        assert!(guard.kill_calls.is_empty(), "must not SIGKILL when getpgid() returns None");
    }

    assert!(UNIX_TERMINATE_GRACE >= Duration::from_secs(1));
    assert!(UNIX_KILL_SETTLE_TIMEOUT > Duration::ZERO);
}

#[cfg(windows)]
mod windows_tests {
    use std::{
        os::windows::process::CommandExt,
        process::{Command, Stdio},
        time::{Duration, Instant},
    };

    use super::super::SidecarJobObject;

    #[test]
    fn dropping_job_object_terminates_assigned_process() {
        let mut child = Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 >nul"])
            .creation_flags(0x0800_0000)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn child process");

        let job = SidecarJobObject::create().expect("create job object");
        job.assign_pid(child.id()).expect("assign pid to job");
        drop(job);

        let deadline = Instant::now() + Duration::from_secs(2);
        let exited = loop {
            if let Ok(Some(_)) = child.try_wait() {
                break true;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        assert!(exited, "child process survived job handle drop");
    }
}

#[cfg(unix)]
mod unix_tests {
    use std::{
        io::{BufRead, BufReader},
        os::unix::process::CommandExt,
        process::{Child, Command, Stdio},
        time::{Duration, Instant},
    };

    use super::super::{SidecarJobObject, unix_core::TerminateGroupOutcome};

    fn pid_is_alive(pid: u32) -> bool {
        let Ok(pid_i32) = i32::try_from(pid) else {
            return false;
        };
        // SAFETY: signal 0 probes existence without delivering a signal.
        let rc = unsafe { libc::kill(pid_i32, 0) };
        if rc == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }

    fn wait_until_pid_gone(pid: u32, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            if !pid_is_alive(pid) {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    fn spawn_isolated_child_with_grandchild(ignore_term: bool) -> (Child, u32) {
        let script = if ignore_term {
            "trap '' TERM; (trap '' TERM; exec sleep 60) & echo $!; wait"
        } else {
            "sleep 60 & echo $!; wait"
        };
        let mut child = Command::new("/bin/sh")
            .args(["-c", script])
            .process_group(0)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn isolated POSIX child");
        let stdout = child.stdout.take().expect("child stdout pipe");
        let mut line = String::new();
        BufReader::new(stdout)
            .read_line(&mut line)
            .expect("read grandchild pid");
        let grandchild_pid = line
            .trim()
            .parse::<u32>()
            .unwrap_or_else(|err| panic!("invalid grandchild pid {line:?}: {err}"));
        (child, grandchild_pid)
    }

    fn spawn_foreign_process() -> Child {
        Command::new("/bin/sh")
            .args(["-c", "exec sleep 60"])
            .process_group(0)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn foreign process")
    }

    struct ChildCleanup(Child);

    impl Drop for ChildCleanup {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[test]
    fn unix_stop_timeout_and_restart_reap_child_and_grandchild_while_foreign_survives() {
        let foreign = ChildCleanup(spawn_foreign_process());
        let foreign_pid = foreign.0.id();

        // 1. Stop path: graceful SIGTERM reaps both child and grandchild without SIGKILL.
        let (mut child1, grandchild1) = spawn_isolated_child_with_grandchild(false);
        let child1_pid = child1.id();
        let job1 = SidecarJobObject::create().expect("create unix group job");
        job1.assign_pid(child1_pid).expect("assign child1");
        assert!(job1.confirmation_handle().confirm_isolation());
        let reaper1 = std::thread::spawn(move || child1.wait());
        let outcome1 = job1.terminate_with_grace(Duration::from_secs(2), Duration::from_millis(500));
        assert_eq!(outcome1, TerminateGroupOutcome::ExitedGracefully);
        assert!(reaper1.join().expect("join reaper1").is_ok());
        assert!(wait_until_pid_gone(child1_pid, Duration::from_secs(2)));
        assert!(wait_until_pid_gone(grandchild1, Duration::from_secs(2)));
        assert!(pid_is_alive(foreign_pid), "foreign process must survive stop");

        // 2. Timeout path: stubborn child+grandchild ignoring SIGTERM escalate to SIGKILL.
        let (mut child2, grandchild2) = spawn_isolated_child_with_grandchild(true);
        let child2_pid = child2.id();
        let job2 = SidecarJobObject::create().expect("create timeout job");
        job2.assign_pid(child2_pid).expect("assign child2");
        let reaper2 = std::thread::spawn(move || child2.wait());
        let outcome2 = job2.terminate_with_grace(Duration::from_millis(250), Duration::from_secs(2));
        assert!(
            matches!(outcome2, TerminateGroupOutcome::EscalatedToSigkill { .. }),
            "expected SIGKILL escalation for SIGTERM-ignoring group, got {outcome2:?}"
        );
        assert!(reaper2.join().expect("join reaper2").is_ok());
        assert!(wait_until_pid_gone(child2_pid, Duration::from_secs(2)));
        assert!(wait_until_pid_gone(grandchild2, Duration::from_secs(2)));
        assert!(pid_is_alive(foreign_pid), "foreign process must survive timeout");

        // 3. Restart path: second generation isolated group also reaps child+grandchild on drop.
        let (mut child3, grandchild3) = spawn_isolated_child_with_grandchild(false);
        let child3_pid = child3.id();
        let job3 = SidecarJobObject::create().expect("create restart job");
        job3.assign_pid(child3_pid).expect("assign child3");
        let reaper3 = std::thread::spawn(move || child3.wait());
        drop(job3);
        assert!(reaper3.join().expect("join reaper3").is_ok());
        assert!(wait_until_pid_gone(child3_pid, Duration::from_secs(2)));
        assert!(wait_until_pid_gone(grandchild3, Duration::from_secs(2)));
        assert!(pid_is_alive(foreign_pid), "foreign process must survive restart");

        drop(foreign);
    }

    #[test]
    fn unix_unisolated_child_never_signals_app_process_group() {
        let mut child = ChildCleanup(
            Command::new("/bin/sh")
                .args(["-c", "echo ready; exec sleep 60"])
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn unisolated child"),
        );
        let stdout = child.0.stdout.take().expect("stdout pipe");
        let mut line = String::new();
        BufReader::new(stdout)
            .read_line(&mut line)
            .expect("wait until exec completed");
        assert_eq!(line.trim(), "ready");

        // Child has already exec'd while still in the test runner's process group, so
        // `setpgid` from parent fails with EACCES and ownership verification MUST refuse killpg.
        let job = SidecarJobObject::create().expect("create job");
        job.assign_pid(child.0.id()).expect("assign unisolated child");
        assert!(!job.confirmation_handle().confirm_isolation());
        assert_eq!(
            job.terminate_with_grace(Duration::from_millis(100), Duration::from_millis(100)),
            TerminateGroupOutcome::RefusedUnverified
        );
        assert!(pid_is_alive(child.0.id()), "unisolated child must not be killed via app pgid");
    }
}
