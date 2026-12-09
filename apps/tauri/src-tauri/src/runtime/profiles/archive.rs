use std::{
    fs::{self, File},
    path::Path,
};

use zip::ZipArchive;

use super::types::RuntimeError;

#[cfg(test)]
pub(super) use crate::runtime::shared::{
    estimate_runtime_install_required_bytes, is_retryable_error,
};

pub(super) fn extract_runtime_archive(
    archive_path: &Path,
    destination_dir: &Path,
) -> Result<(), RuntimeError> {
    fs::create_dir_all(destination_dir)?;
    let file = File::open(archive_path)?;
    let mut archive = ZipArchive::new(file)?;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index)?;
        let Some(enclosed_name) = entry.enclosed_name() else {
            continue;
        };
        let output_path = destination_dir.join(enclosed_name);
        if entry.is_dir() {
            fs::create_dir_all(&output_path)?;
            continue;
        }
        if let Some(parent) = output_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut output = File::create(&output_path)?;
        std::io::copy(&mut entry, &mut output)?;
        #[cfg(unix)]
        if let Some(mode) = entry.unix_mode().filter(|mode| *mode & 0o111 != 0) {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = fs::metadata(&output_path)?.permissions();
            permissions.set_mode(mode);
            fs::set_permissions(&output_path, permissions)?;
        }
    }
    Ok(())
}
