use std::{
    fs,
    io::Write,
    path::Path,
    time::{Duration, Instant},
};

use futures_util::StreamExt;
use tauri::{AppHandle, Runtime};

use crate::runtime::shared::{
    MiniBackendRuntimePatch, MiniBackendRuntimeStore, RUNTIME_DOWNLOAD_RETRY_COUNT, RuntimeError,
    ensure_private_download_cache_dir, existing_download_bytes, is_retryable_error, now_millis,
    patch_runtime_state, progress_snapshot, resolve_runtime_transfer_timeout,
};

const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);
const CHUNK_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_FULL_FALLBACK_ATTEMPTS: usize = 1;
const CANCELLED_MESSAGE: &str = "Runtime installation cancelled.";

#[derive(Debug, Clone, Copy)]
pub(crate) struct DownloadRetryConfig {
    pub max_attempts: u32,
    pub retry_backoff_base: Duration,
}

impl Default for DownloadRetryConfig {
    fn default() -> Self {
        Self {
            max_attempts: RUNTIME_DOWNLOAD_RETRY_COUNT + 1,
            retry_backoff_base: Duration::from_millis(1_000),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct ParsedContentRange {
    pub start: u64,
    pub end: u64,
    pub total: Option<u64>,
}

enum TransferMode {
    Append { existing: u64, target_size: u64 },
    Restart { target_size: u64 },
}

impl TransferMode {
    const fn target_size(&self) -> u64 {
        match *self {
            Self::Append { target_size, .. } | Self::Restart { target_size } => target_size,
        }
    }
}

fn parse_strict_u64(raw: &str) -> Option<u64> {
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    raw.parse::<u64>().ok()
}

pub(super) fn parse_content_range(raw: &str) -> Result<ParsedContentRange, RuntimeError> {
    let trimmed = raw.trim();
    let (unit, rest) = trimmed.split_once(' ').ok_or_else(|| {
        RuntimeError::Integrity(format!("Invalid Content-Range header: {raw:?}"))
    })?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return Err(RuntimeError::Integrity(format!(
            "Unsupported Content-Range unit: {raw:?}"
        )));
    }
    let (range_part, total_part) = rest.split_once('/').ok_or_else(|| {
        RuntimeError::Integrity(format!("Invalid Content-Range header: {raw:?}"))
    })?;
    let (start_str, end_str) = range_part.split_once('-').ok_or_else(|| {
        RuntimeError::Integrity(format!("Invalid Content-Range byte range: {raw:?}"))
    })?;
    let start = parse_strict_u64(start_str).ok_or_else(|| {
        RuntimeError::Integrity(format!("Invalid Content-Range start: {raw:?}"))
    })?;
    let end = parse_strict_u64(end_str).ok_or_else(|| {
        RuntimeError::Integrity(format!("Invalid Content-Range end: {raw:?}"))
    })?;
    if start > end {
        return Err(RuntimeError::Integrity(format!(
            "Invalid Content-Range start > end: {raw:?}"
        )));
    }
    let total = if total_part == "*" {
        None
    } else {
        let parsed_total = parse_strict_u64(total_part).ok_or_else(|| {
            RuntimeError::Integrity(format!("Invalid Content-Range total: {raw:?}"))
        })?;
        if parsed_total == 0 || end >= parsed_total {
            return Err(RuntimeError::Integrity(format!(
                "Inconsistent Content-Range end/total: {raw:?}"
            )));
        }
        Some(parsed_total)
    };
    Ok(ParsedContentRange { start, end, total })
}

fn parse_single_content_length(
    headers: &reqwest::header::HeaderMap,
) -> Result<Option<u64>, RuntimeError> {
    let mut values = headers.get_all(reqwest::header::CONTENT_LENGTH).iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(RuntimeError::Integrity(
            "Multiple Content-Length headers in runtime download response".to_string(),
        ));
    }
    let raw = first.to_str().map_err(|_| {
        RuntimeError::Integrity("Non-ASCII Content-Length header in runtime download".to_string())
    })?;
    let len = parse_strict_u64(raw.trim()).ok_or_else(|| {
        RuntimeError::Integrity(format!("Invalid Content-Length header: {raw:?}"))
    })?;
    Ok(Some(len))
}

pub(super) fn validate_partial_response_headers(
    headers: &reqwest::header::HeaderMap,
    existing: u64,
    expected_size: u64,
) -> Result<u64, RuntimeError> {
    let mut range_headers = headers.get_all(reqwest::header::CONTENT_RANGE).iter();
    let Some(first_range) = range_headers.next() else {
        return Err(RuntimeError::Integrity(
            "HTTP 206 Partial Content missing Content-Range header".to_string(),
        ));
    };
    if range_headers.next().is_some() {
        return Err(RuntimeError::Integrity(
            "Multiple Content-Range headers in HTTP 206 response".to_string(),
        ));
    }
    let raw_range = first_range.to_str().map_err(|_| {
        RuntimeError::Integrity("Non-ASCII Content-Range header in HTTP 206 response".to_string())
    })?;
    let parsed = parse_content_range(raw_range)?;
    if parsed.start != existing {
        return Err(RuntimeError::Integrity(format!(
            "HTTP 206 Content-Range start {} does not match partial offset {}",
            parsed.start, existing
        )));
    }
    let total = parsed.total.ok_or_else(|| {
        RuntimeError::Integrity(format!(
            "HTTP 206 Content-Range has unknown total length: {raw_range:?}"
        ))
    })?;
    if expected_size > 0 && total != expected_size {
        return Err(RuntimeError::Integrity(format!(
            "HTTP 206 Content-Range total {total} does not match expected size {expected_size}"
        )));
    }
    if parsed.end + 1 != total {
        return Err(RuntimeError::Integrity(format!(
            "HTTP 206 Content-Range end {} does not reach expected end {}",
            parsed.end,
            total.saturating_sub(1)
        )));
    }
    let expected_remaining = total.checked_sub(existing).ok_or_else(|| {
        RuntimeError::Integrity(format!(
            "HTTP 206 Content-Range total {total} is smaller than partial offset {existing}"
        ))
    })?;
    if let Some(content_length) = parse_single_content_length(headers)?
        && content_length != expected_remaining
    {
        return Err(RuntimeError::Integrity(format!(
            "HTTP 206 Content-Length {content_length} does not match remaining range length {expected_remaining}"
        )));
    }
    Ok(total)
}

pub(super) fn remove_file_logged(path: &Path, context: &str) {
    if let Err(error) = fs::remove_file(path)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(
            path = %path.display(),
            context,
            error = %error,
            "failed to remove runtime download file"
        );
    }
}

fn remove_file_strict(path: &Path) -> Result<(), RuntimeError> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn ensure_download_target_safe(output_path: &Path) -> Result<(), RuntimeError> {
    match fs::symlink_metadata(output_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(RuntimeError::Integrity(format!(
                    "refusing symlinked runtime download staging file: {}",
                    output_path.display()
                )));
            }
            if !meta.is_file() {
                return Err(RuntimeError::Integrity(format!(
                    "refusing non-regular runtime download staging path: {}",
                    output_path.display()
                )));
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn download_file_with_resume<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    profile: &str,
    file_label: &str,
    url: &str,
    output_path: &Path,
    expected_size: u64,
    completed_bytes: u64,
    total_bytes: u64,
) -> Result<(), RuntimeError> {
    let client = crate::security::cert_pinning::pinned_http_client(
        app,
        resolve_runtime_transfer_timeout(expected_size),
    )
    .map_err(|error| RuntimeError::Message(error.to_string()))?;
    let retry = DownloadRetryConfig::default();
    let max_attempts = retry.max_attempts;

    download_file_with_resume_with_client(
        &client,
        url,
        output_path,
        expected_size,
        retry,
        || store.is_cancelled(),
        |attempt, existing| {
            patch_runtime_state(
                app,
                store,
                MiniBackendRuntimePatch {
                    status: Some("downloading".to_string()),
                    status_message: Some(Some(if existing > 0 {
                        format!(
                            "Resuming {profile} runtime part {file_label} ({attempt}/{max_attempts})."
                        )
                    } else {
                        format!(
                            "Downloading {profile} runtime part {file_label} ({attempt}/{max_attempts})."
                        )
                    })),
                    last_error: Some(None),
                    attempt: Some(attempt),
                    max_attempts: Some(max_attempts),
                    progress: Some(Some(progress_snapshot(
                        completed_bytes + existing,
                        total_bytes,
                        0.0,
                    ))),
                    ..Default::default()
                },
            )?;
            Ok(())
        },
        |transferred, speed| {
            patch_runtime_state(
                app,
                store,
                MiniBackendRuntimePatch {
                    status: Some("downloading".to_string()),
                    progress: Some(Some(progress_snapshot(
                        completed_bytes + transferred,
                        total_bytes,
                        speed,
                    ))),
                    last_error: Some(None),
                    ..Default::default()
                },
            )?;
            Ok(())
        },
        |next_attempt, error| {
            patch_runtime_state(
                app,
                store,
                MiniBackendRuntimePatch {
                    last_error: Some(Some(error.to_string())),
                    attempt: Some(next_attempt),
                    max_attempts: Some(max_attempts),
                    ..Default::default()
                },
            )?;
            Ok(())
        },
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn download_file_with_resume_with_client<C, FA, FP, FR>(
    client: &reqwest::Client,
    archive_url: &str,
    output_path: &Path,
    expected_size: u64,
    retry: DownloadRetryConfig,
    mut is_cancelled: C,
    mut on_attempt: FA,
    mut on_progress: FP,
    mut on_retry: FR,
) -> Result<(), RuntimeError>
where
    C: FnMut() -> bool,
    FA: FnMut(u32, u64) -> Result<(), RuntimeError>,
    FP: FnMut(u64, f64) -> Result<(), RuntimeError>,
    FR: FnMut(u32, &RuntimeError) -> Result<(), RuntimeError>,
{
    let max_attempts = retry.max_attempts.max(1);
    let mut full_fallbacks_used = 0_usize;

    for attempt in 1..=max_attempts {
        if is_cancelled() {
            return Err(RuntimeError::Message(CANCELLED_MESSAGE.to_string()));
        }
        ensure_download_target_safe(output_path)?;
        let existing = existing_download_bytes(output_path, expected_size)?;
        on_attempt(attempt, existing)?;

        match download_once_with_resume_internal(
            client,
            archive_url,
            output_path,
            expected_size,
            &mut full_fallbacks_used,
            &mut is_cancelled,
            &mut on_progress,
        )
        .await
        {
            Ok(()) => return Ok(()),
            Err(error) => {
                if is_cancelled() {
                    return Err(RuntimeError::Message(CANCELLED_MESSAGE.to_string()));
                }
                if attempt >= max_attempts || !is_retryable_error(&error) {
                    return Err(error);
                }
                if full_fallbacks_used >= MAX_FULL_FALLBACK_ATTEMPTS
                    && existing_download_bytes(output_path, expected_size)? == 0
                {
                    return Err(RuntimeError::Integrity(format!(
                        "Full download fallback limit ({MAX_FULL_FALLBACK_ATTEMPTS}) already exhausted after retryable failure without progress: {error}"
                    )));
                }
                on_retry(attempt + 1, &error)?;
                if !retry.retry_backoff_base.is_zero() {
                    tokio::time::sleep(retry.retry_backoff_base.saturating_mul(attempt)).await;
                }
            }
        }
    }
    Err(RuntimeError::Message(
        "Runtime download failed.".to_string(),
    ))
}

#[cfg(test)]
pub(crate) async fn download_once_with_resume_with_client<C, F>(
    client: &reqwest::Client,
    archive_url: &str,
    output_path: &Path,
    expected_size: u64,
    mut is_cancelled: C,
    mut on_progress: F,
) -> Result<(), RuntimeError>
where
    C: FnMut() -> bool,
    F: FnMut(u64, f64) -> Result<(), RuntimeError>,
{
    let mut full_fallbacks_used = 0_usize;
    download_once_with_resume_internal(
        client,
        archive_url,
        output_path,
        expected_size,
        &mut full_fallbacks_used,
        &mut is_cancelled,
        &mut on_progress,
    )
    .await
}

async fn download_once_with_resume_internal<C, F>(
    client: &reqwest::Client,
    archive_url: &str,
    output_path: &Path,
    expected_size: u64,
    full_fallbacks_used: &mut usize,
    is_cancelled: &mut C,
    on_progress: &mut F,
) -> Result<(), RuntimeError>
where
    C: FnMut() -> bool,
    F: FnMut(u64, f64) -> Result<(), RuntimeError>,
{
    if let Some(parent) = output_path.parent() {
        ensure_private_download_cache_dir(parent)?;
    }
    ensure_download_target_safe(output_path)?;

    let mut allow_range = true;

    loop {
        let existing = if allow_range {
            existing_download_bytes(output_path, expected_size)?
        } else {
            0
        };
        if allow_range && existing == 0 && *full_fallbacks_used >= MAX_FULL_FALLBACK_ATTEMPTS {
            return Err(RuntimeError::Integrity(format!(
                "Full download fallback limit ({MAX_FULL_FALLBACK_ATTEMPTS}) already exhausted for {archive_url}"
            )));
        }
        let sent_range = allow_range && existing > 0;

        let mut request = client
            .get(archive_url)
            .timeout(resolve_runtime_transfer_timeout(expected_size));
        if sent_range {
            request = request.header(reqwest::header::RANGE, format!("bytes={existing}-"));
        }

        let response = match request.send().await {
            Ok(response) => response,
            Err(error) => {
                if is_cancelled() {
                    return Err(RuntimeError::Message(CANCELLED_MESSAGE.to_string()));
                }
                if !allow_range {
                    return Err(RuntimeError::Integrity(format!(
                        "Full download fallback failed before receiving response: {error}"
                    )));
                }
                return Err(RuntimeError::Http(error));
            }
        };
        if is_cancelled() {
            return Err(RuntimeError::Message(CANCELLED_MESSAGE.to_string()));
        }
        let status = response.status();

        if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            if sent_range && *full_fallbacks_used < MAX_FULL_FALLBACK_ATTEMPTS {
                tracing::warn!(
                    url = archive_url,
                    existing,
                    "runtime resume received HTTP 416; retrying full download once"
                );
                *full_fallbacks_used += 1;
                allow_range = false;
                continue;
            }
            if !allow_range {
                remove_file_logged(output_path, "purge partial after HTTP 416 on full fallback");
            }
            return Err(RuntimeError::Integrity(format!(
                "HTTP 416 Range Not Satisfiable for runtime download: {archive_url}"
            )));
        }

        if status == reqwest::StatusCode::PARTIAL_CONTENT {
            if !sent_range {
                if !allow_range {
                    remove_file_logged(
                        output_path,
                        "purge partial after unexpected HTTP 206 on full fallback",
                    );
                }
                return Err(RuntimeError::Integrity(
                    "Unexpected HTTP 206 Partial Content response for non-ranged runtime download"
                        .to_string(),
                ));
            }
            match validate_partial_response_headers(response.headers(), existing, expected_size) {
                Ok(target_size) => {
                    return stream_response_to_file(
                        response,
                        output_path,
                        TransferMode::Append {
                            existing,
                            target_size,
                        },
                        is_cancelled,
                        on_progress,
                    )
                    .await;
                }
                Err(range_error) => {
                    if *full_fallbacks_used < MAX_FULL_FALLBACK_ATTEMPTS {
                        tracing::warn!(
                            url = archive_url,
                            existing,
                            error = %range_error,
                            "runtime resume received invalid HTTP 206 range; retrying full download once"
                        );
                        *full_fallbacks_used += 1;
                        allow_range = false;
                        continue;
                    }
                    return Err(range_error);
                }
            }
        }

        if status == reqwest::StatusCode::OK {
            let header_len = parse_single_content_length(response.headers())?;
            if let Some(content_length) = header_len
                && expected_size > 0
                && content_length != expected_size
            {
                return Err(RuntimeError::Integrity(format!(
                    "HTTP 200 Content-Length {content_length} does not match expected size {expected_size}"
                )));
            }
            let target_size = if expected_size > 0 {
                expected_size
            } else {
                header_len.unwrap_or(0)
            };
            return stream_response_to_file(
                response,
                output_path,
                TransferMode::Restart { target_size },
                is_cancelled,
                on_progress,
            )
            .await;
        }

        if status.is_success() {
            return Err(RuntimeError::Integrity(format!(
                "Unexpected HTTP {status} response for runtime download"
            )));
        }

        if !allow_range {
            return Err(RuntimeError::Integrity(format!(
                "Full download fallback failed with HTTP {status}"
            )));
        }

        return Err(RuntimeError::Message(format!("HTTP {status}")));
    }
}

async fn stream_response_to_file<C, F>(
    response: reqwest::Response,
    output_path: &Path,
    mode: TransferMode,
    is_cancelled: &mut C,
    on_progress: &mut F,
) -> Result<(), RuntimeError>
where
    C: FnMut() -> bool,
    F: FnMut(u64, f64) -> Result<(), RuntimeError>,
{
    if is_cancelled() {
        return Err(RuntimeError::Message(CANCELLED_MESSAGE.to_string()));
    }
    ensure_download_target_safe(output_path)?;

    let target_size = mode.target_size();
    let (file, mut transferred) = match mode {
        TransferMode::Append { existing, .. } => {
            let file = fs::OpenOptions::new().append(true).open(output_path)?;
            let actual_len = file.metadata()?.len();
            if actual_len != existing {
                drop(file);
                remove_file_logged(output_path, "purge partial mutated before append");
                return Err(RuntimeError::Integrity(format!(
                    "Partial runtime download size changed before append (expected {existing}, found {actual_len})"
                )));
            }
            (file, existing)
        }
        TransferMode::Restart { .. } => {
            remove_file_strict(output_path)?;
            let file = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(output_path)?;
            (file, 0)
        }
    };

    let mut writer = std::io::BufWriter::with_capacity(256 * 1024, file);
    let started_at = now_millis();
    let mut session_bytes: u64 = 0;
    let mut last_emit = Instant::now();
    let mut stream = response.bytes_stream();

    loop {
        if is_cancelled() {
            writer.flush()?;
            return Err(RuntimeError::Message(CANCELLED_MESSAGE.to_string()));
        }
        let next_chunk = tokio::time::timeout(CHUNK_IDLE_TIMEOUT, stream.next())
            .await
            .map_err(|_| {
                if let Err(flush_err) = writer.flush() {
                    tracing::warn!(
                        path = %output_path.display(),
                        error = %flush_err,
                        "failed to flush partial runtime download before timeout"
                    );
                }
                RuntimeError::Message("HTTP 408 download chunk timed out after 30s.".into())
            })?;
        let Some(chunk_res) = next_chunk else {
            break;
        };
        if is_cancelled() {
            writer.flush()?;
            return Err(RuntimeError::Message(CANCELLED_MESSAGE.to_string()));
        }
        let chunk = match chunk_res {
            Ok(bytes) => bytes,
            Err(error) => {
                if let Err(flush_err) = writer.flush() {
                    tracing::warn!(
                        path = %output_path.display(),
                        error = %flush_err,
                        "failed to flush partial runtime download after stream error"
                    );
                }
                return Err(RuntimeError::Http(error));
            }
        };
        let len = chunk.len() as u64;
        let next_transferred = transferred.checked_add(len).ok_or_else(|| {
            RuntimeError::Integrity("Runtime download byte counter overflow".to_string())
        })?;
        if target_size > 0 && next_transferred > target_size {
            drop(writer);
            remove_file_logged(output_path, "purge oversized runtime download");
            return Err(RuntimeError::Integrity(format!(
                "Runtime download exceeded expected size {target_size} bytes (received {next_transferred} bytes)"
            )));
        }
        writer.write_all(&chunk)?;
        transferred = next_transferred;
        session_bytes += len;

        if last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
            last_emit = Instant::now();
            let elapsed = ((now_millis().saturating_sub(started_at)).max(1) as f64) / 1000.0;
            let speed = (session_bytes as f64 / elapsed).round();
            on_progress(transferred, speed)?;
        }
    }

    writer.flush()?;
    let file = writer
        .into_inner()
        .map_err(|error| RuntimeError::Io(error.into_error()))?;
    let actual_len = file.metadata()?.len();
    drop(file);

    if actual_len != transferred {
        remove_file_logged(output_path, "purge download with mismatched disk length");
        return Err(RuntimeError::Integrity(format!(
            "Runtime download length on disk ({actual_len}) does not match transferred bytes ({transferred})"
        )));
    }
    if target_size > 0 && actual_len < target_size {
        remove_file_logged(output_path, "purge truncated runtime download");
        return Err(RuntimeError::Integrity(format!(
            "Runtime download truncated: expected {target_size} bytes, got {actual_len} bytes"
        )));
    }
    if target_size > 0 && actual_len > target_size {
        remove_file_logged(output_path, "purge oversized runtime download after flush");
        return Err(RuntimeError::Integrity(format!(
            "Runtime download exceeded expected size {target_size} bytes (on disk: {actual_len} bytes)"
        )));
    }

    let elapsed = ((now_millis().saturating_sub(started_at)).max(1) as f64) / 1000.0;
    let speed = (session_bytes as f64 / elapsed).round();
    on_progress(transferred, speed)?;
    Ok(())
}

#[cfg(test)]
pub(super) mod tests {
    use std::io::Read;

    use super::*;

    #[derive(Debug, Clone)]
    pub(in crate::runtime::layered::install) struct RecordedHttpRequest {
        pub path: String,
        pub ranges: Vec<String>,
    }

    impl RecordedHttpRequest {
        pub fn single_range(&self) -> Option<&str> {
            assert!(
                self.ranges.len() <= 1,
                "client sent duplicate Range headers: {:?}",
                self.ranges
            );
            self.ranges.first().map(String::as_str)
        }
    }

    pub(in crate::runtime::layered::install) struct ScriptedHttpServer {
        address: std::net::SocketAddr,
        requests: std::sync::Arc<std::sync::Mutex<Vec<RecordedHttpRequest>>>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl ScriptedHttpServer {
        pub fn spawn<H>(expected_requests: usize, handler: H) -> Self
        where
            H: Fn(usize, &RecordedHttpRequest, &mut std::net::TcpStream) + Send + 'static,
        {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let recorded = std::sync::Arc::clone(&requests);
            let handle = std::thread::spawn(move || {
                for index in 0..expected_requests {
                    let Ok((mut stream, _)) = listener.accept() else {
                        break;
                    };
                    stream
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let mut buf = Vec::new();
                    let mut chunk = [0_u8; 512];
                    loop {
                        let read = stream.read(&mut chunk).unwrap();
                        if read == 0 {
                            break;
                        }
                        buf.extend_from_slice(&chunk[..read]);
                        if buf.windows(4).any(|window| window == b"\r\n\r\n") {
                            break;
                        }
                    }
                    let header = String::from_utf8_lossy(&buf);
                    let path = header
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/")
                        .to_string();
                    let ranges = header
                        .lines()
                        .filter_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("range")
                                .then(|| value.trim().to_string())
                        })
                        .collect::<Vec<_>>();
                    let req = RecordedHttpRequest { path, ranges };
                    assert!(
                        req.ranges.len() <= 1,
                        "duplicate Range header sent: {:?}",
                        req.ranges
                    );
                    recorded.lock().unwrap().push(req.clone());
                    handler(index, &req, &mut stream);
                }
            });
            Self {
                address,
                requests,
                handle: Some(handle),
            }
        }

        pub fn url(&self, path: &str) -> String {
            format!("http://{}{}", self.address, path)
        }

        pub fn finish(mut self) -> Vec<RecordedHttpRequest> {
            if let Some(handle) = self.handle.take() {
                handle.join().unwrap();
            }
            self.requests.lock().unwrap().clone()
        }
    }

    pub(in crate::runtime::layered::install) fn no_proxy_client() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    pub(in crate::runtime::layered::install) fn test_retry_config() -> DownloadRetryConfig {
        DownloadRetryConfig {
            max_attempts: RUNTIME_DOWNLOAD_RETRY_COUNT + 1,
            retry_backoff_base: Duration::ZERO,
        }
    }

    pub(in crate::runtime::layered::install) async fn fetch_outer(
        client: &reqwest::Client,
        url: &str,
        path: &Path,
        expected: u64,
    ) -> Result<(), RuntimeError> {
        download_file_with_resume_with_client(
            client,
            url,
            path,
            expected,
            test_retry_config(),
            || false,
            |_, _| Ok(()),
            |_, _| Ok(()),
            |_, _| Ok(()),
        )
        .await
    }

    pub(in crate::runtime::layered::install) fn write_200(
        stream: &mut std::net::TcpStream,
        body: &[u8],
    ) {
        let hdr = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(hdr.as_bytes()).unwrap();
        stream.write_all(body).unwrap();
    }

    pub(in crate::runtime::layered::install) fn write_206(
        stream: &mut std::net::TcpStream,
        start: usize,
        end: usize,
        total: usize,
        slice: &[u8],
    ) {
        let hdr = format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{end}/{total}\r\nConnection: close\r\n\r\n",
            slice.len()
        );
        stream.write_all(hdr.as_bytes()).unwrap();
        stream.write_all(slice).unwrap();
    }

    pub(in crate::runtime::layered::install) fn write_416(
        stream: &mut std::net::TcpStream,
        total: usize,
    ) {
        let hdr = format!(
            "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(hdr.as_bytes()).unwrap();
    }

    pub(in crate::runtime::layered::install) fn serve_range_or_full(
        req: &RecordedHttpRequest,
        body: &[u8],
        stream: &mut std::net::TcpStream,
    ) {
        let start = req
            .single_range()
            .and_then(|val| val.strip_prefix("bytes="))
            .and_then(|val| val.split('-').next())
            .and_then(|val| val.parse::<usize>().ok());
        if let Some(offset) = start {
            if offset >= body.len() {
                write_416(stream, body.len());
                return;
            }
            write_206(stream, offset, body.len() - 1, body.len(), &body[offset..]);
        } else {
            write_200(stream, body);
        }
    }

    #[test]
    fn content_range_validation_rejects_incoherent_offsets_ends_and_totals() {
        let parsed = parse_content_range("bytes 8-35/36").unwrap();
        assert_eq!((parsed.start, parsed.end, parsed.total), (8, 35, Some(36)));
        assert_eq!(parse_content_range("Bytes 8-35/36").unwrap(), parsed);

        for invalid in [
            "",
            "items 8-35/36",
            "bytes */36",
            "bytes 20-10/36",
            "bytes 8-36/36",
            "bytes +8-35/36",
            "bytes 8-35/0",
            "bytes 8-35",
        ] {
            assert!(matches!(
                parse_content_range(invalid),
                Err(RuntimeError::Integrity(_))
            ));
        }

        let mut valid_headers = reqwest::header::HeaderMap::new();
        valid_headers.insert(reqwest::header::CONTENT_RANGE, "bytes 8-35/36".parse().unwrap());
        valid_headers.insert(reqwest::header::CONTENT_LENGTH, "28".parse().unwrap());
        assert_eq!(validate_partial_response_headers(&valid_headers, 8, 36).unwrap(), 36);

        assert!(matches!(
            validate_partial_response_headers(&reqwest::header::HeaderMap::new(), 8, 36),
            Err(RuntimeError::Integrity(_))
        ));
        for bad_range in [
            "bytes 0-35/36",
            "bytes 7-35/36",
            "bytes 9-35/36",
            "bytes 8-34/36",
            "bytes 8-35/37",
            "bytes 8-35/*",
        ] {
            let mut headers = reqwest::header::HeaderMap::new();
            headers.insert(reqwest::header::CONTENT_RANGE, bad_range.parse().unwrap());
            assert!(matches!(
                validate_partial_response_headers(&headers, 8, 36),
                Err(RuntimeError::Integrity(_))
            ));
        }
        let mut bad_cl = reqwest::header::HeaderMap::new();
        bad_cl.insert(reqwest::header::CONTENT_RANGE, "bytes 8-35/36".parse().unwrap());
        bad_cl.insert(reqwest::header::CONTENT_LENGTH, "27".parse().unwrap());
        assert!(matches!(
            validate_partial_response_headers(&bad_cl, 8, 36),
            Err(RuntimeError::Integrity(_))
        ));

        // Duplicate Content-Range headers (identical or conflicting) must be rejected.
        let mut dup_cr = reqwest::header::HeaderMap::new();
        dup_cr.append(reqwest::header::CONTENT_RANGE, "bytes 8-35/36".parse().unwrap());
        dup_cr.append(reqwest::header::CONTENT_RANGE, "bytes 8-35/36".parse().unwrap());
        assert!(matches!(
            validate_partial_response_headers(&dup_cr, 8, 36),
            Err(RuntimeError::Integrity(_))
        ));

        // Duplicate Content-Length headers must be rejected for both 200 and 206.
        let mut dup_cl = reqwest::header::HeaderMap::new();
        dup_cl.insert(reqwest::header::CONTENT_RANGE, "bytes 8-35/36".parse().unwrap());
        dup_cl.append(reqwest::header::CONTENT_LENGTH, "28".parse().unwrap());
        dup_cl.append(reqwest::header::CONTENT_LENGTH, "28".parse().unwrap());
        assert!(matches!(
            parse_single_content_length(&dup_cl),
            Err(RuntimeError::Integrity(_))
        ));
        assert!(matches!(
            validate_partial_response_headers(&dup_cl, 8, 36),
            Err(RuntimeError::Integrity(_))
        ));
    }
}
