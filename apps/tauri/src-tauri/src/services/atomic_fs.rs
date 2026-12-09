use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use serde::Serialize;
use uuid::Uuid;

use crate::error::{AppError, AppResult};

#[cfg(unix)]
pub fn sync_directory(path: &Path) -> AppResult<()> {
    std::fs::File::open(path)?.sync_all()?;
    Ok(())
}

#[cfg(not(unix))]
pub fn sync_directory(_path: &Path) -> AppResult<()> {
    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub fn replace_file(source: &Path, destination: &Path) -> AppResult<()> {
    fs::rename(source, destination)?;
    Ok(())
}

#[cfg(target_os = "windows")]
pub fn replace_file(source: &Path, destination: &Path) -> AppResult<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let source: Vec<u16> = source
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let destination: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let result = unsafe {
        windows_sys::Win32::Storage::FileSystem::MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if result == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

pub fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> AppResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::invalid_path("Atomic write path has no parent directory."))?;
    fs::create_dir_all(parent)?;
    let temp_path = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("file"),
        Uuid::new_v4()
    ));

    let operation = (|| -> AppResult<()> {
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        replace_file(&temp_path, path)?;
        sync_directory(parent)?;
        Ok(())
    })();

    if operation.is_err()
        && let Err(error) = fs::remove_file(&temp_path)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(
            error_kind = ?error.kind(),
            "temporary atomic write file cleanup failed"
        );
    }

    operation
}

pub fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> AppResult<()> {
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|error| AppError::Serialization(error.to_string()))?;
    write_bytes_atomic(path, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_and_overwrites_bytes_atomically() {
        let root = std::env::temp_dir().join(format!("koma-atomic-fs-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("value.json");
        write_bytes_atomic(&path, br#"{"ok":false}"#).unwrap();
        write_bytes_atomic(&path, br#"{"ok":true}"#).unwrap();
        assert_eq!(fs::read(&path).unwrap(), br#"{"ok":true}"#);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn writes_json_atomically() {
        let root = std::env::temp_dir().join(format!("koma-atomic-json-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("value.json");
        write_json_atomic(&path, &serde_json::json!({ "ok": true })).unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(parsed["ok"], true);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cleans_up_temp_file_when_replace_fails() {
        let root = std::env::temp_dir().join(format!("koma-atomic-cleanup-{}", Uuid::new_v4()));
        let target_dir = root.join("target-is-dir");
        fs::create_dir_all(&target_dir).unwrap();

        let err = write_bytes_atomic(&target_dir, b"payload");
        assert!(err.is_err());

        let leftovers: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "expected no .tmp leftovers: {leftovers:?}");
        fs::remove_dir_all(root).unwrap();
    }
}
