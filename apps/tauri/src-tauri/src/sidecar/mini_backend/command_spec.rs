use std::{
    env,
    path::{Path, PathBuf},
    time::Duration,
};

use tauri::{AppHandle, Runtime};

use crate::runtime::layered::{
    ActiveLayeredRuntime,
    manifest::{
        engine_install_dir, overlay_install_dir, read_layered_state, runtimes_root_dir,
        validate_safe_subpath,
    },
    overlay::{ResourceLocations, is_overlay_dir_valid, resolve_app_resources_in},
    resolve_active_layered_runtime,
};
use crate::runtime::profiles::{
    MiniBackendRuntimeStore, ResolvedSelectedRuntimeBinary, RuntimeError, resolve_runtime_profile,
    resolve_selected_runtime_binary,
};

pub(crate) const NO_RUNTIME_INSTALLED_SOURCE: &str = "no-runtime-installed";
pub(crate) const PROVISIONING_LOCK_FILE: &str = ".koma-provisioning.json";
pub(crate) const PROVISIONING_WAIT: Duration = Duration::from_secs(90 * 60);
pub(crate) const PROVISIONING_POLL_INTERVAL: Duration = Duration::from_secs(2);
pub(crate) const REQUIRED_SIDECAR_MODULES: &str = concat!(
    "import psutil, uvicorn, fastapi, PIL, cv2; ",
    "assert hasattr(cv2, 'imencode'), 'cv2 has no native module (conflicting opencv distributions?)'",
);

#[derive(Debug, Clone)]
pub(crate) struct MiniBackendCommandSpec {
    pub(crate) program: PathBuf,
    pub(crate) args: Vec<String>,
    pub(crate) cwd: PathBuf,
    pub(crate) requested_profile: String,
    pub(crate) profile: String,
    pub(crate) source: String,
    pub(crate) install_dir: Option<PathBuf>,
    pub(crate) version: Option<String>,
    pub(crate) use_sidecar: bool,
    pub(crate) extra_env: Vec<(String, String)>,
}

pub(crate) fn mini_venv_can_serve(python: &Path) -> bool {
    std::process::Command::new(python)
        .args(["-c", REQUIRED_SIDECAR_MODULES])
        .env_clear()
        .envs(super::env_sanitize::sanitize_sidecar_base_env(env::vars_os()))
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

pub(crate) fn mini_venv_provisioning(python: &Path) -> bool {
    python
        .parent()
        .and_then(Path::parent)
        .map(|venv_dir| venv_dir.join(PROVISIONING_LOCK_FILE).exists())
        .unwrap_or(false)
}

pub(crate) fn resolve_mini_backend_command<R: Runtime>(
    app: &AppHandle<R>,
    runtime_store: &MiniBackendRuntimeStore,
) -> Result<MiniBackendCommandSpec, String> {
    let requested_profile = resolve_runtime_profile(app, runtime_store, false, false)?;
    if cfg!(debug_assertions) {
        let project_root = resolve_project_root()?;
        let backend_root = project_root.join("packages").join("mini-backend");
        let app_root = project_root.join("apps").join("tauri");
        let runtime = resolve_dev_python_runtime(&requested_profile, &app_root)?;
        let app_path = backend_root.join("app.py");
        return Ok(MiniBackendCommandSpec {
            program: runtime.0,
            args: runtime
                .1
                .into_iter()
                .chain([path_to_string(&app_path)])
                .collect(),
            cwd: backend_root.clone(),
            requested_profile: requested_profile.clone(),
            profile: requested_profile,
            source: "bundled-core".to_string(),
            install_dir: app_path.parent().map(Path::to_path_buf),
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
            use_sidecar: false,
            extra_env: Vec::new(),
        });
    }

    let layered = resolve_active_layered_runtime(app, None)?;
    let incomplete_diagnostic = if layered.is_none() {
        match runtimes_root_dir(app) {
            Ok(root) => diagnose_incomplete_layered_runtime(&root),
            Err(error) => {
                tracing::warn!(
                    error = %error,
                    "failed to resolve runtimes root for incomplete-pair diagnostics"
                );
                None
            }
        }
    } else {
        None
    };

    resolve_packaged_command_with_diagnostics(
        requested_profile,
        layered,
        || resolve_selected_runtime_binary(app),
        incomplete_diagnostic,
    )
}

pub(super) fn diagnose_incomplete_layered_runtime(runtimes_root: &Path) -> Option<String> {
    let state = match read_layered_state(runtimes_root) {
        Ok(Some(state)) => state,
        Ok(None) => return None,
        Err(error) => {
            tracing::warn!(
                root = %runtimes_root.display(),
                error = %error,
                "failed to read layered runtime state ledger"
            );
            return Some(format!(
                "Incomplete layered runtime state at {}: {error}",
                runtimes_root.display()
            ));
        }
    };

    let engine_dir = match engine_install_dir(
        runtimes_root,
        &state.engine_abi,
        &state.engine_version,
        &state.active_profile,
    ) {
        Ok(dir) => dir,
        Err(error) => {
            return Some(format!(
                "Invalid layered engine path in runtime state: {error}"
            ));
        }
    };
    let python_rel = match validate_safe_subpath(&state.python_entry) {
        Ok(rel) => rel,
        Err(error) => {
            return Some(format!(
                "Invalid layered pythonEntry in runtime state: {error}"
            ));
        }
    };
    let overlay_dir = match overlay_install_dir(runtimes_root, &state.active_overlay_hash) {
        Ok(dir) => dir,
        Err(error) => {
            return Some(format!(
                "Invalid layered overlay hash in runtime state: {error}"
            ));
        }
    };

    let python_bin = engine_dir.join(python_rel);
    let has_engine = python_bin.is_file();
    let has_overlay = is_overlay_dir_valid(&overlay_dir, "app.py", &[]);
    match (has_engine, has_overlay) {
        (true, true) => None,
        (true, false) => Some(format!(
            "Incomplete layered runtime for profile '{}': engine Python binary exists at {}, but overlay '{}' is missing or invalid at {}.",
            state.active_profile,
            python_bin.display(),
            state.active_overlay_hash,
            overlay_dir.display()
        )),
        (false, true) => Some(format!(
            "Incomplete layered runtime for profile '{}': overlay '{}' is present at {}, but engine Python binary is missing at {}.",
            state.active_profile,
            state.active_overlay_hash,
            overlay_dir.display(),
            python_bin.display()
        )),
        (false, false) => Some(format!(
            "Incomplete layered runtime for profile '{}': both engine Python binary ({}) and overlay ({}) are missing or invalid.",
            state.active_profile,
            python_bin.display(),
            overlay_dir.display()
        )),
    }
}

#[cfg(test)]
pub(super) fn resolve_packaged_command(
    requested_profile: String,
    layered: Option<ActiveLayeredRuntime>,
    resolve_legacy: impl FnOnce() -> Result<Option<ResolvedSelectedRuntimeBinary>, RuntimeError>,
) -> Result<MiniBackendCommandSpec, String> {
    resolve_packaged_command_with_diagnostics(requested_profile, layered, resolve_legacy, None)
}

pub(super) fn resolve_packaged_command_with_diagnostics(
    requested_profile: String,
    layered: Option<ActiveLayeredRuntime>,
    resolve_legacy: impl FnOnce() -> Result<Option<ResolvedSelectedRuntimeBinary>, RuntimeError>,
    incomplete_layered_diagnostic: Option<String>,
) -> Result<MiniBackendCommandSpec, String> {
    if let Some(layered) = layered {
        let short_hash = &layered.overlay_hash[..layered.overlay_hash.len().min(8)];
        let overlay_str = path_to_string(&layered.overlay_dir);
        let installed_manifest =
            crate::runtime::layered::overlay::read_installed_overlay_manifest(&layered.overlay_dir);
        return Ok(MiniBackendCommandSpec {
            program: layered.python_bin,
            args: vec![
                "-s".to_string(),
                "-B".to_string(),
                path_to_string(&layered.app_py),
            ],
            cwd: layered.overlay_dir,
            requested_profile,
            profile: layered.profile,
            source: "downloaded-runtime".to_string(),
            install_dir: Some(layered.engine_dir),
            version: Some(format!(
                "engine-{}-{}@{short_hash}",
                layered.engine_abi, layered.engine_version
            )),
            use_sidecar: false,
            extra_env: vec![
                ("PYTHONNOUSERSITE".to_string(), "1".to_string()),
                ("PYTHONPATH".to_string(), overlay_str),
                ("KOMA_ENGINE_ABI".to_string(), layered.engine_abi.clone()),
                (
                    "KOMA_ENGINE_VERSION".to_string(),
                    layered.engine_version.clone(),
                ),
                ("KOMA_OVERLAY_HASH".to_string(), layered.overlay_hash.clone()),
                (
                    "KOMA_OVERLAY_APP_VERSION".to_string(),
                    installed_manifest
                        .map(|manifest| manifest.app_version)
                        .unwrap_or_default(),
                ),
            ],
        });
    }

    if let Some(selected) = resolve_legacy()? {
        return Ok(MiniBackendCommandSpec {
            program: selected.program.clone(),
            args: Vec::new(),
            cwd: selected
                .program
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| PathBuf::from(".")),
            requested_profile,
            profile: selected.profile,
            source: "downloaded-runtime".to_string(),
            install_dir: selected.program.parent().map(Path::to_path_buf),
            version: None,
            use_sidecar: false,
            extra_env: Vec::new(),
        });
    }

    if let Some(diagnostic) = incomplete_layered_diagnostic {
        return Err(diagnostic);
    }

    if !embedded_mini_backend_enabled() {
        return Ok(MiniBackendCommandSpec {
            program: PathBuf::new(),
            args: Vec::new(),
            cwd: env::current_exe()
                .ok()
                .and_then(|path| path.parent().map(Path::to_path_buf))
                .unwrap_or_else(|| PathBuf::from(".")),
            requested_profile: requested_profile.clone(),
            profile: requested_profile,
            source: NO_RUNTIME_INSTALLED_SOURCE.to_string(),
            install_dir: None,
            version: None,
            use_sidecar: false,
            extra_env: Vec::new(),
        });
    }

    Ok(MiniBackendCommandSpec {
        program: PathBuf::from("bin").join("mini-backend"),
        args: Vec::new(),
        cwd: env::current_exe()
            .ok()
            .and_then(|path| path.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| PathBuf::from(".")),
        requested_profile: requested_profile.clone(),
        profile: requested_profile,
        source: "bundled-core".to_string(),
        install_dir: None,
        version: Some(env!("CARGO_PKG_VERSION").to_string()),
        use_sidecar: true,
        extra_env: Vec::new(),
    })
}

pub(crate) fn embedded_mini_backend_enabled() -> bool {
    !matches!(
        option_env!("KOMA_EMBEDDED_MINI_BACKEND"),
        Some("0") | Some("false") | Some("FALSE")
    )
}

fn resolve_dev_python_runtime(profile: &str, cwd: &Path) -> Result<(PathBuf, Vec<String>), String> {
    resolve_dev_python_runtime_with(
        profile,
        cwd,
        env::var("MINI_BACKEND_PYTHON").ok(),
        |python| python.exists(),
        mini_venv_provisioning,
        mini_venv_can_serve,
        external_storage_root(),
    )
}

/// Why a `.venv-mini` interpreter cannot be spawned, and the two commands that
/// repair it. Shown once, before any spawn, instead of a crash loop.
fn dev_venv_unusable_message(python: &Path) -> String {
    format!(
        "mini-backend: {} exists but cannot run `{}` — the dev virtualenv is incomplete or its \
         provisioning failed. Nothing was started. Rebuild it with \
         `bun --cwd apps/tauri run mini:repair` (`bun --cwd apps/tauri run mini:install-deps` \
         also repairs it, but keeps the venv).",
        python.display(),
        REQUIRED_SIDECAR_MODULES
    )
}

/// The dev interpreter, chosen without touching the process environment so the
/// decision can be tested: an override wins, a venv mid-provisioning is returned
/// for the caller to wait on, a servable venv is used, and a venv that can do
/// neither is refused instead of spawned.
fn resolve_dev_python_runtime_with(
    profile: &str,
    cwd: &Path,
    python_override: Option<String>,
    interpreter_exists: impl Fn(&Path) -> bool,
    is_provisioning: impl Fn(&Path) -> bool,
    can_serve: impl Fn(&Path) -> bool,
    storage_root: Option<PathBuf>,
) -> Result<(PathBuf, Vec<String>), String> {
    if let Some(override_path) = python_override {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            return Ok((PathBuf::from(trimmed), Vec::new()));
        }
    }
    let mut broken: Option<PathBuf> = None;
    for candidate in dev_python_candidates_with(profile, cwd, storage_root.as_deref()) {
        if interpreter_exists(&candidate) {
            if is_provisioning(&candidate) || can_serve(&candidate) {
                return Ok((candidate, Vec::new()));
            }
            log::warn!(
                "mini-backend: {} exists but cannot run `{}`; looking for another dev interpreter",
                candidate.display(),
                REQUIRED_SIDECAR_MODULES
            );
            if broken.is_none() {
                broken = Some(candidate);
            }
        }
    }
    if let Some(broken) = broken {
        return Err(dev_venv_unusable_message(&broken));
    }
    log::warn!(
        "mini-backend: no `.venv-mini` virtualenv found under {}; falling back to the system \
         Python. If startup fails with ModuleNotFoundError, run `bun run mini:install-deps` \
         or set MINI_BACKEND_PYTHON.",
        cwd.display()
    );
    Ok(if cfg!(windows) {
        (PathBuf::from("py"), vec!["-3.12".to_string()])
    } else {
        (PathBuf::from("python3.12"), Vec::new())
    })
}

/// Poll the provisioning lock, then refuse to continue when the interpreter the
/// lock guarded still cannot serve. A lock that vanishes because `mini:ensure`
/// failed must stop startup here, not spawn the empty venv it left behind.
pub(crate) async fn wait_for_dev_venv_provisioning(
    python: &Path,
    timeout: Duration,
    poll_interval: Duration,
) -> Result<(), String> {
    let program = python.to_path_buf();
    wait_for_dev_venv_provisioning_with(
        &program,
        timeout,
        poll_interval,
        |candidate| {
            let candidate = candidate.to_path_buf();
            async move {
                tauri::async_runtime::spawn_blocking(move || mini_venv_provisioning(&candidate))
                    .await
                    .unwrap_or(false)
            }
        },
        |candidate| {
            let candidate = candidate.to_path_buf();
            async move {
                tauri::async_runtime::spawn_blocking(move || mini_venv_can_serve(&candidate))
                    .await
                    .unwrap_or(false)
            }
        },
        tokio::time::sleep,
    )
    .await
}

async fn wait_for_dev_venv_provisioning_with<
    FProvisioning,
    FutProvisioning,
    FCanServe,
    FutCanServe,
    FSleep,
    FutSleep,
>(
    python: &Path,
    timeout: Duration,
    poll_interval: Duration,
    mut is_provisioning: FProvisioning,
    mut can_serve: FCanServe,
    mut sleep: FSleep,
) -> Result<(), String>
where
    FProvisioning: FnMut(&Path) -> FutProvisioning,
    FutProvisioning: std::future::Future<Output = bool>,
    FCanServe: FnMut(&Path) -> FutCanServe,
    FutCanServe: std::future::Future<Output = bool>,
    FSleep: FnMut(Duration) -> FutSleep,
    FutSleep: std::future::Future<Output = ()>,
{
    let deadline = std::time::Instant::now() + timeout;
    let mut polls = 0usize;
    while is_provisioning(python).await {
        polls += 1;
        if std::time::Instant::now() >= deadline {
            log::warn!(
                "mini-backend: dependency install still running after {} minutes; checking whether it can serve",
                timeout.as_secs() / 60
            );
            break;
        }
        sleep(poll_interval).await;
    }
    if !can_serve(python).await {
        log::error!(
            "mini-backend: provisioning ended after {polls} poll(s) and {} still cannot serve; refusing to spawn it",
            python.display()
        );
        return Err(dev_venv_unusable_message(python));
    }
    Ok(())
}

fn external_storage_root() -> Option<PathBuf> {
    let value = env::var("KOMA_EXTERNAL_STORAGE_ROOT").ok()?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

fn dev_python_candidates_with(
    profile: &str,
    cwd: &Path,
    storage_root: Option<&Path>,
) -> Vec<PathBuf> {
    let profile_key = profile.replace(|ch: char| !ch.is_ascii_alphanumeric() && ch != '-', "-");
    if cfg!(windows) {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Some(root) = storage_root {
            candidates.push(
                root.join(format!(".venv-mini-{profile_key}"))
                    .join("Scripts")
                    .join("python.exe"),
            );
        }
        candidates.push(
            cwd.join(format!(".venv-mini-{profile_key}"))
                .join("Scripts")
                .join("python.exe"),
        );
        candidates.push(cwd.join(".venv-mini").join("Scripts").join("python.exe"));
        return candidates;
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(root) = storage_root {
        candidates.push(
            root.join(format!(".venv-mini-{profile_key}"))
                .join("bin")
                .join("python"),
        );
    }
    candidates.push(
        cwd.join(format!(".venv-mini-{profile_key}"))
            .join("bin")
            .join("python"),
    );
    candidates.push(cwd.join(".venv-mini").join("bin").join("python"));
    candidates
}

fn resolve_project_root() -> Result<PathBuf, String> {
    let start = env::current_dir().map_err(|error| error.to_string())?;
    for ancestor in start.ancestors().take(8) {
        if ancestor
            .join("packages")
            .join("mini-backend")
            .join("app.py")
            .exists()
        {
            return Ok(ancestor.to_path_buf());
        }
    }
    Err("Mini backend app.py was not found under packages/mini-backend.".to_string())
}

#[cfg(test)]
pub(crate) fn resolve_resources_dir_in(locations: &ResourceLocations) -> Option<PathBuf> {
    crate::runtime::layered::overlay::resolve_resources_root_in(locations)
}

pub(crate) fn resolve_sidecar_resource_env_pairs_in(
    locations: &ResourceLocations,
) -> Vec<(String, String)> {
    let Some(resolved) = resolve_app_resources_in(locations) else {
        tracing::warn!(
            is_dev = locations.is_dev,
            "mini-backend: unable to resolve app resources directory; omitting resource env vars"
        );
        return Vec::new();
    };
    let mut pairs = vec![(
        "KOMA_APP_RESOURCES_DIR".to_string(),
        path_to_string(&resolved.resources_dir),
    )];
    if let Some(reference_images_dir) = resolved.reference_images_dir {
        pairs.push((
            "KOMA_REFERENCE_IMAGES_DIR".to_string(),
            path_to_string(&reference_images_dir),
        ));
    }
    pairs
}

pub(crate) fn resolve_sidecar_resource_env_pairs<R: Runtime>(
    app: &AppHandle<R>,
) -> Vec<(String, String)> {
    resolve_sidecar_resource_env_pairs_in(&ResourceLocations::from_app(app))
}

pub(crate) fn path_to_string(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dev_python(root: &std::path::Path, name: &str) -> PathBuf {
        let python = root
            .join(name)
            .join(if cfg!(windows) { "Scripts" } else { "bin" })
            .join(if cfg!(windows) {
                "python.exe"
            } else {
                "python"
            });
        std::fs::create_dir_all(python.parent().expect("python parent")).expect("venv layout");
        std::fs::write(&python, b"fake").expect("python file");
        python
    }

    /// Resolution driven entirely by the closures, so no real interpreter runs.
    fn resolve(
        cwd: &Path,
        exists: &[&Path],
        provisioning: &[&Path],
        serving: &[&Path],
    ) -> Result<(PathBuf, Vec<String>), String> {
        resolve_dev_python_runtime_with(
            "nvidia-cuda-legacy",
            cwd,
            None,
            |python| exists.contains(&python),
            |python| provisioning.contains(&python),
            |python| serving.contains(&python),
            None,
        )
    }

    #[test]
    fn required_sidecar_modules_probe_psutil() {
        for module in ["psutil", "uvicorn", "fastapi", "PIL", "cv2"] {
            assert!(
                REQUIRED_SIDECAR_MODULES.contains(module),
                "{module} is imported by app.py but not probed before startup"
            );
        }
        assert!(REQUIRED_SIDECAR_MODULES.contains("hasattr(cv2, 'imencode')"));
    }

    #[test]
    fn dev_runtime_waits_on_a_venv_still_provisioning() {
        let temp = tempfile::tempdir().expect("tempdir");
        let python = dev_python(temp.path(), ".venv-mini");
        let (chosen, args) = resolve(temp.path(), &[&python], &[&python], &[])
            .expect("a provisioning venv is returned so the caller can wait");
        assert_eq!(chosen, python);
        assert!(args.is_empty());
    }

    #[test]
    fn dev_runtime_refuses_a_venv_that_cannot_serve() {
        let temp = tempfile::tempdir().expect("tempdir");
        let python = dev_python(temp.path(), ".venv-mini");
        let error = resolve(temp.path(), &[&python], &[], &[])
            .expect_err("a finished but unusable venv must not be spawned");
        assert!(error.contains(&python.display().to_string()), "{error}");
        assert!(
            error.contains("bun --cwd apps/tauri run mini:repair"),
            "{error}"
        );
    }

    #[test]
    fn dev_runtime_skips_a_broken_venv_for_a_servable_one() {
        let temp = tempfile::tempdir().expect("tempdir");
        let broken = dev_python(temp.path(), ".venv-mini-nvidia-cuda-legacy");
        let serving = dev_python(temp.path(), ".venv-mini");
        let (chosen, _) = resolve(temp.path(), &[&broken, &serving], &[], &[&serving])
            .expect("the servable candidate wins");
        assert_eq!(chosen, serving);
    }

    #[test]
    fn dev_runtime_falls_back_to_system_python_when_no_venv_exists() {
        let temp = tempfile::tempdir().expect("tempdir");
        let (program, args) = resolve(temp.path(), &[], &[], &[]).expect("system fallback");
        if cfg!(windows) {
            assert_eq!(
                (program, args),
                (PathBuf::from("py"), vec!["-3.12".to_string()])
            );
        } else {
            assert_eq!((program, args), (PathBuf::from("python3.12"), Vec::new()));
        }
    }

    #[test]
    fn dev_runtime_honors_an_explicit_interpreter_override() {
        let (program, args) = resolve_dev_python_runtime_with(
            "cpu",
            Path::new("."),
            Some("  D:\\py\\python.exe  ".to_string()),
            |_| panic!("an override never inspects candidates"),
            |_| panic!("an override never inspects candidates"),
            |_| panic!("an override never inspects candidates"),
            None,
        )
        .expect("override");
        assert_eq!(program, PathBuf::from("D:\\py\\python.exe"));
        assert!(args.is_empty());
    }

    #[test]
    fn provisioning_wait_accepts_a_venv_that_can_serve_once_the_lock_clears() {
        let python = PathBuf::from(".venv-mini")
            .join("Scripts")
            .join("python.exe");
        let polls = std::cell::Cell::new(0u32);
        tauri::async_runtime::block_on(wait_for_dev_venv_provisioning_with(
            &python,
            Duration::from_secs(10),
            Duration::from_millis(1),
            |_| {
                let attempt = polls.get();
                polls.set(attempt + 1);
                async move { attempt == 0 }
            },
            |_| async { true },
            |_| async {},
        ))
        .expect("a servable venv may start");
        assert_eq!(polls.get(), 2);
    }

    #[test]
    fn provisioning_wait_refuses_a_venv_left_unusable_by_a_failed_install() {
        let python = PathBuf::from(".venv-mini")
            .join("Scripts")
            .join("python.exe");
        let polls = std::cell::Cell::new(0u32);
        let error = tauri::async_runtime::block_on(wait_for_dev_venv_provisioning_with(
            &python,
            Duration::from_secs(10),
            Duration::from_millis(1),
            |_| {
                let attempt = polls.get();
                polls.set(attempt + 1);
                async move { attempt == 0 }
            },
            |_| async { false },
            |_| async {},
        ))
        .expect_err("a failed install must not be spawned");
        assert!(
            error.contains("bun --cwd apps/tauri run mini:repair"),
            "{error}"
        );
        assert_eq!(polls.get(), 2);
    }

    #[test]
    fn provisioning_wait_refuses_a_venv_that_still_cannot_serve_at_timeout() {
        let python = PathBuf::from(".venv-mini")
            .join("Scripts")
            .join("python.exe");
        let error = tauri::async_runtime::block_on(wait_for_dev_venv_provisioning_with(
            &python,
            Duration::ZERO,
            Duration::ZERO,
            |_| async { true },
            |_| async { false },
            |_| async {},
        ))
        .expect_err("timing out on an unusable venv must not spawn it");
        assert!(error.contains(&python.display().to_string()), "{error}");
    }
}
