use std::{
    fs::{self, Metadata},
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::{
    commands::images::{encode_thumbnail_png, validate_thumbnail_max_dim},
    error::AppError,
};

const CACHE_DIR_NAME: &str = "koma-thumbs";
const THUMB_QUERY_KEY: &str = "thumb";
pub(crate) const DEFAULT_THUMBNAIL_CACHE_MAX_BYTES: u64 = 128 * 1024 * 1024;
pub(crate) const THUMBNAIL_DECODE_CONCURRENCY: usize = 4;

/// Shared decode budget for `koma-image://...?thumb=` and `desktop-api:images:thumbnail`.
pub(crate) static THUMBNAIL_DECODE_SEMAPHORE: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(THUMBNAIL_DECODE_CONCURRENCY)));

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ThumbnailSweepReport {
    pub removed_files: usize,
    pub reclaimed_bytes: u64,
}

pub(crate) fn sweep_thumbnail_cache(
    cache_root: &Path,
    max_bytes: u64,
    max_age: Duration,
) -> ThumbnailSweepReport {
    let directory = cache_root.join(CACHE_DIR_NAME);
    let Ok(entries) = fs::read_dir(&directory) else {
        return ThumbnailSweepReport::default();
    };

    let now = SystemTime::now();
    let mut report = ThumbnailSweepReport::default();
    let mut live: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut total_bytes: u64 = 0;

    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let len = metadata.len();
        let modified = metadata.modified().unwrap_or(UNIX_EPOCH);
        let is_tmp = path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.ends_with(".tmp"));
        let is_expired = now
            .duration_since(modified)
            .map(|age| age > max_age)
            .unwrap_or(false);

        if is_tmp || is_expired {
            if fs::remove_file(&path).is_ok() {
                report.removed_files += 1;
                report.reclaimed_bytes = report.reclaimed_bytes.saturating_add(len);
            }
            continue;
        }

        total_bytes = total_bytes.saturating_add(len);
        live.push((path, len, modified));
    }

    if total_bytes > max_bytes {
        live.sort_by_key(|(_, _, modified)| *modified);
        for (path, len, _) in live {
            if total_bytes <= max_bytes {
                break;
            }
            if fs::remove_file(&path).is_ok() {
                total_bytes = total_bytes.saturating_sub(len);
                report.removed_files += 1;
                report.reclaimed_bytes = report.reclaimed_bytes.saturating_add(len);
            }
        }
    }

    report
}

pub(crate) fn parse_thumb_query(query: Option<&str>) -> Result<Option<u32>, AppError> {
    let Some(query) = query else {
        return Ok(None);
    };
    for pair in query.split('&') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        if key != THUMB_QUERY_KEY {
            continue;
        }
        let max_dim = value
            .parse::<u32>()
            .map_err(|_| AppError::InvalidInput("Invalid thumbnail size.".to_owned()))?;
        return validate_thumbnail_max_dim(max_dim).map(Some);
    }
    Ok(None)
}

pub(crate) fn modified_nanos(metadata: &Metadata) -> u128 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

pub(crate) fn thumbnail_weak_etag(metadata: &Metadata, max_dim: u32) -> String {
    format!(
        "W/\"t-{:x}-{:x}-{:x}\"",
        metadata.len(),
        modified_nanos(metadata),
        max_dim
    )
}

fn cache_key_from_stat(source_path: &Path, len: u64, modified_nanos: u128, max_dim: u32) -> String {
    let mut hasher = Sha256::new();
    hasher.update(source_path.to_string_lossy().as_bytes());
    hasher.update(len.to_le_bytes());
    hasher.update(modified_nanos.to_le_bytes());
    hasher.update(max_dim.to_le_bytes());
    hex::encode(hasher.finalize())
}

pub(crate) fn read_cached_thumbnail(
    source_path: &Path,
    metadata: &Metadata,
    max_dim: u32,
    cache_dir: Option<&Path>,
) -> Option<Vec<u8>> {
    let root = cache_dir?;
    fs::read(cache_file_path(source_path, metadata, max_dim, root)).ok()
}

pub(crate) fn load_or_generate_thumbnail(
    source_path: &Path,
    metadata: &Metadata,
    max_dim: u32,
    cache_dir: Option<&Path>,
) -> Result<Vec<u8>, AppError> {
    if let Some(cached) = read_cached_thumbnail(source_path, metadata, max_dim, cache_dir) {
        return Ok(cached);
    }
    generate_and_persist(source_path, metadata, max_dim, cache_dir)
}

/// Disk-cache hits return without a permit. Cache misses wait on `semaphore`
/// as an async future, then re-check the cache inside the blocking decode.
pub(crate) async fn load_or_generate_thumbnail_with_semaphore(
    semaphore: &Arc<Semaphore>,
    source_path: &Path,
    len: u64,
    modified_nanos: u128,
    max_dim: u32,
    cache_dir: Option<&Path>,
) -> Result<Vec<u8>, AppError> {
    if let Some(cached) =
        read_cached_stat_async(source_path, len, modified_nanos, max_dim, cache_dir).await
    {
        return Ok(cached);
    }
    run_decode_with_permit(
        semaphore,
        source_path.to_path_buf(),
        len,
        modified_nanos,
        max_dim,
        cache_dir.map(Path::to_path_buf),
        decode_after_permit,
    )
    .await
}

async fn run_decode_with_permit<F>(
    semaphore: &Arc<Semaphore>,
    path: PathBuf,
    len: u64,
    modified_nanos: u128,
    max_dim: u32,
    root: Option<PathBuf>,
    decode: F,
) -> Result<Vec<u8>, AppError>
where
    F: FnOnce(&Path, u64, u128, u32, Option<&Path>) -> Result<Vec<u8>, AppError> + Send + 'static,
{
    let permit = Arc::clone(semaphore)
        .acquire_owned()
        .await
        .map_err(|_| AppError::internal("thumbnail", "semaphore closed"))?;
    let joined = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        decode(&path, len, modified_nanos, max_dim, root.as_deref())
    })
    .await;
    joined.map_err(|error| AppError::internal("thumbnail", error))?
}

pub(crate) async fn load_or_generate_thumbnail_bounded(
    source_path: &Path,
    metadata: &Metadata,
    max_dim: u32,
    cache_dir: Option<&Path>,
) -> Result<Vec<u8>, AppError> {
    load_or_generate_thumbnail_with_semaphore(
        &THUMBNAIL_DECODE_SEMAPHORE,
        source_path,
        metadata.len(),
        modified_nanos(metadata),
        max_dim,
        cache_dir,
    )
    .await
}

async fn read_cached_stat_async(
    source_path: &Path,
    len: u64,
    modified_nanos: u128,
    max_dim: u32,
    cache_dir: Option<&Path>,
) -> Option<Vec<u8>> {
    let root = cache_dir?;
    tokio::fs::read(cache_file_path_from_stat(
        source_path,
        len,
        modified_nanos,
        max_dim,
        root,
    ))
    .await
    .ok()
}

fn read_cached_stat(
    source_path: &Path,
    len: u64,
    modified_nanos: u128,
    max_dim: u32,
    cache_dir: Option<&Path>,
) -> Option<Vec<u8>> {
    let root = cache_dir?;
    fs::read(cache_file_path_from_stat(
        source_path,
        len,
        modified_nanos,
        max_dim,
        root,
    ))
    .ok()
}

fn decode_after_permit(
    source_path: &Path,
    len: u64,
    modified_nanos: u128,
    max_dim: u32,
    cache_dir: Option<&Path>,
) -> Result<Vec<u8>, AppError> {
    if let Some(cached) = read_cached_stat(source_path, len, modified_nanos, max_dim, cache_dir) {
        return Ok(cached);
    }
    let metadata = fs::metadata(source_path)?;
    load_or_generate_thumbnail(source_path, &metadata, max_dim, cache_dir)
}

pub(crate) fn cache_file_path(
    source_path: &Path,
    metadata: &Metadata,
    max_dim: u32,
    cache_dir: &Path,
) -> PathBuf {
    cache_file_path_from_stat(
        source_path,
        metadata.len(),
        modified_nanos(metadata),
        max_dim,
        cache_dir,
    )
}

pub(crate) fn cache_file_path_from_stat(
    source_path: &Path,
    len: u64,
    modified_nanos: u128,
    max_dim: u32,
    cache_dir: &Path,
) -> PathBuf {
    cache_dir.join(CACHE_DIR_NAME).join(format!(
        "{}.png",
        cache_key_from_stat(source_path, len, modified_nanos, max_dim)
    ))
}

fn generate_and_persist(
    source_path: &Path,
    metadata: &Metadata,
    max_dim: u32,
    cache_dir: Option<&Path>,
) -> Result<Vec<u8>, AppError> {
    let png = encode_thumbnail_png(source_path, max_dim)?;
    let Some(root) = cache_dir else {
        return Ok(png);
    };
    let directory = root.join(CACHE_DIR_NAME);
    let target = cache_file_path(source_path, metadata, max_dim, root);
    if let Err(error) = persist(&directory, &target, &png) {
        tracing::warn!(error_kind = ?error.kind(), "thumbnail cache write failed");
    }
    Ok(png)
}

fn persist(directory: &Path, target: &Path, png: &[u8]) -> std::io::Result<()> {
    fs::create_dir_all(directory)?;
    let temp = directory.join(format!(".{}.tmp", Uuid::new_v4()));
    let outcome = fs::File::create(&temp)
        .and_then(|mut file| file.write_all(png))
        .and_then(|()| match fs::rename(&temp, target) {
            Ok(()) => Ok(()),
            Err(_) if target.is_file() => {
                let _ = fs::remove_file(&temp);
                Ok(())
            }
            Err(error) => Err(error),
        });
    if outcome.is_err() {
        let _ = fs::remove_file(&temp);
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::media::{MediaKind, MediaScope, serve_with_cache};
    use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tauri::http::{Method, Request, StatusCode, header};

    fn thumb_request(
        method: Method,
        path: &Path,
        query: &str,
        headers: &[(&str, &str)],
    ) -> Request<Vec<u8>> {
        let encoded = utf8_percent_encode(&path.to_string_lossy(), NON_ALPHANUMERIC).to_string();
        let mut builder = Request::builder()
            .method(method)
            .uri(format!("koma-image://localhost/{encoded}{query}"));
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        builder.body(Vec::new()).unwrap()
    }

    fn write_png(path: &Path) {
        image::RgbaImage::from_fn(64, 32, |x, _| image::Rgba([x as u8, 0, 0, 255]))
            .save(path)
            .unwrap();
    }

    #[test]
    fn parses_thumb_query_values() {
        assert_eq!(parse_thumb_query(None).unwrap(), None);
        assert_eq!(parse_thumb_query(Some("other=1")).unwrap(), None);
        assert_eq!(parse_thumb_query(Some("a=b&thumb=256")).unwrap(), Some(256));
        assert!(parse_thumb_query(Some("thumb=abc")).is_err());
        assert!(parse_thumb_query(Some("thumb=0")).is_err());
        assert!(parse_thumb_query(Some("thumb=999999")).is_err());
    }

    #[test]
    fn etag_changes_with_max_dim() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("a.png");
        write_png(&path);
        let metadata = fs::metadata(&path).unwrap();
        assert_ne!(
            thumbnail_weak_etag(&metadata, 16),
            thumbnail_weak_etag(&metadata, 32)
        );
    }

    #[test]
    fn second_call_is_served_from_the_disk_cache() {
        let temp = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let path = temp.path().join("a.png");
        write_png(&path);
        let metadata = fs::metadata(&path).unwrap();

        let first = load_or_generate_thumbnail(&path, &metadata, 16, Some(cache.path())).unwrap();
        fs::remove_file(&path).unwrap();
        let second = load_or_generate_thumbnail(&path, &metadata, 16, Some(cache.path())).unwrap();

        assert_eq!(first, second);
        let cached_files = fs::read_dir(cache.path().join(CACHE_DIR_NAME))
            .unwrap()
            .count();
        assert_eq!(cached_files, 1);
    }

    #[test]
    fn without_a_cache_directory_the_png_is_generated_each_time() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("a.png");
        write_png(&path);
        let metadata = fs::metadata(&path).unwrap();

        let png = load_or_generate_thumbnail(&path, &metadata, 16, None).unwrap();
        let decoded = image::load_from_memory(&png).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (16, 8));
    }

    #[test]
    fn protocol_serves_thumb_cached_and_supports_head_and_304() {
        let root = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let page = root.path().join("page.png");
        let outside_page = outside.path().join("secret.png");
        write_png(&page);
        write_png(&outside_page);

        let scope = MediaScope::default();
        scope.allow_dir(root.path()).unwrap();

        let response = serve_with_cache(
            &scope,
            MediaKind::Image,
            &thumb_request(Method::GET, &page, "?thumb=16", &[]),
            Some(cache.path()),
        )
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "image/png");
        let decoded = image::load_from_memory(response.body()).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (16, 8));
        let etag = response.headers()[header::ETAG]
            .to_str()
            .unwrap()
            .to_owned();

        let not_modified = serve_with_cache(
            &scope,
            MediaKind::Image,
            &thumb_request(Method::GET, &page, "?thumb=16", &[("if-none-match", &etag)]),
            Some(cache.path()),
        )
        .unwrap();
        assert_eq!(not_modified.status(), StatusCode::NOT_MODIFIED);
        assert!(not_modified.body().is_empty());

        let head = serve_with_cache(
            &scope,
            MediaKind::Image,
            &thumb_request(Method::HEAD, &page, "?thumb=16", &[]),
            Some(cache.path()),
        )
        .unwrap();
        assert_eq!(head.status(), StatusCode::OK);
        assert_eq!(
            head.headers()[header::CONTENT_LENGTH],
            response.body().len().to_string()
        );
        assert!(head.body().is_empty());

        let forbidden = serve_with_cache(
            &scope,
            MediaKind::Image,
            &thumb_request(Method::GET, &outside_page, "?thumb=16", &[]),
            Some(cache.path()),
        )
        .unwrap_err();
        assert!(matches!(forbidden, AppError::PathNotAllowed(_)));
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap()
    }

    #[test]
    fn concurrent_cache_misses_never_exceed_the_permit_cap() {
        let temp = tempfile::tempdir().unwrap();
        let mut paths = Vec::new();
        for index in 0..10 {
            let path = temp.path().join(format!("page-{index}.png"));
            write_png(&path);
            paths.push(path);
        }
        let semaphore = std::sync::Arc::new(Semaphore::new(2));
        let active = std::sync::Arc::new(AtomicUsize::new(0));
        let peak = std::sync::Arc::new(AtomicUsize::new(0));
        let release = std::sync::Arc::new(AtomicBool::new(false));
        let observed = runtime().block_on(async {
            let mut tasks = Vec::new();
            for path in paths {
                let semaphore = std::sync::Arc::clone(&semaphore);
                let active = std::sync::Arc::clone(&active);
                let peak = std::sync::Arc::clone(&peak);
                let release = std::sync::Arc::clone(&release);
                tasks.push(tokio::spawn(async move {
                    let metadata = fs::metadata(&path).unwrap();
                    let len = metadata.len();
                    let nanos = modified_nanos(&metadata);
                    let active = std::sync::Arc::clone(&active);
                    let peak = std::sync::Arc::clone(&peak);
                    let release = std::sync::Arc::clone(&release);
                    if read_cached_stat(&path, len, nanos, 16, None).is_some() {
                        return;
                    }
                    run_decode_with_permit(
                        &semaphore,
                        path,
                        len,
                        nanos,
                        16,
                        None,
                        move |_, _, _, _, _| {
                            let current = active.fetch_add(1, Ordering::SeqCst) + 1;
                            peak.fetch_max(current, Ordering::SeqCst);
                            while !release.load(Ordering::SeqCst) {
                                std::thread::sleep(Duration::from_millis(5));
                            }
                            active.fetch_sub(1, Ordering::SeqCst);
                            Ok(Vec::new())
                        },
                    )
                    .await
                    .unwrap();
                }));
            }
            let reached = tokio::time::timeout(Duration::from_secs(2), async {
                while active.load(Ordering::SeqCst) < 2 {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await;
            assert!(reached.is_ok(), "decodes did not reach the permit cap");
            // Give queued tasks a chance to violate the cap if the semaphore were bypassed.
            tokio::time::sleep(Duration::from_millis(30)).await;
            release.store(true, Ordering::SeqCst);
            for task in tasks {
                task.await.unwrap();
            }
            peak.load(Ordering::SeqCst)
        });
        assert!(
            observed <= 2,
            "decode concurrency {observed} exceeded 2 permits"
        );
        assert_eq!(observed, 2);
    }

    #[test]
    fn cancelling_outer_future_retains_permit_until_blocking_decode_finishes() {
        let semaphore = std::sync::Arc::new(Semaphore::new(1));
        let entered = std::sync::Arc::new(AtomicBool::new(false));
        let release = std::sync::Arc::new(AtomicBool::new(false));

        runtime().block_on(async {
            let task = {
                let semaphore = std::sync::Arc::clone(&semaphore);
                let entered = std::sync::Arc::clone(&entered);
                let release = std::sync::Arc::clone(&release);
                tokio::spawn(async move {
                    let _ = run_decode_with_permit(
                        &semaphore,
                        PathBuf::from("ignored.png"),
                        0,
                        0,
                        16,
                        None,
                        move |_, _, _, _, _| {
                            entered.store(true, Ordering::SeqCst);
                            while !release.load(Ordering::SeqCst) {
                                std::thread::sleep(Duration::from_millis(5));
                            }
                            Ok(Vec::new())
                        },
                    )
                    .await;
                })
            };

            tokio::time::timeout(Duration::from_secs(2), async {
                while !entered.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect("blocking decode did not start");

            task.abort();
            let _ = task.await;

            assert!(
                semaphore.try_acquire().is_err(),
                "permit was released before the blocking decode finished"
            );

            release.store(true, Ordering::SeqCst);
            let _permit = tokio::time::timeout(Duration::from_secs(2), semaphore.acquire())
                .await
                .expect("permit was not released after blocking decode finished")
                .unwrap();
        });
    }

    #[test]
    fn disk_cache_hits_do_not_wait_for_a_permit() {
        let temp = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let path = temp.path().join("cached.png");
        write_png(&path);
        let metadata = fs::metadata(&path).unwrap();
        let cached = load_or_generate_thumbnail(&path, &metadata, 16, Some(cache.path())).unwrap();

        let semaphore = std::sync::Arc::new(Semaphore::new(1));
        let _held = semaphore.try_acquire().unwrap();
        let hit = runtime().block_on(async {
            tokio::time::timeout(
                Duration::from_secs(2),
                load_or_generate_thumbnail_with_semaphore(
                    &semaphore,
                    &path,
                    metadata.len(),
                    modified_nanos(&metadata),
                    16,
                    Some(cache.path()),
                ),
            )
            .await
        });
        assert_eq!(hit.unwrap().unwrap(), cached);
    }

    #[test]
    fn protocol_options_304_non_thumbnail_and_head_do_not_wait_for_a_permit() {
        let root = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let page = root.path().join("page.png");
        write_png(&page);
        let scope = MediaScope::default();
        scope.allow_dir(root.path()).unwrap();
        let semaphore = std::sync::Arc::new(Semaphore::new(1));
        let warmed = serve_with_cache(
            &scope,
            MediaKind::Image,
            &thumb_request(Method::GET, &page, "?thumb=16", &[]),
            Some(cache.path()),
        )
        .unwrap();
        let etag = warmed.headers()[header::ETAG].to_str().unwrap().to_owned();
        let permit = semaphore.clone().try_acquire_owned().unwrap();

        runtime().block_on(async {
            let options = tokio::time::timeout(
                Duration::from_secs(2),
                crate::protocol::media::serve_with_cache_async(
                    &scope,
                    MediaKind::Image,
                    &thumb_request(Method::OPTIONS, &page, "?thumb=16", &[]),
                    Some(cache.path()),
                    &semaphore,
                ),
            )
            .await
            .expect("OPTIONS waited on the decode semaphore")
            .unwrap();
            assert_eq!(options.status(), StatusCode::NO_CONTENT);

            let not_modified = tokio::time::timeout(
                Duration::from_secs(2),
                crate::protocol::media::serve_with_cache_async(
                    &scope,
                    MediaKind::Image,
                    &thumb_request(Method::GET, &page, "?thumb=16", &[("if-none-match", &etag)]),
                    Some(cache.path()),
                    &semaphore,
                ),
            )
            .await
            .expect("304 waited on the decode semaphore")
            .unwrap();
            assert_eq!(not_modified.status(), StatusCode::NOT_MODIFIED);

            let plain = tokio::time::timeout(
                Duration::from_secs(2),
                crate::protocol::media::serve_with_cache_async(
                    &scope,
                    MediaKind::Image,
                    &thumb_request(Method::GET, &page, "", &[]),
                    Some(cache.path()),
                    &semaphore,
                ),
            )
            .await
            .expect("non-thumbnail request waited on the decode semaphore")
            .unwrap();
            assert_eq!(plain.status(), StatusCode::OK);
            assert_eq!(plain.headers()[header::CONTENT_TYPE], "image/png");
            assert!(plain.body().len() > warmed.body().len());

            let head = tokio::time::timeout(
                Duration::from_secs(2),
                crate::protocol::media::serve_with_cache_async(
                    &scope,
                    MediaKind::Image,
                    &thumb_request(Method::HEAD, &page, "?thumb=16", &[]),
                    Some(cache.path()),
                    &semaphore,
                ),
            )
            .await
            .expect("cached HEAD waited on the decode semaphore")
            .unwrap();
            assert_eq!(head.status(), StatusCode::OK);
            assert!(head.body().is_empty());
            assert_eq!(
                head.headers()[header::CONTENT_LENGTH],
                warmed.body().len().to_string()
            );
            drop(permit);
        });
    }

    #[test]
    fn protocol_cache_miss_waits_for_permit_and_succeeds_after_release() {
        let root = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let page = root.path().join("uncached.png");
        write_png(&page);
        let scope = std::sync::Arc::new(MediaScope::default());
        scope.allow_dir(root.path()).unwrap();
        let semaphore = std::sync::Arc::new(Semaphore::new(1));
        let permit = semaphore.clone().try_acquire_owned().unwrap();

        runtime().block_on(async {
            let task = {
                let scope = std::sync::Arc::clone(&scope);
                let semaphore = std::sync::Arc::clone(&semaphore);
                let cache_dir = cache.path().to_path_buf();
                let req = thumb_request(Method::GET, &page, "?thumb=16", &[]);
                tokio::spawn(async move {
                    crate::protocol::media::serve_with_cache_async(
                        &scope,
                        MediaKind::Image,
                        &req,
                        Some(cache_dir.as_path()),
                        &semaphore,
                    )
                    .await
                })
            };

            tokio::time::sleep(Duration::from_millis(50)).await;
            assert!(
                !task.is_finished(),
                "cache miss bypassed the decode semaphore"
            );

            drop(permit);
            let response = tokio::time::timeout(Duration::from_secs(2), task)
                .await
                .expect("cache miss did not complete after permit release")
                .unwrap()
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()[header::CONTENT_TYPE], "image/png");
            let decoded = image::load_from_memory(response.body()).unwrap();
            assert_eq!((decoded.width(), decoded.height()), (16, 8));
        });
    }
}
