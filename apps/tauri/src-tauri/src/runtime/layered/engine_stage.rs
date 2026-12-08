use std::{
    fs,
    path::{Path, PathBuf},
};

use crate::runtime::profiles::RuntimeError;

use super::super::tar_zst::extract_tar_zst_file;

pub(crate) fn extract_layered_engine_parts(
    part_paths: &[PathBuf],
    temp_extract_dir: &Path,
    python_rel: &Path,
) -> Result<PathBuf, RuntimeError> {
    if temp_extract_dir.exists() {
        fs::remove_dir_all(temp_extract_dir)?;
    }
    let extracted = (|| -> Result<PathBuf, RuntimeError> {
        for part_path in part_paths {
            extract_tar_zst_file(part_path, temp_extract_dir)?;
        }
        let staged_python = temp_extract_dir.join(python_rel);
        if !staged_python.is_file() {
            return Err(RuntimeError::Integrity(format!(
                "extracted engine missing python entry: {}",
                python_rel.display()
            )));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&staged_python)?.permissions();
            if perms.mode() & 0o111 == 0 {
                perms.set_mode(perms.mode() | 0o755);
                fs::set_permissions(&staged_python, perms)?;
            }
        }
        Ok(staged_python)
    })();
    if extracted.is_err() {
        let _ = fs::remove_dir_all(temp_extract_dir);
    }
    extracted
}
