use std::{
    fs::{self, File},
    io::{BufReader, Read},
    path::{Component, Path, PathBuf},
};

use sha2::{Digest, Sha256};

use crate::runtime::shared::RuntimeError;

pub fn sha256_hex_file(path: &Path) -> Result<String, RuntimeError> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn clean_tar_relative_path(raw: &Path) -> Result<PathBuf, RuntimeError> {
    let mut clean = PathBuf::new();
    for component in raw.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => {
                let s = part.to_string_lossy();
                if s.is_empty()
                    || s == ".."
                    || s.contains(':')
                    || s.chars().any(char::is_control)
                    || s.ends_with(' ')
                    || (cfg!(windows) && s.ends_with('.') && s != ".")
                {
                    return Err(RuntimeError::Integrity(format!(
                        "unsafe tar entry path segment: {:?}",
                        raw
                    )));
                }
                clean.push(part);
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(RuntimeError::Integrity(format!(
                    "unsafe tar entry path escapes destination: {:?}",
                    raw
                )));
            }
        }
    }
    Ok(clean)
}

fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Sanitizes Unix file permissions from a tar header: strips setuid/setgid/sticky
/// (`0o7000`) and group/world write bits (`0o022`), preserves execute intent when
/// any execute bit is set, and guarantees owner read/write (plus execute for executables).
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub(crate) fn sanitize_tar_file_mode(raw_mode: u32) -> u32 {
    if (raw_mode & 0o111) != 0 {
        (raw_mode & 0o755) | 0o700
    } else {
        (raw_mode & 0o644) | 0o600
    }
}

/// Sanitizes Unix directory permissions from a tar header: strips special bits and
/// group/world write bits while guaranteeing owner `rwx`.
#[cfg_attr(not(any(unix, test)), allow(dead_code))]
pub(crate) fn sanitize_tar_dir_mode(raw_mode: u32) -> u32 {
    (raw_mode & 0o755) | 0o700
}

fn ensure_real_dest_root(dest_dir: &Path) -> Result<PathBuf, RuntimeError> {
    match fs::symlink_metadata(dest_dir) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err(RuntimeError::Integrity(format!(
                    "tar extraction destination must be a real directory: {}",
                    dest_dir.display()
                )));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(dest_dir)?;
            let meta = fs::symlink_metadata(dest_dir)?;
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err(RuntimeError::Integrity(format!(
                    "tar extraction destination is not a real directory: {}",
                    dest_dir.display()
                )));
            }
        }
        Err(error) => return Err(error.into()),
    }
    Ok(fs::canonicalize(dest_dir)?)
}

fn ensure_safe_dir_components(
    dest_dir: &Path,
    canon_dest: &Path,
    rel_dir: &Path,
) -> Result<PathBuf, RuntimeError> {
    let mut current = dest_dir.to_path_buf();
    for component in rel_dir.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(seg) => {
                current.push(seg);
                match fs::symlink_metadata(&current) {
                    Ok(meta) => {
                        if is_symlink_or_reparse(&meta) {
                            return Err(RuntimeError::Integrity(format!(
                                "refusing symlinked extraction directory component: {}",
                                current.display()
                            )));
                        }
                        if !meta.is_dir() {
                            return Err(RuntimeError::Integrity(format!(
                                "extraction path parent is not a directory: {}",
                                current.display()
                            )));
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        fs::create_dir(&current)?;
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::PermissionsExt;
                            fs::set_permissions(&current, fs::Permissions::from_mode(0o755))?;
                        }
                    }
                    Err(error) => return Err(error.into()),
                }
            }
            _ => {
                return Err(RuntimeError::Integrity(format!(
                    "unsafe extraction directory path: {:?}",
                    rel_dir
                )));
            }
        }
    }
    let canon_dir = fs::canonicalize(&current)?;
    if !canon_dir.starts_with(canon_dest) {
        return Err(RuntimeError::Integrity(format!(
            "extraction directory escapes destination root: {}",
            current.display()
        )));
    }
    Ok(current)
}

fn ensure_existing_regular_target_within_root(
    dest_dir: &Path,
    canon_dest: &Path,
    target_rel: &Path,
) -> Result<PathBuf, RuntimeError> {
    let components: Vec<&std::ffi::OsStr> = target_rel
        .components()
        .filter_map(|component| match component {
            Component::Normal(seg) => Some(seg),
            _ => None,
        })
        .collect();
    if components.is_empty() {
        return Err(RuntimeError::Integrity(format!(
            "tar hardlink target is empty: {:?}",
            target_rel
        )));
    }
    let mut current = dest_dir.to_path_buf();
    for (idx, seg) in components.iter().enumerate() {
        current.push(seg);
        let meta = match fs::symlink_metadata(&current) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(RuntimeError::Integrity(format!(
                    "tar hardlink target missing before link: {:?}",
                    target_rel
                )));
            }
            Err(error) => return Err(error.into()),
        };
        if is_symlink_or_reparse(&meta) {
            return Err(RuntimeError::Integrity(format!(
                "refusing tar hardlink through symlink component: {:?}",
                target_rel
            )));
        }
        let is_last = idx + 1 == components.len();
        if is_last {
            if !meta.file_type().is_file() {
                return Err(RuntimeError::Integrity(format!(
                    "tar hardlink target is not a regular file: {:?}",
                    target_rel
                )));
            }
        } else if !meta.is_dir() {
            return Err(RuntimeError::Integrity(format!(
                "tar hardlink target parent is not a directory: {:?}",
                target_rel
            )));
        }
    }
    let canon_target = fs::canonicalize(&current)?;
    if !canon_target.starts_with(canon_dest) || canon_target == *canon_dest {
        return Err(RuntimeError::Integrity(format!(
            "tar hardlink target escapes destination root: {:?}",
            target_rel
        )));
    }
    Ok(current)
}

fn prepare_regular_output_slot(out_path: &Path) -> Result<(), RuntimeError> {
    match fs::symlink_metadata(out_path) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) {
                return Err(RuntimeError::Integrity(format!(
                    "refusing to overwrite symlink during tar extraction: {}",
                    out_path.display()
                )));
            }
            if !meta.file_type().is_file() {
                return Err(RuntimeError::Integrity(format!(
                    "refusing to overwrite non-regular entry during tar extraction: {}",
                    out_path.display()
                )));
            }
            fs::remove_file(out_path)?;
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

pub fn extract_tar_zst_file(archive_path: &Path, dest_dir: &Path) -> Result<(), RuntimeError> {
    let canon_dest = ensure_real_dest_root(dest_dir)?;
    let file = File::open(archive_path)?;
    let buffered = BufReader::with_capacity(256 * 1024, file);
    let decoder = zstd::stream::read::Decoder::new(buffered)?;
    let mut archive = tar::Archive::new(decoder);

    for entry_res in archive.entries()? {
        let mut entry = entry_res?;
        let header = entry.header();
        let entry_type = header.entry_type();
        #[cfg(unix)]
        let entry_mode = header.mode().unwrap_or(0o644);
        if entry_type.is_pax_global_extensions()
            || entry_type.is_pax_local_extensions()
            || entry_type.is_gnu_longname()
            || entry_type.is_gnu_longlink()
        {
            continue;
        }

        let raw_path = entry.path()?.into_owned();
        let rel_path = clean_tar_relative_path(&raw_path)?;
        if rel_path.as_os_str().is_empty() {
            continue;
        }

        match entry_type {
            tar::EntryType::Directory => {
                let out_path = ensure_safe_dir_components(dest_dir, &canon_dest, &rel_path)?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mode = sanitize_tar_dir_mode(entry_mode);
                    fs::set_permissions(&out_path, fs::Permissions::from_mode(mode))?;
                }
                #[cfg(not(unix))]
                let _ = out_path;
            }
            tar::EntryType::Regular | tar::EntryType::Continuous => {
                if let Some(parent_rel) = rel_path.parent()
                    && !parent_rel.as_os_str().is_empty()
                {
                    ensure_safe_dir_components(dest_dir, &canon_dest, parent_rel)?;
                }
                let out_path = dest_dir.join(&rel_path);
                prepare_regular_output_slot(&out_path)?;
                let mut out_file = File::create(&out_path)?;
                std::io::copy(&mut entry, &mut out_file)?;
                drop(out_file);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mode = sanitize_tar_file_mode(entry_mode);
                    fs::set_permissions(&out_path, fs::Permissions::from_mode(mode))?;
                }
            }
            tar::EntryType::Link => {
                let Some(link_name) = entry.link_name()? else {
                    return Err(RuntimeError::Integrity(format!(
                        "tar hardlink entry missing target: {:?}",
                        rel_path
                    )));
                };
                let target_rel = clean_tar_relative_path(&link_name)?;
                if target_rel.as_os_str().is_empty() {
                    return Err(RuntimeError::Integrity(format!(
                        "tar hardlink target is empty: {:?}",
                        rel_path
                    )));
                }
                let target_abs =
                    ensure_existing_regular_target_within_root(dest_dir, &canon_dest, &target_rel)?;
                if let Some(parent_rel) = rel_path.parent()
                    && !parent_rel.as_os_str().is_empty()
                {
                    ensure_safe_dir_components(dest_dir, &canon_dest, parent_rel)?;
                }
                let out_path = dest_dir.join(&rel_path);
                prepare_regular_output_slot(&out_path)?;
                if let Err(link_error) = fs::hard_link(&target_abs, &out_path) {
                    tracing::debug!(
                        target = %target_abs.display(),
                        dest = %out_path.display(),
                        error = %link_error,
                        "tar hard_link failed; falling back to regular file copy"
                    );
                    fs::copy(&target_abs, &out_path)?;
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let target_mode = fs::symlink_metadata(&target_abs)?.permissions().mode();
                        let mode = sanitize_tar_file_mode(target_mode);
                        fs::set_permissions(&out_path, fs::Permissions::from_mode(mode))?;
                    }
                }
            }
            other => {
                return Err(RuntimeError::Integrity(format!(
                    "unsupported tar entry type {:?} at {:?}",
                    other, rel_path
                )));
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_test_tar_zst<F>(archive_path: &Path, populate: F)
    where
        F: FnOnce(&mut tar::Builder<zstd::stream::write::Encoder<'static, File>>),
    {
        let out = File::create(archive_path).unwrap();
        let encoder = zstd::stream::write::Encoder::new(out, 3).unwrap();
        let mut builder = tar::Builder::new(encoder);
        populate(&mut builder);
        let encoder = builder.into_inner().unwrap();
        encoder.finish().unwrap();
    }

    #[test]
    fn extracts_regular_files_and_hardlinks_safely() {
        let temp = tempfile::tempdir().unwrap();
        let archive_path = temp.path().join("sample.tar.zst");
        let dest_dir = temp.path().join("out");

        write_test_tar_zst(&archive_path, |builder| {
            let mut dir_hdr = tar::Header::new_ustar();
            dir_hdr.set_entry_type(tar::EntryType::Directory);
            dir_hdr.set_mode(0o755);
            dir_hdr.set_size(0);
            dir_hdr.set_cksum();
            builder.append_data(&mut dir_hdr, "pkg", &[][..]).unwrap();

            let payload = b"print('hello layered engine')\n";
            let mut file_hdr = tar::Header::new_ustar();
            file_hdr.set_entry_type(tar::EntryType::Regular);
            file_hdr.set_mode(0o644);
            file_hdr.set_size(payload.len() as u64);
            file_hdr.set_cksum();
            builder
                .append_data(&mut file_hdr, "pkg/a.py", &payload[..])
                .unwrap();

            let mut link_hdr = tar::Header::new_ustar();
            link_hdr.set_entry_type(tar::EntryType::Link);
            link_hdr.set_mode(0o644);
            link_hdr.set_size(0);
            link_hdr.set_link_name("pkg/a.py").unwrap();
            link_hdr.set_cksum();
            builder
                .append_data(&mut link_hdr, "pkg/b.py", &[][..])
                .unwrap();
        });

        extract_tar_zst_file(&archive_path, &dest_dir).unwrap();
        assert_eq!(
            fs::read_to_string(dest_dir.join("pkg/a.py")).unwrap(),
            "print('hello layered engine')\n"
        );
        assert_eq!(
            fs::read_to_string(dest_dir.join("pkg/b.py")).unwrap(),
            "print('hello layered engine')\n"
        );
        assert_eq!(
            sha256_hex_file(&dest_dir.join("pkg/a.py")).unwrap().len(),
            64
        );
    }

    #[test]
    fn rejects_path_traversal_and_symlinks() {
        let temp = tempfile::tempdir().unwrap();
        let archive_path = temp.path().join("evil.tar.zst");
        let dest_dir = temp.path().join("out");

        write_test_tar_zst(&archive_path, |builder| {
            let mut sym = tar::Header::new_ustar();
            sym.set_entry_type(tar::EntryType::Symlink);
            sym.set_mode(0o777);
            sym.set_size(0);
            builder
                .append_link(&mut sym, "bad-link", "/etc/passwd")
                .unwrap();
        });

        assert!(extract_tar_zst_file(&archive_path, &dest_dir).is_err());
        assert!(clean_tar_relative_path(Path::new("../escape.txt")).is_err());
    }

    #[test]
    fn rejects_escaping_hardlinks_dir_hardlinks_and_fifo_entries() {
        let temp = tempfile::tempdir().unwrap();

        // 1. Hardlink escaping dest_dir via `..`
        let escape_tar = temp.path().join("escape-hardlink.tar.zst");
        write_test_tar_zst(&escape_tar, |builder| {
            let mut hdr = tar::Header::new_ustar();
            hdr.set_entry_type(tar::EntryType::Link);
            hdr.set_mode(0o755);
            hdr.set_size(0);
            builder.append_link(&mut hdr, "bin/python", "../outside.bin").unwrap();
        });
        assert!(matches!(
            extract_tar_zst_file(&escape_tar, &temp.path().join("out-escape")),
            Err(RuntimeError::Integrity(_))
        ));

        // 2. Hardlink targeting a directory instead of a regular file
        let dir_link_tar = temp.path().join("dir-hardlink.tar.zst");
        write_test_tar_zst(&dir_link_tar, |builder| {
            let mut dir_hdr = tar::Header::new_ustar();
            dir_hdr.set_entry_type(tar::EntryType::Directory);
            dir_hdr.set_mode(0o755);
            dir_hdr.set_size(0);
            dir_hdr.set_cksum();
            builder.append_data(&mut dir_hdr, "pkg", &[][..]).unwrap();

            let mut link_hdr = tar::Header::new_ustar();
            link_hdr.set_entry_type(tar::EntryType::Link);
            link_hdr.set_mode(0o755);
            link_hdr.set_size(0);
            link_hdr.set_link_name("pkg").unwrap();
            link_hdr.set_cksum();
            builder.append_data(&mut link_hdr, "pkg-link", &[][..]).unwrap();
        });
        assert!(matches!(
            extract_tar_zst_file(&dir_link_tar, &temp.path().join("out-dir-link")),
            Err(RuntimeError::Integrity(_))
        ));

        // 3. FIFO entry must be rejected
        let fifo_tar = temp.path().join("fifo.tar.zst");
        write_test_tar_zst(&fifo_tar, |builder| {
            let mut fifo = tar::Header::new_ustar();
            fifo.set_entry_type(tar::EntryType::Fifo);
            fifo.set_mode(0o644);
            fifo.set_size(0);
            fifo.set_cksum();
            builder.append_data(&mut fifo, "bin/python", &[][..]).unwrap();
        });
        assert!(matches!(
            extract_tar_zst_file(&fifo_tar, &temp.path().join("out-fifo")),
            Err(RuntimeError::Integrity(_))
        ));
    }

    #[test]
    fn sanitizes_unix_tar_modes_stripping_world_write_and_special_bits() {
        assert_eq!(sanitize_tar_file_mode(0o777), 0o755);
        assert_eq!(sanitize_tar_file_mode(0o4755), 0o755);
        assert_eq!(sanitize_tar_file_mode(0o2775), 0o755);
        assert_eq!(sanitize_tar_file_mode(0o700), 0o700);
        assert_eq!(sanitize_tar_file_mode(0o100), 0o700);
        assert_eq!(sanitize_tar_file_mode(0o666), 0o644);
        assert_eq!(sanitize_tar_file_mode(0o600), 0o600);
        assert_eq!(sanitize_tar_dir_mode(0o777), 0o755);
        assert_eq!(sanitize_tar_dir_mode(0o1777), 0o755);
    }

    #[cfg(unix)]
    #[test]
    fn unix_extraction_strips_world_writable_and_preserves_exec_bits() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let archive_path = temp.path().join("perms.tar.zst");
        let dest_dir = temp.path().join("out-perms");
        write_test_tar_zst(&archive_path, |builder| {
            let mut exec_hdr = tar::Header::new_ustar();
            exec_hdr.set_entry_type(tar::EntryType::Regular);
            exec_hdr.set_mode(0o4777);
            exec_hdr.set_size(4);
            exec_hdr.set_cksum();
            builder.append_data(&mut exec_hdr, "bin/python3.12", &b"exec"[..]).unwrap();

            let mut data_hdr = tar::Header::new_ustar();
            data_hdr.set_entry_type(tar::EntryType::Regular);
            data_hdr.set_mode(0o666);
            data_hdr.set_size(4);
            data_hdr.set_cksum();
            builder.append_data(&mut data_hdr, "lib/data.txt", &b"data"[..]).unwrap();
        });

        extract_tar_zst_file(&archive_path, &dest_dir).unwrap();
        let exec_mode = fs::symlink_metadata(dest_dir.join("bin/python3.12"))
            .unwrap()
            .permissions()
            .mode()
            & 0o7777;
        assert_eq!(exec_mode, 0o755);
        let data_mode = fs::symlink_metadata(dest_dir.join("lib/data.txt"))
            .unwrap()
            .permissions()
            .mode()
            & 0o7777;
        assert_eq!(data_mode, 0o644);
    }
}
