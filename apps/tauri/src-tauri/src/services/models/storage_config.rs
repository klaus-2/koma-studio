use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    error::{AppError, AppResult},
    models::model_manager::DesktopModelStorageConfig,
};

use super::checksum;

pub const MODELS_STORAGE_CONFIG_FILE: &str = "models-storage.json";
const DEFAULT_MODELS_DIR_NAME: &str = "models";

static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct PersistedModelsStorageConfig {
    custom_path: String,
}

pub fn default_models_root_at(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(DEFAULT_MODELS_DIR_NAME)
}

pub fn read_custom_models_root_at(app_data_dir: &Path) -> Option<PathBuf> {
    let config_path = app_data_dir.join(MODELS_STORAGE_CONFIG_FILE);
    let raw = fs::read_to_string(config_path).ok()?;
    let parsed: PersistedModelsStorageConfig = serde_json::from_str(&raw).ok()?;
    let trimmed = parsed.custom_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return None;
    }
    Some(path)
}

pub fn resolve_models_root_at(app_data_dir: &Path) -> PathBuf {
    read_custom_models_root_at(app_data_dir).unwrap_or_else(|| default_models_root_at(app_data_dir))
}

pub fn get_storage_config_at(app_data_dir: &Path) -> DesktopModelStorageConfig {
    let default_root = default_models_root_at(app_data_dir);
    let custom_root = read_custom_models_root_at(app_data_dir);
    let is_custom = custom_root.is_some();
    let active_root = custom_root.unwrap_or_else(|| default_root.clone());

    DesktopModelStorageConfig {
        path: active_root.to_string_lossy().into_owned(),
        default_path: default_root.to_string_lossy().into_owned(),
        is_custom,
    }
}

fn paths_refer_to_same_location(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    match (fs::canonicalize(left), fs::canonicalize(right)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

fn verify_directory_writable(directory: &Path) -> AppResult<()> {
    let probe_path = directory.join(format!(".koma-write-probe-{}.tmp", Uuid::new_v4().simple()));
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&probe_path)
        .map_err(|error| {
            AppError::InvalidPath(format!(
                "Selected folder is not writable ({}): {}",
                directory.display(),
                error
            ))
        })?;
    let write_result = file.write_all(b"koma");
    drop(file);
    let _ = fs::remove_file(&probe_path);
    write_result.map_err(|error| {
        AppError::InvalidPath(format!(
            "Selected folder is not writable ({}): {}",
            directory.display(),
            error
        ))
    })?;
    Ok(())
}

fn write_config_atomically(config_path: &Path, payload: &PersistedModelsStorageConfig) -> AppResult<()> {
    let parent = config_path
        .parent()
        .ok_or_else(|| AppError::InvalidPath("Invalid app data directory.".to_string()))?;
    fs::create_dir_all(parent)?;
    let json = serde_json::to_string_pretty(payload)
        .map_err(|error| AppError::Serialization(error.to_string()))?;
    let seq = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temp_path = parent.join(format!(
        "{MODELS_STORAGE_CONFIG_FILE}.{}.{}.tmp",
        std::process::id(),
        seq
    ));
    fs::write(&temp_path, json)?;
    if config_path.exists()
        && let Err(error) = fs::remove_file(config_path)
    {
        let _ = fs::remove_file(&temp_path);
        return Err(error.into());
    }
    if let Err(error) = fs::rename(&temp_path, config_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(error.into());
    }
    Ok(())
}

pub fn set_custom_models_root_at(
    app_data_dir: &Path,
    candidate: &Path,
) -> AppResult<(DesktopModelStorageConfig, bool)> {
    if !candidate.is_absolute() {
        return Err(AppError::InvalidPath(
            "Models directory must be an absolute path.".to_string(),
        ));
    }

    if let Ok(metadata) = fs::symlink_metadata(candidate) {
        if metadata.file_type().is_symlink() {
            return Err(AppError::InvalidPath(
                "Models directory cannot be a symlink.".to_string(),
            ));
        }
        if !metadata.is_dir() {
            return Err(AppError::InvalidPath(
                "Selected path is a file, not a directory.".to_string(),
            ));
        }
    }

    let previous_root = resolve_models_root_at(app_data_dir);
    fs::create_dir_all(candidate)?;
    checksum::reject_symlink(candidate)?;
    verify_directory_writable(candidate)?;

    let canonical_candidate = fs::canonicalize(candidate).unwrap_or_else(|_| candidate.to_path_buf());
    let default_root = default_models_root_at(app_data_dir);
    let config_path = app_data_dir.join(MODELS_STORAGE_CONFIG_FILE);

    if paths_refer_to_same_location(&canonical_candidate, &default_root) {
        if config_path.exists() {
            fs::remove_file(&config_path)?;
        }
        let next_config = get_storage_config_at(app_data_dir);
        let changed = !paths_refer_to_same_location(&previous_root, &default_root);
        return Ok((next_config, changed));
    }

    let persisted = PersistedModelsStorageConfig {
        custom_path: canonical_candidate.to_string_lossy().into_owned(),
    };
    write_config_atomically(&config_path, &persisted)?;
    let next_config = get_storage_config_at(app_data_dir);
    let changed = !paths_refer_to_same_location(&previous_root, &canonical_candidate);
    Ok((next_config, changed))
}

pub fn reset_custom_models_root_at(
    app_data_dir: &Path,
) -> AppResult<(DesktopModelStorageConfig, bool)> {
    let previous_root = resolve_models_root_at(app_data_dir);
    let default_root = default_models_root_at(app_data_dir);
    let config_path = app_data_dir.join(MODELS_STORAGE_CONFIG_FILE);

    let removed = if config_path.exists() {
        fs::remove_file(&config_path)?;
        true
    } else {
        false
    };

    let next_config = get_storage_config_at(app_data_dir);
    let changed = removed && !paths_refer_to_same_location(&previous_root, &default_root);
    Ok((next_config, changed))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_app_data_models_dir_when_unconfigured() {
        let temp = tempfile::tempdir().unwrap();
        let config = get_storage_config_at(temp.path());
        assert!(!config.is_custom);
        assert_eq!(config.path, temp.path().join("models").to_string_lossy());
        assert_eq!(config.default_path, config.path);
    }

    #[test]
    fn sets_and_resets_custom_models_root() {
        let temp = tempfile::tempdir().unwrap();
        let custom_dir = temp.path().join("custom-vault");

        let (config, changed) = set_custom_models_root_at(temp.path(), &custom_dir).unwrap();
        assert!(changed);
        assert!(config.is_custom);
        assert_eq!(
            fs::canonicalize(&config.path).unwrap(),
            fs::canonicalize(&custom_dir).unwrap()
        );
        assert_eq!(
            fs::canonicalize(resolve_models_root_at(temp.path())).unwrap(),
            fs::canonicalize(&custom_dir).unwrap()
        );

        let (_, changed_again) = set_custom_models_root_at(temp.path(), &custom_dir).unwrap();
        assert!(!changed_again);

        let (reset_config, reset_changed) = reset_custom_models_root_at(temp.path()).unwrap();
        assert!(reset_changed);
        assert!(!reset_config.is_custom);
        assert_eq!(reset_config.path, reset_config.default_path);
    }

    #[test]
    fn rejects_relative_and_file_paths() {
        let temp = tempfile::tempdir().unwrap();
        assert!(set_custom_models_root_at(temp.path(), Path::new("relative/models")).is_err());

        let file_path = temp.path().join("not-a-dir");
        fs::write(&file_path, b"hello").unwrap();
        assert!(set_custom_models_root_at(temp.path(), &file_path).is_err());
    }

    #[test]
    fn selecting_default_directory_clears_custom_flag() {
        let temp = tempfile::tempdir().unwrap();
        let custom_dir = temp.path().join("custom-vault");
        set_custom_models_root_at(temp.path(), &custom_dir).unwrap();

        let default_dir = default_models_root_at(temp.path());
        let (config, changed) = set_custom_models_root_at(temp.path(), &default_dir).unwrap();
        assert!(changed);
        assert!(!config.is_custom);
        assert!(!temp.path().join(MODELS_STORAGE_CONFIG_FILE).exists());
    }
}
