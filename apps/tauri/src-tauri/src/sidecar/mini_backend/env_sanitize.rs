use std::ffi::{OsStr, OsString};

/// Returns `true` for ambient Python, virtualenv, Conda/Mamba, Pyenv, or
/// package-manager environment variables that can hijack or pollute the
/// managed `mini-backend` Python interpreter (for example `PYTHONHOME` set by
/// Linux AppImage `AppRun` or a user's shell).
///
/// Intentionally preserves OS and ML cache/device paths such as
/// `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `CUDA_HOME`,
/// `HF_HOME`, and `TORCH_HOME`.
pub(crate) fn should_strip_sidecar_env_key(key: &OsStr) -> bool {
    let upper = key.to_string_lossy().to_ascii_uppercase();
    upper.starts_with("PYTHON")
        || upper.starts_with("CONDA")
        || upper.starts_with("VIRTUAL_ENV")
        || upper == "VIRTUALENV"
        || upper.starts_with("PYENV")
        || upper.starts_with("PIP_")
        || upper.starts_with("PIPENV_")
        || upper.starts_with("POETRY_")
        || upper.starts_with("UV_PYTHON")
        || upper.starts_with("MAMBA")
        || upper.starts_with("MICROMAMBA")
}

/// Extracts a normalized non-root POSIX `APPDIR` path (when running inside a
/// Linux AppImage) so AppImage-injected `LD_LIBRARY_PATH`, `LD_PRELOAD`, and
/// `PATH` prefixes can be stripped from managed Python child processes without
/// disturbing host entries (such as `/usr/local/cuda/lib64` or `/usr/bin`).
fn normalized_posix_appdir(raw: &OsStr) -> Option<String> {
    let text = raw.to_str()?;
    if !text.starts_with('/') {
        return None;
    }
    let segments = posix_segments(text);
    if segments.is_empty() {
        return None;
    }
    Some(format!("/{}", segments.join("/")))
}

fn posix_segments(path: &str) -> Vec<&str> {
    path.split('/')
        .filter(|seg| !seg.is_empty() && *seg != ".")
        .collect()
}

fn entry_is_inside_appdir(entry: &str, appdir_segments: &[&str]) -> bool {
    if !entry.starts_with('/') || appdir_segments.is_empty() {
        return false;
    }
    let entry_segments = posix_segments(entry);
    entry_segments.len() >= appdir_segments.len()
        && entry_segments[..appdir_segments.len()] == *appdir_segments
}

fn filter_appdir_colon_list(value: &OsStr, appdir_segments: &[&str]) -> Option<OsString> {
    let text = value.to_string_lossy();
    let kept: Vec<&str> = text
        .split(':')
        .filter(|entry| !entry.is_empty() && !entry_is_inside_appdir(entry, appdir_segments))
        .collect();
    if kept.is_empty() {
        None
    } else {
        Some(OsString::from(kept.join(":")))
    }
}

fn filter_appdir_ld_preload(value: &OsStr, appdir_segments: &[&str]) -> Option<OsString> {
    let text = value.to_string_lossy();
    let kept: Vec<&str> = text
        .split(|c: char| c == ':' || c.is_ascii_whitespace())
        .filter(|entry| !entry.is_empty() && !entry_is_inside_appdir(entry, appdir_segments))
        .collect();
    if kept.is_empty() {
        None
    } else {
        Some(OsString::from(kept.join(" ")))
    }
}

/// Finds a valid POSIX `APPDIR` root in `entries`, if present.
pub(crate) fn find_posix_appdir(entries: &[(OsString, OsString)]) -> Option<String> {
    entries
        .iter()
        .find(|(k, _)| k == OsStr::new("APPDIR"))
        .and_then(|(_, v)| normalized_posix_appdir(v))
}

/// Scrubs AppImage `APPDIR`-prefixed entries from `LD_LIBRARY_PATH`,
/// `LD_PRELOAD`, and `PATH` when `appdir_root` is `Some`. Returns `None` if
/// the variable becomes empty and should be omitted completely.
pub(crate) fn sanitize_appdir_loader_env_entry(
    key: &OsStr,
    value: OsString,
    appdir_root: Option<&str>,
) -> Option<OsString> {
    let Some(root) = appdir_root else {
        return Some(value);
    };
    let appdir_segments = posix_segments(root);
    if key == OsStr::new("LD_LIBRARY_PATH") || key == OsStr::new("PATH") {
        filter_appdir_colon_list(&value, &appdir_segments)
    } else if key == OsStr::new("LD_PRELOAD") {
        filter_appdir_ld_preload(&value, &appdir_segments)
    } else {
        Some(value)
    }
}

/// Builds a sanitized base environment for the managed Python sidecar by
/// stripping ambient Python/venv/Conda/Pyenv overrides and scrubbing Linux
/// AppImage `APPDIR` entries from `LD_LIBRARY_PATH`, `LD_PRELOAD`, and `PATH`.
pub(crate) fn sanitize_sidecar_base_env<I, K, V>(base_env: I) -> Vec<(OsString, OsString)>
where
    I: IntoIterator<Item = (K, V)>,
    K: AsRef<OsStr>,
    V: AsRef<OsStr>,
{
    let raw: Vec<(OsString, OsString)> = base_env
        .into_iter()
        .map(|(k, v)| (k.as_ref().to_os_string(), v.as_ref().to_os_string()))
        .collect();
    let appdir_root = find_posix_appdir(&raw);
    let mut out = Vec::with_capacity(raw.len());
    for (key, value) in raw {
        if should_strip_sidecar_env_key(&key) {
            continue;
        }
        if let Some(sanitized) =
            sanitize_appdir_loader_env_entry(&key, value, appdir_root.as_deref())
        {
            out.push((key, sanitized));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::path::Path;

    use super::*;
    use crate::runtime::layered::engine_stage::{
        PythonProbeConfig, build_isolated_python_probe_command_with_env,
    };

    fn to_map(entries: Vec<(OsString, OsString)>) -> HashMap<String, String> {
        entries
            .into_iter()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.to_string_lossy().into_owned(),
                )
            })
            .collect()
    }

    #[test]
    fn strips_appimage_pythonhome_pythonpath_and_ambient_python_vars_while_preserving_xdg_and_ml_homes() {
        let appdir = "/tmp/koma-smoke/tmp/appimage_extracted_abc123";
        let input = vec![
            ("APPDIR", appdir),
            ("PYTHONHOME", "/tmp/koma-smoke/tmp/appimage_extracted_abc123/usr/"),
            ("PYTHONPATH", "/tmp/koma-smoke/tmp/appimage_extracted_abc123/usr/share/pyshared"),
            ("pythonhome", "/lower/case/python"),
            ("PYTHONSTARTUP", "/etc/pythonrc"),
            ("CONDA_PREFIX", "/opt/conda"),
            ("VIRTUAL_ENV", "/home/user/.venv"),
            ("VIRTUALENV", "/home/user/.venv2"),
            ("PYENV_VERSION", "3.11.0"),
            ("PIP_INDEX_URL", "https://example.invalid/simple"),
            ("POETRY_ACTIVE", "1"),
            ("UV_PYTHON", "3.12"),
            ("MAMBA_ROOT_PREFIX", "/opt/mamba"),
            ("MICROMAMBA_EXE", "/usr/bin/micromamba"),
            ("XDG_DATA_HOME", "/tmp/koma-smoke/xdg-data"),
            ("XDG_CACHE_HOME", "/tmp/koma-smoke/xdg-cache"),
            ("XDG_CONFIG_HOME", "/tmp/koma-smoke/xdg-config"),
            ("CUDA_HOME", "/usr/local/cuda"),
            ("HF_HOME", "/data/hf"),
            ("TORCH_HOME", "/data/torch"),
            ("HOME", "/home/tester"),
        ];

        let sanitized = to_map(sanitize_sidecar_base_env(input));

        for stripped in [
            "PYTHONHOME",
            "PYTHONPATH",
            "pythonhome",
            "PYTHONSTARTUP",
            "CONDA_PREFIX",
            "VIRTUAL_ENV",
            "VIRTUALENV",
            "PYENV_VERSION",
            "PIP_INDEX_URL",
            "POETRY_ACTIVE",
            "UV_PYTHON",
            "MAMBA_ROOT_PREFIX",
            "MICROMAMBA_EXE",
        ] {
            assert!(
                !sanitized.contains_key(stripped),
                "ambient var {stripped} must not leak into mini-backend"
            );
        }

        assert_eq!(
            sanitized.get("XDG_DATA_HOME").map(String::as_str),
            Some("/tmp/koma-smoke/xdg-data")
        );
        assert_eq!(
            sanitized.get("XDG_CACHE_HOME").map(String::as_str),
            Some("/tmp/koma-smoke/xdg-cache")
        );
        assert_eq!(
            sanitized.get("XDG_CONFIG_HOME").map(String::as_str),
            Some("/tmp/koma-smoke/xdg-config")
        );
        assert_eq!(
            sanitized.get("CUDA_HOME").map(String::as_str),
            Some("/usr/local/cuda")
        );
        assert_eq!(sanitized.get("HF_HOME").map(String::as_str), Some("/data/hf"));
        assert_eq!(
            sanitized.get("TORCH_HOME").map(String::as_str),
            Some("/data/torch")
        );
        assert_eq!(sanitized.get("HOME").map(String::as_str), Some("/home/tester"));
    }

    #[test]
    fn scrubs_appdir_entries_from_ld_library_path_ld_preload_and_path_preserving_host_entries() {
        let appdir = "/tmp/.mount_KOMA_xyz/";
        let input = vec![
            ("APPDIR", appdir),
            (
                "LD_LIBRARY_PATH",
                "/tmp/.mount_KOMA_xyz/usr/lib/:/tmp/.mount_KOMA_xyz//usr/./lib/x86_64-linux-gnu:/tmp/.mount_KOMA_xyz_other/lib:/usr/local/cuda/lib64:",
            ),
            (
                "LD_PRELOAD",
                "/tmp/.mount_KOMA_xyz/usr/lib/liboverride.so /usr/lib/libhost.so",
            ),
            (
                "PATH",
                "/tmp/.mount_KOMA_xyz/usr/bin:/tmp/.mount_KOMA_xyz/usr/sbin:/usr/local/bin:/usr/bin",
            ),
        ];

        let sanitized = to_map(sanitize_sidecar_base_env(input));

        assert_eq!(
            sanitized.get("LD_LIBRARY_PATH").map(String::as_str),
            Some("/tmp/.mount_KOMA_xyz_other/lib:/usr/local/cuda/lib64")
        );
        assert_eq!(
            sanitized.get("LD_PRELOAD").map(String::as_str),
            Some("/usr/lib/libhost.so")
        );
        assert_eq!(
            sanitized.get("PATH").map(String::as_str),
            Some("/usr/local/bin:/usr/bin")
        );
    }

    #[test]
    fn omits_ld_library_path_and_ld_preload_completely_when_only_appdir_entries_exist() {
        let input = vec![
            ("APPDIR", "/tmp/appimage_extracted_123"),
            (
                "LD_LIBRARY_PATH",
                "/tmp/appimage_extracted_123/usr/lib/:/tmp/appimage_extracted_123/usr/lib/x86_64-linux-gnu/:",
            ),
            ("LD_PRELOAD", "/tmp/appimage_extracted_123/usr/lib/preload.so"),
        ];

        let sanitized = to_map(sanitize_sidecar_base_env(input));
        assert!(!sanitized.contains_key("LD_LIBRARY_PATH"));
        assert!(!sanitized.contains_key("LD_PRELOAD"));
    }

    #[test]
    fn ignores_root_or_non_posix_appdir_values() {
        for bad_appdir in ["", "/", "///", "C:\\Program Files\\KOMA"] {
            let input = vec![
                ("APPDIR", bad_appdir),
                ("LD_LIBRARY_PATH", "/usr/local/cuda/lib64"),
                ("PATH", "/usr/local/bin:/usr/bin"),
            ];
            let sanitized = to_map(sanitize_sidecar_base_env(input));
            assert_eq!(
                sanitized.get("LD_LIBRARY_PATH").map(String::as_str),
                Some("/usr/local/cuda/lib64")
            );
            assert_eq!(
                sanitized.get("PATH").map(String::as_str),
                Some("/usr/local/bin:/usr/bin")
            );
        }
    }

    #[test]
    fn isolated_engine_probe_also_scrubs_appimage_ld_library_path() {
        let input = vec![
            ("APPDIR", "/tmp/appimage_extracted_probe"),
            ("PYTHONHOME", "/tmp/appimage_extracted_probe/usr/"),
            (
                "LD_LIBRARY_PATH",
                "/tmp/appimage_extracted_probe/usr/lib:/usr/local/cuda/lib64:",
            ),
            ("PATH", "/tmp/appimage_extracted_probe/usr/bin:/usr/bin"),
        ];
        let cmd = build_isolated_python_probe_command_with_env(
            Path::new("/tmp/engine"),
            Path::new("/tmp/engine/bin/python3.12"),
            &PythonProbeConfig::default(),
            input,
        );
        let envs: HashMap<String, Option<String>> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|val| val.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert!(!envs.contains_key("PYTHONHOME"));
        assert_eq!(
            envs.get("LD_LIBRARY_PATH"),
            Some(&Some("/usr/local/cuda/lib64".to_string()))
        );
        assert_eq!(envs.get("PATH"), Some(&Some("/usr/bin".to_string())));
    }
}
