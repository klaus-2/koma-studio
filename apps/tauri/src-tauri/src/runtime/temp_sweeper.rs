use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use super::shared::MiniBackendRuntimeStore;

/// Scratch prefixes swept under `env::temp_dir()`.
/// Intentionally excludes `koma-runtime-downloads` so legacy shared `/tmp/koma-runtime-downloads`
/// on Unix is never touched and per-user download caches are swept strictly via
/// `sweep_stale_download_cache` with an active-install guard.
const RUNTIME_TEMP_PREFIXES: [&str; 2] = ["koma-launch-", "koma-exec-bit-"];

pub struct TempSweepReport {
    pub removed: Vec<PathBuf>,
    pub skipped: usize,
}

pub fn sweep_stale_runtime_temp(temp_root: &Path, min_age: Duration) -> TempSweepReport {
    let mut report = TempSweepReport {
        removed: Vec::new(),
        skipped: 0,
    };
    let Ok(entries) = fs::read_dir(temp_root) else {
        return report;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if !RUNTIME_TEMP_PREFIXES
            .iter()
            .any(|prefix| name.starts_with(prefix))
        {
            continue;
        }
        if !entry_is_stale_recursive(&path, min_age, now) {
            report.skipped += 1;
            continue;
        }
        if remove_path_safely(&path) {
            report.removed.push(path);
        } else {
            report.skipped += 1;
        }
    }
    report
}

/// Sweeps stale entries inside a single user's private download cache directory while:
/// - synchronizing each check-and-delete step with `MiniBackendRuntimeStore::install_sync` so
///   `try_begin_install` cannot start an installation between the idle check and file removal,
/// - refusing symlinked cache roots so another user's directory can never be traversed,
/// - preserving recent partial files (`age < min_age`) and keeping the private cache dir intact.
pub fn sweep_stale_download_cache(
    cache_dir: &Path,
    min_age: Duration,
    store: &MiniBackendRuntimeStore,
) -> TempSweepReport {
    sweep_stale_download_cache_with_hook(cache_dir, min_age, store, |_| {})
}

fn sweep_stale_download_cache_with_hook<F>(
    cache_dir: &Path,
    min_age: Duration,
    store: &MiniBackendRuntimeStore,
    mut on_before_delete: F,
) -> TempSweepReport
where
    F: FnMut(&Path),
{
    let mut report = TempSweepReport {
        removed: Vec::new(),
        skipped: 0,
    };
    if store.run_if_not_installing(|| ()).is_none() {
        return report;
    }
    let Ok(root_meta) = fs::symlink_metadata(cache_dir) else {
        return report;
    };
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return report;
    }
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return report;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        let outcome = store.run_if_not_installing(|| {
            if !entry_is_stale_recursive(&path, min_age, now) {
                return Some(false);
            }
            on_before_delete(&path);
            Some(remove_path_safely(&path))
        });
        match outcome {
            None => {
                // An installation became active before this entry could be checked/removed.
                report.skipped += 1;
                break;
            }
            Some(Some(true)) => report.removed.push(path),
            Some(Some(false)) | Some(None) => report.skipped += 1,
        }
    }
    report
}

pub fn sweep_stale_runtime_artifacts(
    temp_root: &Path,
    download_cache_dir: Option<&Path>,
    min_age: Duration,
    store: &MiniBackendRuntimeStore,
) -> TempSweepReport {
    if store.run_if_not_installing(|| ()).is_none() {
        return TempSweepReport {
            removed: Vec::new(),
            skipped: 0,
        };
    }
    let mut report = sweep_stale_runtime_temp(temp_root, min_age);
    if let Some(cache_dir) = download_cache_dir {
        let cache_report = sweep_stale_download_cache(cache_dir, min_age, store);
        report.removed.extend(cache_report.removed);
        report.skipped += cache_report.skipped;
    }
    report
}

fn remove_path_safely(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        fs::remove_file(path).is_ok()
    } else {
        fs::remove_dir_all(path).is_ok()
    }
}

fn entry_is_stale_recursive(path: &Path, min_age: Duration, now: SystemTime) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    let own_stale = metadata
        .modified()
        .ok()
        .and_then(|modified| now.duration_since(modified).ok())
        .is_some_and(|age| age >= min_age);
    if !own_stale {
        return false;
    }
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return true;
    }
    let Ok(entries) = fs::read_dir(path) else {
        return false;
    };
    for entry in entries.flatten() {
        if !entry_is_stale_recursive(&entry.path(), min_age, now) {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};
    use std::time::SystemTime;

    use crate::runtime::shared::{
        DownloadCachePlatform, RUNTIME_DOWNLOAD_DIR, existing_download_bytes,
        resolve_runtime_download_cache_dir_for,
    };

    fn write_file(path: &Path, body: &[u8]) {
        fs::write(path, body).expect("test file must be writable");
    }

    fn backdate_file(path: &Path, age: Duration) {
        let file = fs::OpenOptions::new()
            .append(true)
            .open(path)
            .expect("test file must be openable");
        let modified = SystemTime::now()
            .checked_sub(age)
            .expect("test age must be representable");
        file.set_times(fs::FileTimes::new().set_modified(modified))
            .expect("test file mtime must be settable");
    }

    #[test]
    fn aged_entries_at_the_fixed_24h_floor_are_removed_and_legacy_shared_cache_is_ignored() {
        let temp = tempfile::tempdir().expect("tempdir must work");
        let root = temp.path();

        let aged_file = root.join("koma-launch-scratch-old.tmp");
        write_file(&aged_file, b"old");
        backdate_file(&aged_file, Duration::from_secs(25 * 3600));
        let fresh_file = root.join("koma-launch-scratch-new.tmp");
        write_file(&fresh_file, b"new");
        backdate_file(&fresh_file, Duration::from_secs(23 * 3600));
        let fresh_launch_dir = root.join("koma-launch-default-4242");
        fs::create_dir(&fresh_launch_dir).expect("dir must be created");
        let legacy_shared_downloads = root.join(RUNTIME_DOWNLOAD_DIR);
        fs::create_dir(&legacy_shared_downloads).expect("legacy shared dir must be created");
        let legacy_part = legacy_shared_downloads.join("other-user-part.tar.zst");
        write_file(&legacy_part, b"other-user");
        backdate_file(&legacy_part, Duration::from_secs(48 * 3600));
        let fresh_exec_dir = root.join("koma-exec-bit-777");
        fs::create_dir(&fresh_exec_dir).expect("dir must be created");
        let foreign_dir = root.join("other-tool-cache");
        fs::create_dir(&foreign_dir).expect("dir must be created");

        let report = sweep_stale_runtime_temp(root, Duration::from_secs(24 * 3600));

        assert_eq!(report.removed, vec![aged_file]);
        assert_eq!(report.skipped, 3);
        assert!(fresh_file.is_file());
        assert!(fresh_launch_dir.is_dir());
        assert!(legacy_part.is_file(), "legacy shared cache in temp_root must be ignored");
        assert!(fresh_exec_dir.is_dir());
        assert!(foreign_dir.is_dir());
    }

    #[test]
    fn zero_min_age_sweeps_scratch_entries_while_leaving_legacy_shared_downloads_untouched() {
        let temp = tempfile::tempdir().expect("tempdir must work");
        let root = temp.path();

        let launch_dir = root.join("koma-launch-data-123");
        fs::create_dir(&launch_dir).expect("dir must be created");
        write_file(&launch_dir.join("payload.bin"), b"x");
        let exec_dir = root.join("koma-exec-bit-456");
        fs::create_dir(&exec_dir).expect("dir must be created");
        let legacy_downloads_dir = root.join(RUNTIME_DOWNLOAD_DIR);
        fs::create_dir(&legacy_downloads_dir).expect("dir must be created");
        write_file(&legacy_downloads_dir.join("part-0"), b"y");
        let plain_file = root.join("koma-launch-orphan.tmp");
        write_file(&plain_file, b"z");
        let foreign_dir = root.join("unrelated-thing");
        fs::create_dir(&foreign_dir).expect("dir must be created");

        let report = sweep_stale_runtime_temp(root, Duration::ZERO);

        assert_eq!(report.removed.len(), 3);
        assert!(report.removed.contains(&launch_dir));
        assert!(report.removed.contains(&exec_dir));
        assert!(report.removed.contains(&plain_file));
        assert!(!launch_dir.exists());
        assert!(!exec_dir.exists());
        assert!(legacy_downloads_dir.join("part-0").is_file());
        assert!(foreign_dir.is_dir());
    }

    #[test]
    fn private_download_cache_24h_sweep_isolates_users_preserves_recent_partials_and_installed_engine() {
        let root = tempfile::tempdir().expect("tempdir must work");
        let shared_tmp = root.path().join("tmp");
        fs::create_dir(&shared_tmp).expect("tmp dir");

        // Legacy shared /tmp/koma-runtime-downloads (must be ignored completely).
        let legacy_shared = shared_tmp.join(RUNTIME_DOWNLOAD_DIR);
        fs::create_dir(&legacy_shared).expect("legacy shared");
        let legacy_file = legacy_shared.join("legacy.part");
        write_file(&legacy_file, b"legacy");
        backdate_file(&legacy_file, Duration::from_secs(72 * 3600));

        // User A ("João Silva" — spaces + accent) private cache + installed engine dir.
        let user_a_cache = resolve_runtime_download_cache_dir_for(
            DownloadCachePlatform::Unix,
            Some(&root.path().join("home").join("João Silva").join(".cache").join("koma")),
            &shared_tmp,
        )
        .expect("user A cache");
        fs::create_dir_all(&user_a_cache).expect("create user A cache");
        let stale_part = user_a_cache.join("engine-old.part");
        write_file(&stale_part, b"stale-part");
        backdate_file(&stale_part, Duration::from_secs(25 * 3600));
        let recent_part = user_a_cache.join("engine-recent.part");
        write_file(&recent_part, b"recent-partial-data");
        backdate_file(&recent_part, Duration::from_secs(2 * 3600));

        let installed_engine = root
            .path()
            .join("home")
            .join("João Silva")
            .join(".local")
            .join("share")
            .join("koma")
            .join("mini-backend-runtimes")
            .join("engine-v1");
        fs::create_dir_all(&installed_engine).expect("installed engine");
        let engine_python = installed_engine.join("python");
        write_file(&engine_python, b"bin");
        backdate_file(&engine_python, Duration::from_secs(72 * 3600));

        // User B independent private cache (must NEVER be touched when sweeping User A).
        let user_b_cache = resolve_runtime_download_cache_dir_for(
            DownloadCachePlatform::Unix,
            Some(&root.path().join("home").join("Maria Clara").join(".cache").join("koma")),
            &shared_tmp,
        )
        .expect("user B cache");
        fs::create_dir_all(&user_b_cache).expect("create user B cache");
        let user_b_stale = user_b_cache.join("other-user-old.part");
        write_file(&user_b_stale, b"user-b");
        backdate_file(&user_b_stale, Duration::from_secs(48 * 3600));

        let store = MiniBackendRuntimeStore::default();
        let report = sweep_stale_runtime_artifacts(
            &shared_tmp,
            Some(&user_a_cache),
            Duration::from_secs(24 * 3600),
            &store,
        );

        assert_eq!(report.removed, vec![stale_part]);
        assert!(user_a_cache.is_dir(), "private cache root must stay intact");
        assert!(recent_part.is_file(), "recent partial must survive 24h sweep");
        assert_eq!(
            existing_download_bytes(&recent_part, 1024).expect("recent partial reusable"),
            19
        );
        assert!(user_b_stale.is_file(), "other user's cache must never be deleted");
        assert!(legacy_file.is_file(), "legacy shared /tmp cache must be ignored");
        assert!(engine_python.is_file(), "installed engine must never be touched");
    }

    #[test]
    fn download_cache_sweep_synchronizes_with_install_session_and_never_deletes_during_install() {
        let root = tempfile::tempdir().expect("tempdir must work");
        let cache_dir = root.path().join("João Silva").join(RUNTIME_DOWNLOAD_DIR);
        fs::create_dir_all(&cache_dir).expect("create cache dir");

        let stale_a = cache_dir.join("part-0.tar.zst");
        write_file(&stale_a, b"aaa");
        backdate_file(&stale_a, Duration::from_secs(30 * 3600));

        let store = Arc::new(MiniBackendRuntimeStore::default());

        // Active install session held => sweep removes nothing at either entry point.
        let install_guard = store.try_begin_install(None).expect("acquire install session");
        let active_report =
            sweep_stale_download_cache(&cache_dir, Duration::from_secs(24 * 3600), &store);
        assert!(active_report.removed.is_empty());
        assert!(stale_a.is_file());

        let scratch_dir = root.path().join("tmp");
        fs::create_dir_all(&scratch_dir).expect("scratch dir");
        let stale_scratch = scratch_dir.join("koma-launch-stale.tmp");
        write_file(&stale_scratch, b"stale");
        backdate_file(&stale_scratch, Duration::from_secs(30 * 3600));
        let top_active = sweep_stale_runtime_artifacts(
            &scratch_dir,
            Some(&cache_dir),
            Duration::from_secs(24 * 3600),
            &store,
        );
        assert!(top_active.removed.is_empty());
        assert!(stale_a.is_file());
        assert!(stale_scratch.is_file());
        drop(install_guard);

        // Verify REAL mutual exclusion on `install_sync`:
        // 1. Sweeper enters `run_if_not_installing` for `stale_a` and pauses while holding `install_sync`.
        // 2. Installer thread invokes `try_begin_install` and MUST stay blocked while sweeper holds the lock
        //    (this assertion would fail if `install_sync` were removed).
        // 3. Releasing sweeper completes deletion of `stale_a`; installer then unblocks, creates its own
        //    partial file under an active session, and a concurrent sweep while that session is active
        //    leaves the installer's partial intact.
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::mpsc;

        let entered_sweep = Arc::new(Barrier::new(2));
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let entered_sweep_bg = Arc::clone(&entered_sweep);
        let store_sweeper = Arc::clone(&store);
        let cache_dir_sweeper = cache_dir.clone();
        let sweeper_thread = std::thread::spawn(move || {
            sweep_stale_download_cache_with_hook(
                &cache_dir_sweeper,
                Duration::from_secs(24 * 3600),
                &store_sweeper,
                |_| {
                    entered_sweep_bg.wait();
                    release_rx
                        .recv_timeout(Duration::from_secs(5))
                        .expect("main thread releases sweep lock");
                },
            )
        });

        // Wait until sweeper is provably inside `run_if_not_installing` holding `install_sync`.
        entered_sweep.wait();
        assert!(
            store.install_sync.try_lock().is_err(),
            "sweeper must hold install_sync during check-and-delete"
        );

        let installer_about_to_lock = Arc::new(Barrier::new(2));
        let installer_acquired = Arc::new(AtomicBool::new(false));
        let (installer_started_tx, installer_started_rx) = mpsc::channel::<()>();
        let (finish_install_tx, finish_install_rx) = mpsc::channel::<()>();

        let about_to_lock_bg = Arc::clone(&installer_about_to_lock);
        let acquired_bg = Arc::clone(&installer_acquired);
        let store_installer = Arc::clone(&store);
        let active_partial = cache_dir.join("active-install.part");
        let active_partial_bg = active_partial.clone();
        let installer_thread = std::thread::spawn(move || {
            about_to_lock_bg.wait();
            let guard = store_installer
                .try_begin_install(None)
                .expect("installer acquires after sweeper releases install_sync");
            acquired_bg.store(true, Ordering::SeqCst);
            write_file(&active_partial_bg, b"active-partial-bytes");
            backdate_file(&active_partial_bg, Duration::from_secs(30 * 3600));
            installer_started_tx
                .send(())
                .expect("notify main thread that install is active");
            finish_install_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("main thread releases active install");
            drop(guard);
        });

        installer_about_to_lock.wait();
        std::thread::sleep(Duration::from_millis(50));
        assert!(
            !installer_acquired.load(Ordering::SeqCst),
            "try_begin_install MUST block while sweeper holds install_sync"
        );
        assert!(
            stale_a.is_file(),
            "stale file must still be mid-step before release"
        );

        // Release sweeper so it finishes deleting `stale_a` and drops `install_sync`.
        release_tx.send(()).expect("release sweeper");
        let sweep_report = sweeper_thread.join().expect("sweeper thread joins");
        assert_eq!(sweep_report.removed, vec![stale_a]);

        // Installer must now unblock, acquire the session, and write its partial.
        installer_started_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("installer unblocks once sweep finishes");
        assert!(installer_acquired.load(Ordering::SeqCst));
        assert!(active_partial.is_file());

        // While installer holds the session, another sweep MUST NOT delete the active partial.
        let during_install =
            sweep_stale_download_cache(&cache_dir, Duration::from_secs(24 * 3600), &store);
        assert!(during_install.removed.is_empty());
        assert_eq!(
            fs::read(&active_partial).expect("active partial survives"),
            b"active-partial-bytes"
        );

        finish_install_tx.send(()).expect("finish install");
        installer_thread.join().expect("installer thread joins");
    }

    #[test]
    fn install_sync_poison_recovers_cleanly_without_blocking_future_installs_or_sweeps() {
        let root = tempfile::tempdir().expect("tempdir must work");
        let cache_dir = root.path().join(RUNTIME_DOWNLOAD_DIR);
        fs::create_dir_all(&cache_dir).expect("create cache dir");
        let stale = cache_dir.join("stale-after-panic.part");
        write_file(&stale, b"old");
        backdate_file(&stale, Duration::from_secs(30 * 3600));

        let store = Arc::new(MiniBackendRuntimeStore::default());
        let store_panic = Arc::clone(&store);
        let panicked = std::thread::spawn(move || {
            let _ = store_panic.run_if_not_installing(|| -> () {
                panic!("simulated panic while holding install_sync");
            });
        })
        .join();
        assert!(panicked.is_err(), "panic thread must poison install_sync");
        assert!(
            store.install_sync.is_poisoned(),
            "install_sync must actually be poisoned before recovery test"
        );

        // Future installations must recover cleanly rather than being permanently blocked.
        let guard = store
            .try_begin_install(None)
            .expect("try_begin_install must recover from poisoned install_sync");
        assert!(
            store.run_if_not_installing(|| ()).is_none(),
            "active install still blocks sweeper after poison recovery"
        );
        drop(guard);

        // Sweeper also recovers cleanly once idle and removes the stale entry.
        let report = sweep_stale_download_cache(&cache_dir, Duration::from_secs(24 * 3600), &store);
        assert_eq!(report.removed, vec![stale]);
    }

    #[cfg(unix)]
    #[test]
    fn download_cache_sweep_refuses_symlinked_cache_root() {
        use std::os::unix::fs::symlink;

        let root = tempfile::tempdir().expect("tempdir");
        let victim_dir = root.path().join("other-user-dir");
        fs::create_dir(&victim_dir).expect("victim dir");
        let victim_file = victim_dir.join("important.part");
        write_file(&victim_file, b"keep-me");
        backdate_file(&victim_file, Duration::from_secs(48 * 3600));

        let symlink_cache = root.path().join(RUNTIME_DOWNLOAD_DIR);
        symlink(&victim_dir, &symlink_cache).expect("symlink");

        let store = MiniBackendRuntimeStore::default();
        let report = sweep_stale_download_cache(&symlink_cache, Duration::ZERO, &store);
        assert!(report.removed.is_empty());
        assert!(victim_file.is_file());
    }

    #[test]
    fn future_mtime_entries_are_skipped_even_at_zero_min_age() {
        let temp = tempfile::tempdir().expect("tempdir must work");
        let root = temp.path();

        let future_file = root.join("koma-launch-future.tmp");
        write_file(&future_file, b"future");
        let file = fs::OpenOptions::new()
            .append(true)
            .open(&future_file)
            .expect("test file must be openable");
        let later = SystemTime::now()
            .checked_add(Duration::from_secs(3600))
            .expect("future offset must be representable");
        file.set_times(fs::FileTimes::new().set_modified(later))
            .expect("test file mtime must be settable");

        let report = sweep_stale_runtime_temp(root, Duration::ZERO);

        assert!(report.removed.is_empty());
        assert_eq!(report.skipped, 1);
        assert!(future_file.is_file());
    }

    #[test]
    fn an_unreadable_temp_root_yields_an_empty_report() {
        let missing = std::env::temp_dir().join("koma-sweeper-missing-root-test");

        let report = sweep_stale_runtime_temp(&missing, Duration::ZERO);

        assert!(report.removed.is_empty());
        assert_eq!(report.skipped, 0);
    }
}
