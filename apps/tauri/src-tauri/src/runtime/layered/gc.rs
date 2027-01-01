use std::{collections::HashSet, fs, path::Path};

use crate::runtime::shared::RuntimeError;

#[derive(Debug, Default)]
pub struct LayeredGcReport {
    pub removed_dirs: Vec<String>,
}

fn remove_tmp_dirs(parent: &Path, report: &mut LayeredGcReport) {
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if path.is_dir()
            && (name_str.ends_with(".tmp") || name_str.ends_with(".bak"))
            && fs::remove_dir_all(&path).is_ok()
        {
            report
                .removed_dirs
                .push(path.to_string_lossy().into_owned());
        }
    }
}

pub fn sweep_layered_runtimes(
    runtimes_root: &Path,
    keep_engine: Option<(&str, &str, &str)>,
    keep_overlays: &[String],
) -> Result<LayeredGcReport, RuntimeError> {
    let mut report = LayeredGcReport::default();

    let engines_root = runtimes_root.join("engines");
    remove_tmp_dirs(&engines_root, &mut report);
    if let Some((keep_abi, keep_version, keep_profile)) = keep_engine {
        let keep_version_dir = format!("{keep_abi}-{keep_version}");
        let mut other_versions: Vec<(String, std::path::PathBuf)> = Vec::new();
        if let Ok(version_entries) = fs::read_dir(&engines_root) {
            for version_entry in version_entries.flatten() {
                let version_path = version_entry.path();
                if !version_path.is_dir() {
                    continue;
                }
                let version_name = version_entry.file_name().to_string_lossy().into_owned();
                if version_name != keep_version_dir {
                    other_versions.push((version_name, version_path));
                    continue;
                }
                remove_tmp_dirs(&version_path, &mut report);
                if let Ok(profile_entries) = fs::read_dir(&version_path) {
                    for profile_entry in profile_entries.flatten() {
                        let profile_path = profile_entry.path();
                        let profile_name = profile_entry.file_name().to_string_lossy().into_owned();
                        if profile_path.is_dir()
                            && profile_name != keep_profile
                            && fs::remove_dir_all(&profile_path).is_ok()
                        {
                            report
                                .removed_dirs
                                .push(profile_path.to_string_lossy().into_owned());
                        }
                    }
                }
            }
        }
        // Keep the newest previous engine (N-1) for rollback. Order is numeric
        // abi + semver; lexicographic names put 1.10.0 before 1.9.0 and v10 before v2.
        other_versions.sort_by_cached_key(|(name, _)| engine_version_rank(name));
        if other_versions.len() > 1 {
            for (_, stale_path) in other_versions.into_iter().rev().skip(1) {
                if fs::remove_dir_all(&stale_path).is_ok() {
                    report
                        .removed_dirs
                        .push(stale_path.to_string_lossy().into_owned());
                }
            }
        }

        if let Ok(root_entries) = fs::read_dir(runtimes_root) {
            for entry in root_entries.flatten() {
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().into_owned();
                if path.is_dir()
                    && name != "engines"
                    && name != "overlays"
                    && (name.starts_with("1.") || name.ends_with(".tmp"))
                    && fs::remove_dir_all(&path).is_ok()
                {
                    report
                        .removed_dirs
                        .push(path.to_string_lossy().into_owned());
                }
            }
        }
    }

    let overlays_root = runtimes_root.join("overlays");
    remove_tmp_dirs(&overlays_root, &mut report);
    let staged = super::paired_update::staged_metadata(runtimes_root)?;
    let keep_set: HashSet<&str> = keep_overlays
        .iter()
        .map(String::as_str)
        .chain(staged.as_ref().map(|metadata| metadata.overlay_hash.as_str()))
        .filter(|value| !value.trim().is_empty())
        .collect();
    if keep_overlays.iter().any(|hash| !hash.trim().is_empty())
        && let Ok(overlay_entries) = fs::read_dir(&overlays_root)
    {
        for entry in overlay_entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if path.is_dir()
                && !keep_set.contains(name.as_str())
                && fs::remove_dir_all(&path).is_ok()
            {
                report
                    .removed_dirs
                    .push(path.to_string_lossy().into_owned());
            }
        }
    }

    Ok(report)
}

#[derive(Clone, Eq, PartialEq, Ord, PartialOrd)]
enum EngineVersionRank {
    Unparseable(String),
    Parsed(u64, semver::Version, String),
}

fn engine_version_rank(name: &str) -> EngineVersionRank {
    match parse_engine_dir(name) {
        Some((abi, version)) => EngineVersionRank::Parsed(abi, version, name.to_owned()),
        None => EngineVersionRank::Unparseable(name.to_owned()),
    }
}

fn parse_engine_dir(name: &str) -> Option<(u64, semver::Version)> {
    let (abi, version) = name.split_once('-')?;
    let abi_num = parse_engine_abi(abi)?;
    let version = semver::Version::parse(version).ok()?;
    Some((abi_num, version))
}

fn parse_engine_abi(abi: &str) -> Option<u64> {
    let digits = abi.strip_prefix('v').or_else(|| abi.strip_prefix('V'))?;
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sweeps_stale_tmp_old_overlays_and_legacy_dirs_preserving_active() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();

        let active_engine = root.join("engines/v1-1.0.0/nvidia-cuda");
        let previous_engine = root.join("engines/v1-0.9.0/cpu");
        let oldest_engine = root.join("engines/v1-0.8.0/cpu");
        let stale_engine_tmp = root.join("engines/v1-1.0.0/nvidia-cuda.tmp");
        let active_overlay = root.join("overlays/aaaa1111");
        let bundled_overlay = root.join("overlays/bbbb2222");
        let old_overlay = root.join("overlays/cccc3333");
        let legacy_pyinstaller = root.join("1.3.1/nvidia-cuda");

        for dir in [
            &active_engine,
            &previous_engine,
            &oldest_engine,
            &stale_engine_tmp,
            &active_overlay,
            &bundled_overlay,
            &old_overlay,
            &legacy_pyinstaller,
        ] {
            fs::create_dir_all(dir).unwrap();
        }

        let report = sweep_layered_runtimes(
            root,
            Some(("v1", "1.0.0", "nvidia-cuda")),
            &["aaaa1111".to_string(), "bbbb2222".to_string()],
        )
        .unwrap();

        assert!(active_engine.exists());
        assert!(previous_engine.exists());
        assert!(!oldest_engine.exists());
        assert!(active_overlay.exists());
        assert!(bundled_overlay.exists());
        assert!(!stale_engine_tmp.exists());
        assert!(!old_overlay.exists());
        assert!(!root.join("1.3.1").exists());
        assert!(!report.removed_dirs.is_empty());
    }

    #[test]
    fn engine_gc_keeps_numeric_n_minus_one_not_lexicographic_names() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let current = root.join("engines/v1-1.11.0/cpu");
        let patch_ten = root.join("engines/v1-1.10.0/cpu");
        let patch_nine = root.join("engines/v1-1.9.0/cpu");
        let patch_two = root.join("engines/v1-1.2.0/cpu");
        let abi_two = root.join("engines/v2-1.0.0/cpu");
        let abi_ten = root.join("engines/v10-1.0.0/cpu");
        let garbage = root.join("engines/not-an-engine/cpu");
        for dir in [
            &current,
            &patch_ten,
            &patch_nine,
            &patch_two,
            &abi_two,
            &abi_ten,
            &garbage,
        ] {
            fs::create_dir_all(dir).unwrap();
        }

        sweep_layered_runtimes(root, Some(("v1", "1.11.0", "cpu")), &[]).unwrap();

        assert!(current.exists(), "the active engine stays");
        assert!(
            abi_ten.exists(),
            "v10-1.0.0 is the numeric N-1, not v1-1.10.0"
        );
        assert!(!patch_ten.exists());
        assert!(!patch_nine.exists());
        assert!(!patch_two.exists());
        assert!(!abi_two.exists());
        assert!(!garbage.exists(), "an unparseable dir must not displace N-1");
    }

    #[test]
    fn engine_gc_ranks_semver_minor_and_prerelease_tags_within_same_abi() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let current = root.join("engines/v1-1.11.0/cpu");
        let release_ten = root.join("engines/v1-1.10.0/cpu");
        let beta_ten = root.join("engines/v1-1.10.0-beta.10/cpu");
        let beta_two = root.join("engines/v1-1.10.0-beta.2/cpu");
        let release_nine = root.join("engines/v1-1.9.0/cpu");
        let release_two = root.join("engines/v1-1.2.0/cpu");
        for dir in [
            &current,
            &release_ten,
            &beta_ten,
            &beta_two,
            &release_nine,
            &release_two,
        ] {
            fs::create_dir_all(dir).unwrap();
        }

        sweep_layered_runtimes(root, Some(("v1", "1.11.0", "cpu")), &[]).unwrap();

        assert!(current.exists());
        assert!(
            release_ten.exists(),
            "1.10.0 must outrank 1.10.0-beta.10, 1.9.0, and 1.2.0"
        );
        assert!(!beta_ten.exists());
        assert!(!beta_two.exists());
        assert!(!release_nine.exists());
        assert!(!release_two.exists());

        // When only prereleases remain alongside an older release, numeric prerelease wins.
        let temp_pre = tempfile::tempdir().unwrap();
        let pre_root = temp_pre.path();
        let pre_current = pre_root.join("engines/v1-1.11.0/cpu");
        let pre_beta_10 = pre_root.join("engines/v1-1.10.0-beta.10/cpu");
        let pre_beta_2 = pre_root.join("engines/v1-1.10.0-beta.2/cpu");
        let pre_nine = pre_root.join("engines/v1-1.9.0/cpu");
        for dir in [&pre_current, &pre_beta_10, &pre_beta_2, &pre_nine] {
            fs::create_dir_all(dir).unwrap();
        }
        sweep_layered_runtimes(pre_root, Some(("v1", "1.11.0", "cpu")), &[]).unwrap();
        assert!(pre_current.exists());
        assert!(
            pre_beta_10.exists(),
            "1.10.0-beta.10 must outrank 1.10.0-beta.2 and 1.9.0"
        );
        assert!(!pre_beta_2.exists());
        assert!(!pre_nine.exists());
    }
}
