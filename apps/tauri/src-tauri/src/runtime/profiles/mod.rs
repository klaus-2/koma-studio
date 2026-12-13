use std::{
    collections::HashSet,
    env, fs,
    path::{Path, PathBuf},
    sync::atomic::Ordering,
    time::Duration,
};

use tauri::{AppHandle, Emitter, Manager, Runtime, State, ipc::JavaScriptChannelId};

use crate::commands::desktop::build_runtime_config;

use super::launch_manifest::resolve_spawnable_runtime_binary;
pub(super) use super::shared::types;

mod archive;
mod install;
mod selection;

#[cfg(test)]
mod tests;

pub(crate) use install::ensure_startup_runtime;
use install::{install_recommended_runtime, install_runtime_profile, list_runtime_artifacts};

pub(crate) const RUNTIME_INSTALL_CANCELLED_MESSAGE: &str = "Runtime installation cancelled.";
const MAX_SANITIZED_ERROR_CHARS: usize = 240;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum StartupRuntimeOutcome {
    /// A valid runtime (layered or legacy) is installed and ready to spawn.
    Available,
    /// Another installation is already running; its progress and state were left untouched.
    Busy,
    /// Startup installation was cancelled by the user; CPU fallback was skipped.
    Cancelled { reason: String },
    /// Startup installation failed and no valid local runtime is available.
    Failed { reason: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum InstallAbortKind {
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PriorValidRuntime {
    pub(super) active_profile: String,
    pub(super) source: String,
    pub(super) install_dir: Option<String>,
    pub(super) version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PriorRuntimeProbe {
    pub(super) runtime: Option<PriorValidRuntime>,
    pub(super) error_context: Option<String>,
}

pub(crate) fn is_cancelled_error_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("installation cancelled")
        || lower.contains("installation canceled")
        || lower.contains("install cancelled")
        || lower.contains("install canceled")
}

pub(crate) fn sanitize_install_error_message(raw: &str) -> String {
    let mut sanitized_lines: Vec<String> = Vec::new();
    for raw_line in raw.split(['\n', '\r']) {
        let line = sanitize_error_line(raw_line);
        if !line.is_empty() {
            sanitized_lines.push(line);
        }
    }

    let cleaned = sanitized_lines.join(" ");
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return "Runtime installation failed.".to_string();
    }
    if trimmed.chars().count() <= MAX_SANITIZED_ERROR_CHARS {
        return trimmed.to_string();
    }
    let prefix: String = trimmed
        .chars()
        .take(MAX_SANITIZED_ERROR_CHARS.saturating_sub(3))
        .collect();
    format!("{}...", prefix.trim_end())
}

fn sanitize_error_line(raw_line: &str) -> String {
    let line = raw_line
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>();
    let pre = redact_line_auth_and_paths(&line);
    let parts: Vec<&str> = pre.split_whitespace().collect();
    let mut tokens: Vec<String> = Vec::with_capacity(parts.len());
    let mut idx = 0;

    while idx < parts.len() {
        let token = parts[idx];
        let lower = token.to_ascii_lowercase();

        if matches!(lower.as_str(), "bearer" | "basic") && idx + 1 < parts.len() {
            tokens.push(token.to_string());
            tokens.push("[redacted]".to_string());
            idx += 2;
            continue;
        }

        // `key = value` or `key : value` (3 tokens)
        if idx + 2 < parts.len()
            && matches!(parts[idx + 1], "=" | ":")
            && is_sensitive_key(token)
        {
            tokens.push(token.to_string());
            tokens.push(parts[idx + 1].to_string());
            let next_lower = parts[idx + 2].to_ascii_lowercase();
            if matches!(next_lower.as_str(), "bearer" | "basic") && idx + 3 < parts.len() {
                tokens.push(parts[idx + 2].to_string());
                tokens.push("[redacted]".to_string());
                idx += 4;
            } else {
                tokens.push("[redacted]".to_string());
                idx += 3;
            }
            continue;
        }

        // `key: value` or `key= value` (trailing `:` or `=` on sensitive key)
        if (token.ends_with(':') || token.ends_with('='))
            && idx + 1 < parts.len()
            && is_sensitive_key(&token[..token.len() - 1])
        {
            tokens.push(token.to_string());
            let next_lower = parts[idx + 1].to_ascii_lowercase();
            if matches!(next_lower.as_str(), "bearer" | "basic") && idx + 2 < parts.len() {
                tokens.push(parts[idx + 1].to_string());
                tokens.push("[redacted]".to_string());
                idx += 3;
            } else {
                tokens.push("[redacted]".to_string());
                idx += 2;
            }
            continue;
        }

        if let Some(sanitized_url) = sanitize_url_token(token) {
            tokens.push(sanitized_url);
            idx += 1;
            continue;
        }
        if let Some((redacted_kv, consume_next)) = redact_inline_secret_kv(token) {
            tokens.push(redacted_kv);
            if consume_next && idx + 1 < parts.len() {
                tokens.push("[redacted]".to_string());
                idx += 2;
            } else {
                idx += 1;
            }
            continue;
        }
        if let Some(redacted_path) = redact_local_path_token(token) {
            tokens.push(redacted_path);
            idx += 1;
            continue;
        }

        tokens.push(token.to_string());
        idx += 1;
    }

    tokens.join(" ")
}

/// Line-level pre-pass handling multi-word values before whitespace splitting:
/// 1. `Authorization: ...` / `Authorization:Bearer ...` / `Authorization = ...` redacted to end-of-line (or `;`).
/// 2. Quoted or unquoted local filesystem paths containing spaces (e.g. `C:\Users\João Silva\privado\arquivo`).
fn redact_line_auth_and_paths(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut i = 0;

    while i < line.len() {
        let rest = &line[i..];
        let at_boundary = i == 0
            || line[..i]
                .chars()
                .next_back()
                .is_some_and(|ch| ch.is_whitespace() || matches!(ch, '(' | '[' | '"' | '\'' | ';' | ',' | '='));

        if at_boundary && let Some(consumed) = match_authorization_header(rest) {
            out.push_str("Authorization: [redacted]");
            i += consumed;
            continue;
        }

        if at_boundary && let Some(consumed) = match_local_path_span(rest, line[..i].chars().next_back()) {
            out.push_str("[local-path]");
            i += consumed;
            continue;
        }

        let ch = rest.chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn match_authorization_header(rest: &str) -> Option<usize> {
    const PREFIX: &str = "authorization";
    if !rest.get(..PREFIX.len()).is_some_and(|p| p.eq_ignore_ascii_case(PREFIX)) {
        return None;
    }
    let after_key = &rest[PREFIX.len()..];
    let trimmed = after_key.trim_start_matches(' ');
    if !(trimmed.starts_with(':') || trimmed.starts_with('=')) {
        return None;
    }
    // Redact the entire Authorization value through end-of-line (or `;` delimiter).
    let end = rest.find(';').unwrap_or(rest.len());
    Some(end)
}

fn starts_local_path(rest: &str) -> bool {
    let bytes = rest.as_bytes();
    let is_windows_drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    let is_unc = rest.starts_with("\\\\") && rest[2..].contains('\\');
    let is_home_tilde = rest.starts_with("~/") || rest.starts_with("~\\");
    let is_file_url = rest
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("file://"));
    let is_unix_sensitive = [
        "/Users/",
        "/home/",
        "/root/",
        "/private/",
        "/var/",
        "/tmp/",
        "/etc/",
        "/Library/",
        "/opt/",
    ]
    .iter()
    .any(|prefix| rest.starts_with(prefix));

    is_windows_drive || is_unc || is_home_tilde || is_file_url || is_unix_sensitive
}

fn match_local_path_span(rest: &str, prev_char: Option<char>) -> Option<usize> {
    if !starts_local_path(rest) {
        return None;
    }

    // Quoted path: consume up to matching quote (or end-of-line).
    if let Some(quote) = prev_char.filter(|ch| matches!(ch, '"' | '\'')) {
        let end = rest.find(quote).unwrap_or(rest.len());
        return Some(end);
    }

    // Unquoted path: consume path segments, including space-separated path segments
    // until a hard delimiter or a prose connector word / new URL.
    let mut end = 0;
    let mut cursor = 0;
    while cursor < rest.len() {
        let slice = &rest[cursor..];
        let mut seg_len = slice.len();
        for (idx, ch) in slice.char_indices() {
            if ch.is_whitespace() || matches!(ch, ']' | ',' | ';' | '"' | '\'' | '|') {
                seg_len = idx;
                break;
            }
            if ch == ')' {
                let after = slice.as_bytes().get(idx + 1).copied();
                if !matches!(after, Some(b'\\') | Some(b'/')) {
                    seg_len = idx;
                    break;
                }
            }
        }
        let segment = &slice[..seg_len];
        if cursor > 0 {
            let lower = segment.to_ascii_lowercase();
            let is_connector = matches!(
                lower.as_str(),
                "and"
                    | "or"
                    | "at"
                    | "from"
                    | "for"
                    | "in"
                    | "on"
                    | "to"
                    | "with"
                    | "while"
                    | "because"
                    | "failed"
                    | "error"
                    | "permission"
                    | "denied"
                    | "not"
                    | "found"
                    | "e"
                    | "em"
                    | "de"
                    | "para"
                    | "com"
            );
            let is_paren_note = segment.starts_with('(')
                && !segment.contains('\\')
                && !segment.contains('/');
            let is_sep = matches!(segment, "-" | "--" | "->");
            let is_scheme = find_ascii_scheme_start(segment).is_some() || starts_local_path(slice);
            let is_kv = segment.contains('=')
                || (segment.ends_with(':') && is_sensitive_key(&segment[..segment.len() - 1]));
            if segment.is_empty() || is_connector || is_paren_note || is_sep || is_scheme || is_kv {
                break;
            }
        }
        // Stop before trailing `:` prose separator (e.g. `/path/file.json: permission denied`)
        // while keeping Windows drive `C:\...` intact.
        let mut trimmed_seg = segment;
        if cursor > 0 || trimmed_seg.len() > 2 {
            trimmed_seg = trimmed_seg.trim_end_matches(['.', ':']);
        }
        end = cursor + trimmed_seg.len();
        if trimmed_seg.len() < seg_len {
            break;
        }
        let next = cursor + seg_len;
        if next >= rest.len() {
            break;
        }
        let next_ch = rest[next..].chars().next().unwrap_or(' ');
        if !next_ch.is_whitespace() {
            break;
        }
        let after_ws = next + rest[next..].chars().take_while(|c| c.is_whitespace()).map(char::len_utf8).sum::<usize>();
        if after_ws >= rest.len() {
            break;
        }
        cursor = after_ws;
    }

    (end > 0).then_some(end)
}

fn is_sensitive_key(raw_key: &str) -> bool {
    let key = raw_key
        .trim_matches(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_' && ch != '-')
        .to_ascii_lowercase();
    if key.is_empty() {
        return false;
    }
    matches!(
        key.as_str(),
        "password"
            | "passwd"
            | "pwd"
            | "token"
            | "secret"
            | "key"
            | "apikey"
            | "authorization"
            | "credential"
            | "credentials"
            | "sig"
            | "signature"
            | "cookie"
    ) || [
        "_password",
        "-password",
        "_token",
        "-token",
        "_secret",
        "-secret",
        "_key",
        "-key",
        "_credential",
        "-credential",
        "_credentials",
        "-credentials",
    ]
    .iter()
    .any(|suffix| key.ends_with(suffix))
}

fn find_ascii_scheme_start(token: &str) -> Option<(usize, &'static str)> {
    for (idx, _) in token.char_indices() {
        let rest = &token[idx..];
        if rest.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("https://")) {
            return Some((idx, "https"));
        }
        if rest.get(..7).is_some_and(|p| p.eq_ignore_ascii_case("http://")) {
            return Some((idx, "http"));
        }
        if rest.get(..7).is_some_and(|p| p.eq_ignore_ascii_case("file://")) {
            return Some((idx, "file"));
        }
    }
    None
}

fn sanitize_url_token(token: &str) -> Option<String> {
    let (scheme_idx, scheme_kind) = find_ascii_scheme_start(token)?;
    let leading = &token[..scheme_idx];
    let rest = &token[scheme_idx..];
    let trailing_start = rest
        .rfind(|ch: char| !matches!(ch, ')' | ']' | ',' | ';' | '.' | '"' | '\''))
        .map(|idx| idx + rest[idx..].chars().next().map_or(0, char::len_utf8))
        .unwrap_or(rest.len());
    let candidate = &rest[..trailing_start];
    let trailing = &rest[trailing_start..];
    if scheme_kind == "file" {
        return Some(format!("{leading}[local-path]{trailing}"));
    }
    let mut parsed = url::Url::parse(candidate).ok()?;
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_query(None);
    parsed.set_fragment(None);
    Some(format!("{leading}{parsed}{trailing}"))
}

fn redact_inline_secret_kv(token: &str) -> Option<(String, bool)> {
    if let Some((key, val)) = token.split_once('=')
        && !val.is_empty()
        && is_sensitive_key(key)
    {
        let scheme_only = matches!(val.to_ascii_lowercase().as_str(), "bearer" | "basic");
        if scheme_only {
            return Some((format!("{key}={val}"), true));
        }
        return Some((format!("{key}=[redacted]"), false));
    }
    if let Some((key, val)) = token.split_once(':')
        && !val.is_empty()
        && !val.starts_with('/')
        && !val.starts_with('\\')
        && is_sensitive_key(key)
    {
        let scheme_only = matches!(val.to_ascii_lowercase().as_str(), "bearer" | "basic");
        if scheme_only {
            return Some((format!("{key}:{val}"), true));
        }
        return Some((format!("{key}:[redacted]"), false));
    }
    None
}

fn redact_local_path_token(token: &str) -> Option<String> {
    let trimmed_start = token.trim_start_matches(['(', '[', '"', '\'']);
    let leading = &token[..token.len() - trimmed_start.len()];
    let trimmed = trimmed_start.trim_end_matches([')', ']', ',', ';', '.', ':', '"', '\'']);
    let trailing = &trimmed_start[trimmed.len()..];
    if starts_local_path(trimmed) {
        Some(format!("{leading}[local-path]{trailing}"))
    } else {
        None
    }
}

pub(super) fn build_install_abort_patch(
    kind: InstallAbortKind,
    requested_profile: Option<&str>,
    raw_reason: &str,
    prior_runtime: Option<&PriorValidRuntime>,
) -> MiniBackendRuntimePatch {
    let sanitized = match kind {
        InstallAbortKind::Cancelled => RUNTIME_INSTALL_CANCELLED_MESSAGE.to_string(),
        InstallAbortKind::Failed => sanitize_install_error_message(raw_reason),
    };

    if let Some(prior) = prior_runtime {
        let status = match (kind, prior.source.as_str()) {
            (InstallAbortKind::Failed, "bundled-core") if requested_profile != Some("cpu") => {
                "fallback"
            }
            _ => "ready",
        };
        return MiniBackendRuntimePatch {
            requested_profile: requested_profile.map(ToOwned::to_owned),
            active_profile: Some(prior.active_profile.clone()),
            source: Some(prior.source.clone()),
            install_dir: Some(prior.install_dir.clone()),
            version: Some(prior.version.clone()),
            status: Some(status.to_string()),
            status_message: Some(Some(sanitized.clone())),
            last_error: Some(Some(sanitized)),
            progress: Some(None),
            attempt: Some(0),
            max_attempts: Some(0),
            ..Default::default()
        };
    }

    let status = match kind {
        InstallAbortKind::Cancelled => "idle",
        InstallAbortKind::Failed => "error",
    };
    MiniBackendRuntimePatch {
        requested_profile: requested_profile.map(ToOwned::to_owned),
        active_profile: Some("cpu".to_string()),
        source: Some("no-runtime-installed".to_string()),
        install_dir: Some(None),
        version: Some(None),
        status: Some(status.to_string()),
        status_message: Some(Some(sanitized.clone())),
        last_error: Some(Some(sanitized)),
        progress: Some(None),
        attempt: Some(0),
        max_attempts: Some(0),
        ..Default::default()
    }
}

pub(super) fn resolve_prior_valid_runtime<R: Runtime>(
    app: &AppHandle<R>,
    pre_install_snapshot: &MiniBackendRuntimeState,
) -> PriorRuntimeProbe {
    let mut error_notes: Vec<String> = Vec::new();
    match crate::runtime::layered::resolve_active_layered_runtime(app, None) {
        Ok(Some(active)) => {
            return PriorRuntimeProbe {
                runtime: Some(PriorValidRuntime {
                    active_profile: active.profile,
                    source: "downloaded-runtime".to_string(),
                    install_dir: Some(active.engine_dir.to_string_lossy().to_string()),
                    version: Some(format!(
                        "engine-{}-{}",
                        active.engine_abi, active.engine_version
                    )),
                }),
                error_context: None,
            };
        }
        Ok(None) => {}
        Err(error) => {
            let detail = sanitize_install_error_message(&error.to_string());
            log::warn!("mini-backend-runtime: failed to inspect layered runtime: {detail}");
            error_notes.push(format!("layered runtime check failed: {detail}"));
        }
    }

    match resolve_selected_runtime_binary(app) {
        Ok(Some(legacy)) => {
            if !error_notes.is_empty() {
                log::warn!(
                    "mini-backend-runtime: falling back to valid legacy runtime after layered resolution error"
                );
            }
            return PriorRuntimeProbe {
                runtime: Some(PriorValidRuntime {
                    active_profile: legacy.profile,
                    source: "downloaded-runtime".to_string(),
                    install_dir: legacy
                        .program
                        .parent()
                        .map(|dir| dir.to_string_lossy().to_string()),
                    version: pre_install_snapshot.version.clone(),
                }),
                error_context: (!error_notes.is_empty()).then(|| error_notes.join("; ")),
            };
        }
        Ok(None) => {}
        Err(error) => {
            let detail = sanitize_install_error_message(&error.to_string());
            log::warn!("mini-backend-runtime: failed to inspect legacy runtime: {detail}");
            error_notes.push(format!("legacy runtime check failed: {detail}"));
        }
    }

    if crate::sidecar::mini_backend::embedded_mini_backend_enabled() {
        return PriorRuntimeProbe {
            runtime: Some(PriorValidRuntime {
                active_profile: "cpu".to_string(),
                source: "bundled-core".to_string(),
                install_dir: None,
                version: pre_install_snapshot.version.clone(),
            }),
            error_context: (!error_notes.is_empty()).then(|| error_notes.join("; ")),
        };
    }

    PriorRuntimeProbe {
        runtime: None,
        error_context: (!error_notes.is_empty()).then(|| error_notes.join("; ")),
    }
}

pub(super) fn finalize_manual_abort<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    pre_snapshot: &MiniBackendRuntimeState,
    profile: &str,
    raw_reason: &str,
) -> Result<MiniBackendRuntimeInstallResult, RuntimeError> {
    let cancelled = store.is_cancelled() || is_cancelled_error_message(raw_reason);
    let kind = if cancelled {
        InstallAbortKind::Cancelled
    } else {
        InstallAbortKind::Failed
    };
    let probe = resolve_prior_valid_runtime(app, pre_snapshot);
    let combined_reason = match (&probe.runtime, &probe.error_context) {
        (None, Some(ctx)) if !cancelled => format!("{raw_reason} ({ctx})"),
        _ => raw_reason.to_string(),
    };
    let sanitized = if cancelled {
        RUNTIME_INSTALL_CANCELLED_MESSAGE.to_string()
    } else {
        sanitize_install_error_message(&combined_reason)
    };
    let requested = (profile != "auto").then_some(profile);
    patch_runtime_state(
        app,
        store,
        build_install_abort_patch(kind, requested, &sanitized, probe.runtime.as_ref()),
    )?;
    Ok(install_result(false, profile, &sanitized))
}

/// Checks `installing` and applies `build_patch(&current_state)` atomically under `store.state.lock()`
/// so a concurrent installation starting on another thread can never have its progress overwritten.
pub(crate) fn apply_runtime_patch_if_idle(
    store: &MiniBackendRuntimeStore,
    build_patch: impl FnOnce(&MiniBackendRuntimeState) -> Option<MiniBackendRuntimePatch>,
) -> Result<Option<MiniBackendRuntimeState>, RuntimeError> {
    let mut guard = store
        .state
        .lock()
        .map_err(|_| RuntimeError::StatePoisoned)?;
    if is_runtime_install_in_progress(store) {
        return Ok(None);
    }
    let Some(patch) = build_patch(&guard) else {
        return Ok(None);
    };
    types::apply_patch(&mut guard, patch);
    guard.updated_at = Some(super::shared::now_millis());
    Ok(Some(guard.clone()))
}

pub(crate) fn patch_runtime_state_if_idle<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    build_patch: impl FnOnce(&MiniBackendRuntimeState) -> Option<MiniBackendRuntimePatch>,
) -> Result<Option<MiniBackendRuntimeState>, RuntimeError> {
    let Some(snapshot) = apply_runtime_patch_if_idle(store, build_patch)? else {
        return Ok(None);
    };
    if !is_runtime_install_in_progress(store) {
        let _ = app.emit_to("main", super::shared::RUNTIME_EVENT_CHANNEL, snapshot.clone());
    }
    Ok(Some(snapshot))
}

use archive::extract_runtime_archive;
use super::shared::{
    ensure_runtime_disk_space, estimate_runtime_install_required_bytes, is_retryable_status,
    node_arch, node_platform, resolve_artifacts_url, sha512_base64_file, write_runtime_selection,
};
pub use super::shared::patch_runtime_state;
use selection::{
    GENERIC_FALLBACK_REASON, ensure_manifest_schema_v2, format_runtime_status_message,
    is_manifest_for_current_platform, list_artifact_options, patch_resolving_profile,
    resolve_manifest_url, resolve_recommended_profile, resolve_startup_profile,
    runtime_install_dir, sanitize_runtime_fallback_reason,
};
pub use selection::{
    ResolvedSelectedRuntimeBinary, normalize_profile_override, resolve_runtime_profile,
    resolve_selected_runtime_binary,
};
use types::{MiniBackendRuntimeArtifactManifest, MiniBackendRuntimeInstallResult};
#[cfg(test)]
pub(crate) use types::apply_patch;
use types::{
    MiniBackendRuntimeArtifactOption, MiniBackendRuntimeSelection, RUNTIME_DOWNLOAD_DIR,
    RUNTIME_DOWNLOAD_RETRY_COUNT, install_result,
};
pub use types::{
    MiniBackendRuntimePatch, MiniBackendRuntimeState, MiniBackendRuntimeStore, RuntimeError,
};

pub(crate) fn is_runtime_install_in_progress(store: &MiniBackendRuntimeStore) -> bool {
    store.installing.load(Ordering::SeqCst)
}

#[tauri::command(rename = "desktop:list-mini-backend-runtime-artifacts")]
pub async fn list_mini_backend_runtime_artifacts<R: Runtime>(
    app: AppHandle<R>,
    store: State<'_, MiniBackendRuntimeStore>,
) -> Result<Vec<MiniBackendRuntimeArtifactOption>, RuntimeError> {
    list_runtime_artifacts(&app, &store).await
}

#[tauri::command(rename = "desktop:install-recommended-mini-backend-runtime")]
pub async fn install_recommended_mini_backend_runtime<R: Runtime>(
    app: AppHandle<R>,
    store: State<'_, MiniBackendRuntimeStore>,
    on_progress: Option<JavaScriptChannelId>,
) -> Result<MiniBackendRuntimeInstallResult, RuntimeError> {
    let channel = on_progress.and_then(|id| {
        app.get_webview_window("main").map(|webview_window| {
            id.channel_on::<_, MiniBackendRuntimeState>(webview_window.as_ref().clone())
        })
    });
    let Some(install_guard) = store.try_begin_install(channel) else {
        return Ok(MiniBackendRuntimeInstallResult {
            ok: false,
            profile: "auto".to_string(),
            reason: Some("runtime_manual_install_in_progress".to_string()),
        });
    };

    install_recommended_runtime(&app, &store, install_guard).await
}

#[tauri::command(rename = "desktop:install-mini-backend-runtime-profile")]
pub async fn install_mini_backend_runtime_profile<R: Runtime>(
    app: AppHandle<R>,
    store: State<'_, MiniBackendRuntimeStore>,
    profile: String,
    on_progress: Option<JavaScriptChannelId>,
) -> Result<MiniBackendRuntimeInstallResult, RuntimeError> {
    let channel = on_progress.and_then(|id| {
        app.get_webview_window("main").map(|webview_window| {
            id.channel_on::<_, MiniBackendRuntimeState>(webview_window.as_ref().clone())
        })
    });
    let Some(install_guard) = store.try_begin_install(channel) else {
        return Ok(MiniBackendRuntimeInstallResult {
            ok: false,
            profile,
            reason: Some("runtime_manual_install_in_progress".to_string()),
        });
    };

    install_runtime_profile(&app, &store, &profile, install_guard).await
}

#[tauri::command(rename = "desktop:runtime:cancel-install")]
pub fn cancel_mini_backend_runtime_install(store: State<'_, MiniBackendRuntimeStore>) -> bool {
    store.request_cancel()
}

pub fn snapshot_runtime_state<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
) -> Result<MiniBackendRuntimeState, RuntimeError> {
    refresh_runtime_context(app, store)?;
    let guard = store
        .state
        .lock()
        .map_err(|_| RuntimeError::StatePoisoned)?;
    Ok(guard.clone())
}

pub(crate) fn build_runtime_patch_from_device_payload(
    current: &MiniBackendRuntimeState,
    payload: &serde_json::Value,
    forced_cpu_fallback: Option<&str>,
) -> MiniBackendRuntimePatch {
    let requested_from_payload = normalize_profile_override(
        payload
            .get("profile")
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned),
    );
    let active_from_payload = normalize_profile_override(
        payload
            .get("active_profile")
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned),
    );
    let has_gpu = payload.get("has_gpu").and_then(|value| value.as_bool());
    let torch_gpu_available = payload
        .get("torch_gpu_available")
        .and_then(|value| value.as_bool());
    let onnx_gpu_available = payload
        .get("onnx_gpu_available")
        .and_then(|value| value.as_bool());
    let provider = payload
        .get("provider")
        .and_then(|value| value.as_str())
        .map(str::trim);

    let active_profile = if active_from_payload != "auto" {
        active_from_payload
    } else if has_gpu == Some(false) {
        "cpu".to_string()
    } else if requested_from_payload == "nvidia-tensorrt"
        && has_gpu == Some(true)
        && provider == Some("CUDAExecutionProvider")
    {
        "nvidia-cuda".to_string()
    } else if requested_from_payload != "auto" {
        requested_from_payload.clone()
    } else {
        current.active_profile.clone()
    };

    let payload_reason = sanitize_runtime_fallback_reason(
        payload
            .get("fallback_reason")
            .and_then(|value| value.as_str()),
    );
    let supervisor_reason = sanitize_runtime_fallback_reason(forced_cpu_fallback);
    let effective_reason = if active_profile == "cpu" {
        payload_reason.or(supervisor_reason)
    } else {
        payload_reason
    };

    let requested_profile = if requested_from_payload != "auto"
        && (requested_from_payload != "cpu" || effective_reason.is_none())
    {
        requested_from_payload
    } else if current.requested_profile != "auto" && !current.requested_profile.is_empty() {
        current.requested_profile.clone()
    } else {
        active_profile.clone()
    };

    let gpu_downgraded_to_cpu = active_profile == "cpu"
        && requested_profile != "cpu"
        && requested_profile != "auto";
    let effective_reason = if gpu_downgraded_to_cpu {
        effective_reason.or_else(|| Some(GENERIC_FALLBACK_REASON.to_string()))
    } else {
        effective_reason
    };

    let is_partial_onnx_fallback = active_profile != "cpu"
        && has_gpu != Some(false)
        && ((torch_gpu_available == Some(true) && onnx_gpu_available == Some(false))
            || (torch_gpu_available.is_none()
                && onnx_gpu_available.is_none()
                && provider == Some("CPUExecutionProvider"))
            || (active_profile == "apple-mps"
                && effective_reason.as_deref() == Some("coreml_only_for_onnx")));
    let is_total_fallback =
        active_profile == "cpu" && (gpu_downgraded_to_cpu || effective_reason.is_some());
    let status_message = format_runtime_status_message(
        effective_reason.as_deref(),
        &active_profile,
        is_partial_onnx_fallback,
    );

    MiniBackendRuntimePatch {
        requested_profile: Some(requested_profile),
        active_profile: Some(active_profile),
        last_error: Some(effective_reason),
        gpu_name: Some(
            payload
                .get("name")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .map(|value| value.trim().to_string()),
        ),
        vram_gb: Some(payload.get("vram_gb").and_then(|value| value.as_f64())),
        status: Some(if is_total_fallback {
            "fallback".to_string()
        } else {
            "ready".to_string()
        }),
        status_message: Some(status_message),
        ..Default::default()
    }
}

pub async fn sync_runtime_state_from_api_for_generation<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    expected_generation: Option<u64>,
) -> Result<(), RuntimeError> {
    let config = build_runtime_config(app);
    let endpoint = format!("{}/device/info", config.local_api_url.trim_end_matches('/'));
    let response = crate::sidecar::mini_backend::with_local_api_session(
        app,
        reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()?
            .get(endpoint),
    )
    .send()
    .await?;

    if !response.status().is_success() {
        return Err(RuntimeError::Message(format!(
            "device info request returned HTTP {}",
            response.status().as_u16()
        )));
    }

    let payload: serde_json::Value = response.json().await?;
    let sidecar_store = app.state::<crate::sidecar::recovery::MiniBackendSidecarStore>();
    if let Some(generation) = expected_generation
        && !sidecar_store.is_current_generation(generation)
    {
        return Ok(());
    }

    let forced_cpu_fallback = sidecar_store.forced_cpu_fallback();
    refresh_runtime_context(app, store)?;
    patch_runtime_state_if_idle(app, store, |current| {
        if let Some(generation) = expected_generation
            && !sidecar_store.is_current_generation(generation)
        {
            return None;
        }
        Some(build_runtime_patch_from_device_payload(
            current,
            &payload,
            forced_cpu_fallback.as_deref(),
        ))
    })?;
    Ok(())
}

fn refresh_runtime_context<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
) -> Result<(), RuntimeError> {
    let runtime_artifacts_url = resolve_artifacts_url(app)?;
    let download_cache_dir = Some(
        env::temp_dir()
            .join(RUNTIME_DOWNLOAD_DIR)
            .to_string_lossy()
            .to_string(),
    );
    let mut guard = store
        .state
        .lock()
        .map_err(|_| RuntimeError::StatePoisoned)?;
    guard.runtime_artifacts_url = runtime_artifacts_url;
    guard.download_cache_dir = download_cache_dir;
    Ok(())
}

fn set_manual_install_blocked<R: Runtime>(
    app: &AppHandle<R>,
    store: &MiniBackendRuntimeStore,
    reason: &str,
    requested_profile: &str,
) -> Result<(), RuntimeError> {
    let snapshot = snapshot_runtime_state(app, store)?;
    let message = if reason == "cpu-not-required" {
        "This device does not need a downloadable GPU runtime profile."
    } else {
        "Manual runtime artifact install is only available in the packaged app."
    };
    patch_runtime_state(
        app,
        store,
        MiniBackendRuntimePatch {
            status: Some("ready".to_string()),
            status_message: Some(Some(message.to_string())),
            requested_profile: Some(requested_profile.to_string()),
            active_profile: Some(snapshot.active_profile),
            source: Some(snapshot.source),
            last_error: Some(None),
            attempt: Some(0),
            max_attempts: Some(0),
            progress: Some(None),
            ..Default::default()
        },
    )?;
    Ok(())
}
