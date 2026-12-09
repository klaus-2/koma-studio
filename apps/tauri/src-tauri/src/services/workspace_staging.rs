use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, Runtime};
use uuid::Uuid;
use zip::ZipWriter;

use crate::{
    error::{AppError, AppResult},
    models::workspace::{WorkspaceAssetManifestEntry, WorkspacePackageManifestV1},
    services::workspace::{
        MANIFEST_PATH, MAX_ASSET_BYTES, MAX_MANIFEST_BYTES, PackageReplaceMode, atomic_replace,
        atomic_replace_with_rotation, check_asset_entry_limits, normalize_optional_sha256,
        normalized_manifest, open_workspace_archive, sync_directory, validate_manifest_entries,
        zip_manifest_options, zip_options_for_mime,
    },
};

const STAGING_DIR_NAME: &str = "workspace-staging";
const COPY_BUFFER_BYTES: usize = 64 * 1024;
const STAGED_IO_BUFFER_BYTES: usize = 256 * 1024;
pub const DEFAULT_STAGING_MAX_BYTES: u64 = 1_500 * 1024 * 1024;
const STAGING_MAX_FILE_AGE: Duration = Duration::from_secs(14 * 24 * 60 * 60);
const STAGING_ORPHAN_TMP_MIN_AGE: Duration = Duration::from_secs(300);
#[allow(dead_code)]
pub const SPARSE_TILE_SIZE: usize = 64;

#[allow(dead_code)]
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct SparseTileEntry {
    pub tile_x: u32,
    pub tile_y: u32,
    pub sha256: String,
    pub byte_length: u64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct SparseTileLayerManifest {
    pub width: u32,
    pub height: u32,
    pub tile_size: u32,
    pub tiles: Vec<SparseTileEntry>,
}

#[derive(Debug)]
pub struct StagedExtractedAsset {
    pub entry: WorkspaceAssetManifestEntry,
    pub path: PathBuf,
    pub sha256: String,
}

#[derive(Debug)]
pub struct StagedLoadedWorkspace {
    pub manifest: WorkspacePackageManifestV1,
    pub assets: Vec<StagedExtractedAsset>,
}

pub fn workspace_staging_dir<R: Runtime>(app: &AppHandle<R>) -> AppResult<PathBuf> {
    Ok(app.path().app_cache_dir()?.join(STAGING_DIR_NAME))
}

fn staged_file_path(staging_dir: &Path, sha256: &str) -> PathBuf {
    staging_dir.join(format!("{sha256}.bin"))
}

fn write_new_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = OpenOptions::new().create_new(true).write(true).open(path)?;
    file.write_all(bytes)
}

pub fn stage_raw_bytes(staging_dir: &Path, bytes: &[u8]) -> AppResult<(PathBuf, String)> {
    let length = bytes.len() as u64;
    if length > MAX_ASSET_BYTES {
        return Err(AppError::invalid_input(
            "Workspace contains an oversized asset.",
        ));
    }
    fs::create_dir_all(staging_dir)?;

    let sha256 = hex::encode(Sha256::digest(bytes));
    let target = staged_file_path(staging_dir, &sha256);
    if fs::metadata(&target).is_ok_and(|metadata| metadata.is_file() && metadata.len() == length) {
        return Ok((target, sha256));
    }

    let temp = staging_dir.join(format!(".{sha256}.{}.tmp", Uuid::new_v4()));
    let outcome = write_new_file(&temp, bytes).and_then(|()| match fs::rename(&temp, &target) {
        Ok(()) => Ok(()),
        Err(_)
            if fs::metadata(&target)
                .is_ok_and(|metadata| metadata.is_file() && metadata.len() == length) =>
        {
            let _ = fs::remove_file(&temp);
            Ok(())
        }
        Err(error) => Err(error),
    });
    if let Err(error) = outcome {
        let _ = fs::remove_file(&temp);
        return Err(error.into());
    }
    Ok((target, sha256))
}

fn staged_sha256_from_path(path: &Path) -> Option<String> {
    if path.extension().and_then(|ext| ext.to_str()) != Some("bin") {
        return None;
    }
    let stem = path.file_stem()?.to_str()?;
    normalize_optional_sha256(Some(stem))
}

pub fn write_staged_workspace_package(
    file_path: &Path,
    manifest: &WorkspacePackageManifestV1,
    staged_paths: &[PathBuf],
) -> AppResult<()> {
    write_staged_workspace_package_with_mode(
        file_path,
        manifest,
        staged_paths,
        PackageReplaceMode::RotateBackups,
    )
}

pub fn write_staged_workspace_package_with_mode(
    file_path: &Path,
    manifest: &WorkspacePackageManifestV1,
    staged_paths: &[PathBuf],
    mode: PackageReplaceMode,
) -> AppResult<()> {
    if manifest.package_version != 1 || manifest.document_version != 1 {
        return Err(AppError::Archive(
            "This workspace is not compatible with this application version.".to_owned(),
        ));
    }
    if manifest.assets.len() != staged_paths.len() {
        return Err(AppError::invalid_input(
            "Workspace manifest and asset list have different lengths.",
        ));
    }
    validate_manifest_entries(manifest)?;
    for (entry, path) in manifest.assets.iter().zip(staged_paths) {
        if fs::metadata(path)?.len() != entry.byte_length {
            return Err(AppError::invalid_input(
                "Workspace asset buffer does not match its declared size.",
            ));
        }
    }

    let parent = file_path
        .parent()
        .ok_or_else(|| AppError::invalid_path("Workspace path has no parent directory."))?;
    fs::create_dir_all(parent)?;

    let temp_path = parent.join(format!(
        ".{}.{}.tmp",
        file_path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("workspace.koma"),
        Uuid::new_v4()
    ));

    let operation = (|| -> AppResult<()> {
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temp_path)?;
        let mut writer = ZipWriter::new(BufWriter::with_capacity(STAGED_IO_BUFFER_BYTES, file));

        let mut normalized = normalized_manifest(manifest)?;
        for (entry, source) in normalized.assets.iter_mut().zip(staged_paths) {
            if entry.sha256.is_none() {
                entry.sha256 = staged_sha256_from_path(source);
            }
        }
        let manifest_bytes = serde_json::to_vec(&normalized)?;
        if manifest_bytes.len() as u64 > MAX_MANIFEST_BYTES {
            return Err(AppError::invalid_input(
                "Workspace manifest exceeds the supported size.",
            ));
        }
        writer.start_file(MANIFEST_PATH, zip_manifest_options())?;
        writer.write_all(&manifest_bytes)?;

        for (entry, source) in normalized.assets.iter().zip(staged_paths) {
            writer.start_file(entry.path.as_str(), zip_options_for_mime(&entry.mime_type))?;
            let reader = BufReader::with_capacity(STAGED_IO_BUFFER_BYTES, File::open(source)?);
            let mut limited = reader.take(entry.byte_length.saturating_add(1));
            let copied = std::io::copy(&mut limited, &mut writer)?;
            if copied != entry.byte_length {
                return Err(AppError::invalid_input(
                    "Workspace asset buffer does not match its declared size.",
                ));
            }
        }

        let buf = writer.finish()?;
        let file = buf.into_inner().map_err(|error| error.into_error())?;
        file.sync_all()?;
        drop(file);
        match mode {
            PackageReplaceMode::RotateBackups => {
                atomic_replace_with_rotation(&temp_path, file_path)?;
            }
            PackageReplaceMode::AtomicNoBackup => {
                atomic_replace(&temp_path, file_path)?;
            }
        }
        sync_directory(parent)?;
        Ok(())
    })();

    if operation.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    operation
}

fn verify_reader_sha256(
    mut reader: impl Read,
    expected_length: u64,
    expected_sha256: &str,
) -> AppResult<bool> {
    let mut hasher = Sha256::new();
    let mut total = 0_u64;
    let mut buffer = vec![0_u8; COPY_BUFFER_BYTES];
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        total += read as u64;
    }
    if total != expected_length {
        return Err(AppError::Archive(
            "Workspace asset size does not match its manifest entry.".to_owned(),
        ));
    }
    Ok(hex::encode(hasher.finalize()) == expected_sha256)
}

pub fn read_staged_workspace_package(
    file_path: &Path,
    staging_dir: &Path,
) -> AppResult<StagedLoadedWorkspace> {
    let (mut archive, manifest) = open_workspace_archive(file_path)?;
    fs::create_dir_all(staging_dir)?;

    let mut assets = Vec::with_capacity(manifest.assets.len());
    for entry in &manifest.assets {
        let cached_sha = entry.sha256.as_deref().and_then(|sha| {
            let target = staged_file_path(staging_dir, sha);
            fs::metadata(&target)
                .ok()
                .filter(|metadata| metadata.is_file() && metadata.len() == entry.byte_length)
                .map(|_| (target, sha.to_owned()))
        });

        let (path, sha256) = if let Some((target, expected_sha)) = cached_sha {
            let matched = {
                let source = archive.by_name(&entry.path)?;
                check_asset_entry_limits(
                    source.is_file(),
                    source.size(),
                    source.compressed_size(),
                    entry,
                )?;
                let limited = source.take(entry.byte_length.saturating_add(1));
                verify_reader_sha256(limited, entry.byte_length, &expected_sha)?
            };
            if matched {
                (target, expected_sha)
            } else {
                let source = archive.by_name(&entry.path)?;
                let limited = source.take(entry.byte_length.saturating_add(1));
                stage_reader(staging_dir, limited, entry.byte_length)?
            }
        } else {
            let source = archive.by_name(&entry.path)?;
            check_asset_entry_limits(
                source.is_file(),
                source.size(),
                source.compressed_size(),
                entry,
            )?;
            let limited = source.take(entry.byte_length.saturating_add(1));
            stage_reader(staging_dir, limited, entry.byte_length)?
        };

        assets.push(StagedExtractedAsset {
            entry: entry.clone(),
            path,
            sha256,
        });
    }

    Ok(StagedLoadedWorkspace { manifest, assets })
}

fn stage_reader(
    staging_dir: &Path,
    mut reader: impl Read,
    expected_length: u64,
) -> AppResult<(PathBuf, String)> {
    let temp = staging_dir.join(format!(".{}.tmp", Uuid::new_v4()));
    let outcome = (|| -> AppResult<(PathBuf, String)> {
        let mut hasher = Sha256::new();
        let mut total = 0_u64;
        {
            let file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&temp)?;
            let mut writer = BufWriter::with_capacity(STAGED_IO_BUFFER_BYTES, file);
            let mut buffer = vec![0_u8; COPY_BUFFER_BYTES];
            loop {
                let read = reader.read(&mut buffer)?;
                if read == 0 {
                    break;
                }
                hasher.update(&buffer[..read]);
                writer.write_all(&buffer[..read])?;
                total += read as u64;
            }
            writer.flush()?;
        }
        if total != expected_length {
            return Err(AppError::Archive(
                "Workspace asset size does not match its manifest entry.".to_owned(),
            ));
        }
        let sha256 = hex::encode(hasher.finalize());
        let target = staged_file_path(staging_dir, &sha256);
        if fs::metadata(&target)
            .is_ok_and(|metadata| metadata.is_file() && metadata.len() == expected_length)
        {
            let _ = fs::remove_file(&temp);
            return Ok((target, sha256));
        }
        match fs::rename(&temp, &target) {
            Ok(()) => Ok((target, sha256)),
            Err(_)
                if fs::metadata(&target).is_ok_and(|metadata| {
                    metadata.is_file() && metadata.len() == expected_length
                }) =>
            {
                let _ = fs::remove_file(&temp);
                Ok((target, sha256))
            }
            Err(error) => Err(error.into()),
        }
    })();
    if outcome.is_err() {
        let _ = fs::remove_file(&temp);
    }
    outcome
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct StagingSweepReport {
    pub removed_files: usize,
    pub reclaimed_bytes: u64,
}

pub fn sweep_workspace_staging(
    staging_dir: &Path,
    active_paths: &HashSet<PathBuf>,
    max_total_bytes: u64,
    min_age: Duration,
) -> StagingSweepReport {
    let mut report = StagingSweepReport::default();
    let Ok(entries) = fs::read_dir(staging_dir) else {
        return report;
    };

    let now = SystemTime::now();
    let tmp_min_age = min_age.min(STAGING_ORPHAN_TMP_MIN_AGE);
    let mut total_bin_bytes: u64 = 0;
    let mut evictable: Vec<(PathBuf, SystemTime, u64)> = Vec::new();

    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let modified = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        let age = now.duration_since(modified).unwrap_or(Duration::ZERO);
        let len = metadata.len();

        if name.starts_with('.') && name.ends_with(".tmp") {
            if age >= tmp_min_age && fs::remove_file(&path).is_ok() {
                report.removed_files += 1;
                report.reclaimed_bytes = report.reclaimed_bytes.saturating_add(len);
            }
            continue;
        }

        if !name.ends_with(".bin") {
            continue;
        }

        total_bin_bytes = total_bin_bytes.saturating_add(len);
        if active_paths.contains(&path) {
            continue;
        }
        if let Ok(canonical) = fs::canonicalize(&path) {
            if active_paths.contains(&canonical) {
                continue;
            }
        }
        if age >= min_age {
            evictable.push((path, modified, len));
        }
    }

    evictable.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));

    for (path, modified, len) in evictable {
        let age = now.duration_since(modified).unwrap_or(Duration::ZERO);
        let expired = age >= STAGING_MAX_FILE_AGE;
        if total_bin_bytes <= max_total_bytes && !expired {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total_bin_bytes = total_bin_bytes.saturating_sub(len);
            report.removed_files += 1;
            report.reclaimed_bytes = report.reclaimed_bytes.saturating_add(len);
        }
    }

    report
}

#[allow(dead_code)]
pub fn stage_sparse_rgba_layer(
    staging_dir: &Path,
    width: u32,
    height: u32,
    rgba: &[u8],
) -> AppResult<SparseTileLayerManifest> {
    let expected_len = (width as usize)
        .saturating_mul(height as usize)
        .saturating_mul(4);
    if rgba.len() != expected_len {
        return Err(AppError::invalid_input(
            "RGBA buffer length does not match declared layer dimensions.",
        ));
    }

    let mut tiles = Vec::new();
    let tile_dim = SPARSE_TILE_SIZE;
    let w = width as usize;
    let h = height as usize;

    for y0 in (0..h).step_by(tile_dim) {
        let th = (h - y0).min(tile_dim);
        for x0 in (0..w).step_by(tile_dim) {
            let tw = (w - x0).min(tile_dim);
            let mut tile_buf = Vec::with_capacity(tw * th * 4);
            let mut has_nonzero = false;
            for row in 0..th {
                let start = ((y0 + row) * w + x0) * 4;
                let end = start + tw * 4;
                let slice = &rgba[start..end];
                if !has_nonzero && slice.iter().any(|&b| b != 0) {
                    has_nonzero = true;
                }
                tile_buf.extend_from_slice(slice);
            }
            if !has_nonzero {
                continue;
            }
            let (_path, sha256) = stage_raw_bytes(staging_dir, &tile_buf)?;
            tiles.push(SparseTileEntry {
                tile_x: (x0 / tile_dim) as u32,
                tile_y: (y0 / tile_dim) as u32,
                sha256,
                byte_length: tile_buf.len() as u64,
            });
        }
    }

    Ok(SparseTileLayerManifest {
        width,
        height,
        tile_size: SPARSE_TILE_SIZE as u32,
        tiles,
    })
}

#[allow(dead_code)]
pub fn materialize_sparse_rgba_layer(
    staging_dir: &Path,
    manifest: &SparseTileLayerManifest,
) -> AppResult<Vec<u8>> {
    let w = manifest.width as usize;
    let h = manifest.height as usize;
    let tile_dim = manifest.tile_size.max(1) as usize;
    let mut canvas = vec![0_u8; w.saturating_mul(h).saturating_mul(4)];

    for entry in &manifest.tiles {
        let tile_path = staged_file_path(staging_dir, &entry.sha256);
        let tile_bytes = fs::read(&tile_path)?;
        let x0 = (entry.tile_x as usize).saturating_mul(tile_dim);
        let y0 = (entry.tile_y as usize).saturating_mul(tile_dim);
        if x0 >= w || y0 >= h {
            continue;
        }
        let tw = (w - x0).min(tile_dim);
        let th = (h - y0).min(tile_dim);
        if tile_bytes.len() != tw * th * 4 {
            return Err(AppError::Archive(
                "Sparse tile size mismatch during materialization.".to_owned(),
            ));
        }
        for row in 0..th {
            let src_start = row * tw * 4;
            let dst_start = ((y0 + row) * w + x0) * 4;
            canvas[dst_start..dst_start + tw * 4]
                .copy_from_slice(&tile_bytes[src_start..src_start + tw * 4]);
        }
    }

    Ok(canvas)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::workspace::read_workspace_package;

    fn manifest(byte_length: u64) -> WorkspacePackageManifestV1 {
        WorkspacePackageManifestV1 {
            package_version: 1,
            exported_at: "2026-05-20T00:00:00.000Z".to_owned(),
            app: "koma-studio".to_owned(),
            document_version: 1,
            document: serde_json::json!({ "version": 1 }),
            assets: vec![WorkspaceAssetManifestEntry {
                id: "asset-1".to_owned(),
                path: "assets/page.png".to_owned(),
                file_name: "page.png".to_owned(),
                mime_type: "image/png".to_owned(),
                byte_length,
                sha256: None,
            }],
        }
    }

    #[test]
    fn staging_identical_bytes_reuses_the_content_addressed_file() {
        let temp = tempfile::tempdir().unwrap();
        let (first_path, first_sha) = stage_raw_bytes(temp.path(), b"abcd").unwrap();
        let (second_path, second_sha) = stage_raw_bytes(temp.path(), b"abcd").unwrap();

        assert_eq!(first_path, second_path);
        assert_eq!(first_sha, second_sha);
        assert_eq!(fs::read(&first_path).unwrap(), b"abcd");
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
    }

    #[test]
    fn staged_package_roundtrips_and_stays_readable_by_the_buffered_reader() {
        let temp = tempfile::tempdir().unwrap();
        let staging = temp.path().join("staging");
        let reload_staging = temp.path().join("reload");
        let package = temp.path().join("out.koma");

        let (staged_path, sha256) = stage_raw_bytes(&staging, &[1, 2, 3, 4]).unwrap();
        write_staged_workspace_package(&package, &manifest(4), &[staged_path]).unwrap();

        let buffered = read_workspace_package(&package).unwrap();
        assert_eq!(buffered.assets[0].buffer, vec![1, 2, 3, 4]);

        let reloaded = read_staged_workspace_package(&package, &reload_staging).unwrap();
        assert_eq!(reloaded.assets.len(), 1);
        assert_eq!(reloaded.assets[0].sha256, sha256);
        assert_eq!(
            fs::read(&reloaded.assets[0].path).unwrap(),
            vec![1, 2, 3, 4]
        );
        assert_eq!(reloaded.manifest.assets[0].path, "assets/page.png");
    }

    #[test]
    fn length_mismatch_is_rejected_without_creating_the_package() {
        let temp = tempfile::tempdir().unwrap();
        let package = temp.path().join("out.koma");
        let (staged_path, _) =
            stage_raw_bytes(&temp.path().join("staging"), &[1, 2, 3, 4]).unwrap();

        let error =
            write_staged_workspace_package(&package, &manifest(5), &[staged_path]).unwrap_err();

        assert!(matches!(error, AppError::InvalidInput(_)));
        assert!(!package.exists());
    }

    #[test]
    fn incompatible_versions_are_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let package = temp.path().join("out.koma");
        let mut incompatible = manifest(4);
        incompatible.package_version = 2;
        let (staged_path, _) =
            stage_raw_bytes(&temp.path().join("staging"), &[1, 2, 3, 4]).unwrap();

        let error =
            write_staged_workspace_package(&package, &incompatible, &[staged_path]).unwrap_err();

        assert!(matches!(error, AppError::Archive(_)));
    }

    #[test]
    fn reloading_the_same_package_into_the_same_staging_dir_reuses_files() {
        let temp = tempfile::tempdir().unwrap();
        let staging = temp.path().join("staging");
        let package = temp.path().join("out.koma");

        let (staged_path, sha256) = stage_raw_bytes(&staging, &[10, 20, 30, 40]).unwrap();
        write_staged_workspace_package(&package, &manifest(4), &[staged_path]).unwrap();

        let first = read_staged_workspace_package(&package, &staging).unwrap();
        let second = read_staged_workspace_package(&package, &staging).unwrap();

        assert_eq!(first.assets[0].sha256, sha256);
        assert_eq!(second.assets[0].sha256, sha256);
        assert_eq!(first.assets[0].path, second.assets[0].path);
        let entries: Vec<_> = fs::read_dir(&staging)
            .unwrap()
            .map(|entry| entry.unwrap())
            .collect();
        assert_eq!(entries.len(), 1);
    }

    #[test]
    fn sparse_tiles_deduplicate_and_materialize_exact_pixels() {
        let temp = tempfile::tempdir().unwrap();
        let staging = temp.path().join("sparse");
        let w = 128_u32;
        let h = 128_u32;
        let mut rgba = vec![0_u8; (w * h * 4) as usize];
        for y in 0..64 {
            for x in 0..64 {
                let p1 = (y * 128 + x) * 4;
                rgba[p1] = 200;
                rgba[p1 + 3] = 255;
                let p2 = (y * 128 + (x + 64)) * 4;
                rgba[p2] = 200;
                rgba[p2 + 3] = 255;
            }
        }
        let manifest = stage_sparse_rgba_layer(&staging, w, h, &rgba).unwrap();
        assert_eq!(manifest.tiles.len(), 2);
        assert_eq!(manifest.tiles[0].sha256, manifest.tiles[1].sha256);
        let entries: Vec<_> = fs::read_dir(&staging).unwrap().collect();
        assert_eq!(entries.len(), 1);

        let restored = materialize_sparse_rgba_layer(&staging, &manifest).unwrap();
        assert_eq!(restored, rgba);
    }

    #[test]
    fn staged_package_stores_png_uncompressed_and_deflates_manifest() {
        let temp = tempfile::tempdir().unwrap();
        let staging = temp.path().join("staging");
        let package = temp.path().join("smart.koma");

        let (staged_path, _) = stage_raw_bytes(&staging, &[137, 80, 78, 71, 1, 2, 3, 4]).unwrap();
        write_staged_workspace_package(&package, &manifest(8), &[staged_path]).unwrap();

        let file = File::open(&package).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        assert_eq!(
            archive.by_name(MANIFEST_PATH).unwrap().compression(),
            zip::CompressionMethod::Deflated
        );
        assert_eq!(
            archive.by_name("assets/page.png").unwrap().compression(),
            zip::CompressionMethod::Stored
        );
    }

    #[test]
    fn export_mode_writes_without_creating_workspace_backups() {
        let temp = tempfile::tempdir().unwrap();
        let staging = temp.path().join("staging");
        let export_path = temp.path().join("chapter.koma");
        let (staged_path, _) = stage_raw_bytes(&staging, &[1, 2, 3, 4]).unwrap();

        write_staged_workspace_package_with_mode(
            &export_path,
            &manifest(4),
            std::slice::from_ref(&staged_path),
            PackageReplaceMode::AtomicNoBackup,
        )
        .unwrap();
        write_staged_workspace_package_with_mode(
            &export_path,
            &manifest(4),
            std::slice::from_ref(&staged_path),
            PackageReplaceMode::AtomicNoBackup,
        )
        .unwrap();

        assert!(!temp.path().join(crate::services::workspace::WORKSPACE_BACKUP_DIR_NAME).exists());
    }

    #[test]
    fn sweep_workspace_staging_removes_orphan_tmp_and_oldest_bins_preserving_active() {
        let temp = tempfile::tempdir().unwrap();
        let staging = temp.path();

        let old_tmp = staging.join(".orphan.tmp");
        fs::write(&old_tmp, b"tmp").unwrap();
        let old_bin = staging.join("1111111111111111111111111111111111111111111111111111111111111111.bin");
        fs::write(&old_bin, vec![1_u8; 64]).unwrap();
        let active_bin = staging.join("2222222222222222222222222222222222222222222222222222222222222222.bin");
        fs::write(&active_bin, vec![2_u8; 64]).unwrap();

        let mut active = HashSet::new();
        active.insert(active_bin.clone());

        let report = sweep_workspace_staging(staging, &active, 64, Duration::ZERO);
        assert_eq!(report.removed_files, 2);
        assert!(!old_tmp.exists());
        assert!(!old_bin.exists());
        assert!(active_bin.exists());
    }

    fn write_raw_koma_zip(
        package_path: &Path,
        manifest: &WorkspacePackageManifestV1,
        zip_asset: Option<(&str, &[u8])>,
    ) {
        let file = File::create(package_path).unwrap();
        let mut writer = ZipWriter::new(file);
        writer
            .start_file(MANIFEST_PATH, zip_manifest_options())
            .unwrap();
        writer
            .write_all(&serde_json::to_vec(manifest).unwrap())
            .unwrap();
        if let Some((asset_path, bytes)) = zip_asset {
            writer
                .start_file(asset_path, zip_options_for_mime("image/png"))
                .unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap();
    }

    #[test]
    fn cache_hit_with_divergent_zip_bytes_loads_actual_package_content_and_sha() {
        let temp = tempfile::tempdir().unwrap();
        let staging = temp.path().join("staging");
        let package = temp.path().join("divergent.koma");

        let cached_bytes = b"orig-img";
        let actual_bytes = b"new!-img";
        let (cached_path, cached_sha) = stage_raw_bytes(&staging, cached_bytes).unwrap();
        let actual_sha = hex::encode(Sha256::digest(actual_bytes));
        assert_ne!(cached_sha, actual_sha);

        let mut declared = manifest(cached_bytes.len() as u64);
        declared.assets[0].sha256 = Some(cached_sha.clone());
        write_raw_koma_zip(&package, &declared, Some(("assets/page.png", actual_bytes)));

        let loaded = read_staged_workspace_package(&package, &staging).unwrap();
        assert_eq!(loaded.assets.len(), 1);
        assert_eq!(loaded.assets[0].sha256, actual_sha);
        assert_ne!(loaded.assets[0].path, cached_path);
        assert_eq!(fs::read(&loaded.assets[0].path).unwrap(), actual_bytes);
        assert_eq!(fs::read(&cached_path).unwrap(), cached_bytes);
    }

    #[test]
    fn cache_hit_still_enforces_zip_entry_limits_and_presence() {
        let temp = tempfile::tempdir().unwrap();
        let staging = temp.path().join("staging");
        let bad_size_pkg = temp.path().join("bad-size.koma");
        let missing_entry_pkg = temp.path().join("missing-entry.koma");

        let cached_bytes = b"orig-img";
        let (_, cached_sha) = stage_raw_bytes(&staging, cached_bytes).unwrap();

        let mut declared = manifest(cached_bytes.len() as u64);
        declared.assets[0].sha256 = Some(cached_sha);

        write_raw_koma_zip(
            &bad_size_pkg,
            &declared,
            Some(("assets/page.png", b"wrong-size!!")),
        );
        let size_err = read_staged_workspace_package(&bad_size_pkg, &staging).unwrap_err();
        assert!(matches!(size_err, AppError::Archive(_)));

        write_raw_koma_zip(&missing_entry_pkg, &declared, None);
        assert!(read_staged_workspace_package(&missing_entry_pkg, &staging).is_err());
    }

    #[test]
    fn valid_cache_hit_reuses_staged_file_and_package_without_sha_still_loads() {
        let temp = tempfile::tempdir().unwrap();
        let staging = temp.path().join("staging");
        let valid_pkg = temp.path().join("valid.koma");
        let unhashed_pkg = temp.path().join("unhashed.koma");

        let bytes = b"same-img";
        let (cached_path, expected_sha) = stage_raw_bytes(&staging, bytes).unwrap();

        let mut with_sha = manifest(bytes.len() as u64);
        with_sha.assets[0].sha256 = Some(expected_sha.clone());
        write_raw_koma_zip(&valid_pkg, &with_sha, Some(("assets/page.png", bytes)));

        let hit = read_staged_workspace_package(&valid_pkg, &staging).unwrap();
        assert_eq!(hit.assets[0].path, cached_path);
        assert_eq!(hit.assets[0].sha256, expected_sha);
        assert_eq!(fs::read(&hit.assets[0].path).unwrap(), bytes);
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 1);

        let without_sha = manifest(bytes.len() as u64);
        write_raw_koma_zip(
            &unhashed_pkg,
            &without_sha,
            Some(("assets/page.png", bytes)),
        );

        let loaded = read_staged_workspace_package(&unhashed_pkg, &staging).unwrap();
        assert_eq!(loaded.assets[0].path, cached_path);
        assert_eq!(loaded.assets[0].sha256, expected_sha);
        assert_eq!(fs::read(&loaded.assets[0].path).unwrap(), bytes);
    }
}
