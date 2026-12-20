use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result};
use serde_json::json;

use crate::ai::client::ToolDefinition;

use super::chunker::normalize_rel_path;
use super::store::RagStore;

const MAX_READ_LINES: usize = 120;
const MAX_READ_CHARS: usize = 5500;

#[derive(Debug, Clone)]
pub struct ReleaseSummary {
    pub version: String,
    pub date: String,
    pub headline: String,
}

#[derive(Debug, Clone)]
pub struct RepoSnapshot {
    pub current_version: String,
    pub recent_releases: Vec<ReleaseSummary>,
}

impl RepoSnapshot {
    pub fn format_for_system_prompt(&self) -> String {
        let releases_str = if self.recent_releases.is_empty() {
            "No CHANGELOG.md releases parsed.".to_string()
        } else {
            self.recent_releases
                .iter()
                .take(4)
                .map(|r| {
                    if r.headline.is_empty() {
                        format!("- v{} ({})", r.version, r.date)
                    } else {
                        format!("- v{} ({}): {}", r.version, r.date, r.headline)
                    }
                })
                .collect::<Vec<_>>()
                .join("\n")
        };

        format!(
            "Current latest version in repo: v{}\nRecent releases:\n{}\n\nRepository architecture:\n\
            - `apps/tauri/src-tauri/src/`: Tauri v2 desktop shell (storage, models dir, updater/UI hotswap, sidecar)\n\
            - `packages/interface/src/`: React + Tailwind v4 + Zustand UI (`pages/settings/`, `components/models/`, `themes/classic` & `noir`, `i18n/langs/en.ts` & `ptBR.ts`)\n\
            - `packages/mini-backend/`: Python FastAPI AI sidecar (`core/models_store.py`, `core/download_jobs.py`, `pipelines/`, `models/`)\n\
            - `packages/ui/`: Shared UI primitives & modals",
            self.current_version, releases_str
        )
    }
}

pub fn build_repo_snapshot(repo_root: &Path) -> RepoSnapshot {
    let mut current_version = read_tauri_version(repo_root).unwrap_or_default();
    let sections = parse_changelog_sections(repo_root);

    if current_version.is_empty() {
        if let Some(first) = sections.first() {
            current_version = first.version.clone();
        } else {
            current_version = "unknown".to_string();
        }
    }

    let recent_releases = sections
        .into_iter()
        .take(5)
        .map(|s| {
            let headline = s
                .body
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty() && !l.starts_with("###"))
                .unwrap_or("")
                .chars()
                .take(180)
                .collect::<String>();
            ReleaseSummary {
                version: s.version,
                date: s.date,
                headline,
            }
        })
        .collect();

    RepoSnapshot {
        current_version,
        recent_releases,
    }
}

fn read_tauri_version(repo_root: &Path) -> Option<String> {
    let path = repo_root.join("apps/tauri/src-tauri/tauri.conf.json");
    let raw = fs::read_to_string(path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    val.get("version")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[derive(Debug, Clone)]
struct ChangelogSection {
    version: String,
    date: String,
    start_line: usize,
    end_line: usize,
    body: String,
}

fn parse_changelog_sections(repo_root: &Path) -> Vec<ChangelogSection> {
    let path = repo_root.join("CHANGELOG.md");
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    parse_changelog_text(&raw)
}

fn parse_changelog_text(raw: &str) -> Vec<ChangelogSection> {
    let lines: Vec<&str> = raw.lines().collect();
    let mut headers: Vec<(usize, String, String)> = Vec::new();

    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("## [") {
            if let Some(close_idx) = rest.find(']') {
                let ver = rest[..close_idx].trim().to_string();
                if ver.eq_ignore_ascii_case("unreleased") {
                    continue;
                }
                let date = rest[close_idx + 1..]
                    .trim()
                    .trim_start_matches('-')
                    .trim()
                    .to_string();
                headers.push((idx, ver, date));
            }
        }
    }

    let mut sections = Vec::with_capacity(headers.len());
    for i in 0..headers.len() {
        let (start_idx, ref ver, ref date) = headers[i];
        let end_idx = headers
            .get(i + 1)
            .map(|(next_start, _, _)| *next_start)
            .unwrap_or(lines.len());
        let body = lines[(start_idx + 1).min(end_idx)..end_idx].join("\n");
        sections.push(ChangelogSection {
            version: ver.clone(),
            date: date.clone(),
            start_line: start_idx + 1,
            end_line: end_idx,
            body: body.trim().to_string(),
        });
    }

    sections
}

pub fn get_release_info(
    repo_root: &Path,
    version_query: Option<&str>,
) -> (String, Option<(usize, usize)>) {
    let sections = parse_changelog_sections(repo_root);
    if sections.is_empty() {
        return (
            "CHANGELOG.md was not found or has no parsed release sections.".to_string(),
            None,
        );
    }

    let normalized_query = version_query
        .map(|v| v.trim().trim_start_matches(['v', 'V']).to_ascii_lowercase())
        .filter(|v| !v.is_empty() && v != "latest");

    if let Some(target_ver) = normalized_query {
        if let Some(pos) = sections
            .iter()
            .position(|s| s.version.to_ascii_lowercase() == target_ver)
        {
            let mut out = String::new();
            let mut min_line = sections[pos].start_line;
            let max_line = sections[pos].end_line;

            if pos > 0 {
                out.push_str(&format!(
                    "Newer releases after v{}:\n",
                    sections[pos].version
                ));
                for newer in sections[..pos].iter().take(2) {
                    min_line = min_line.min(newer.start_line);
                    let snippet: String = newer.body.chars().take(1200).collect();
                    out.push_str(&format!(
                        "\n## [{}] - {} (CHANGELOG.md L{}-{})\n{}\n",
                        newer.version, newer.date, newer.start_line, newer.end_line, snippet
                    ));
                }
                out.push('\n');
            }

            let target = &sections[pos];
            let target_snippet: String = target.body.chars().take(1600).collect();
            out.push_str(&format!(
                "Requested release:\n## [{}] - {} (CHANGELOG.md L{}-{})\n{}",
                target.version, target.date, target.start_line, target.end_line, target_snippet
            ));

            return (out, Some((min_line, max_line)));
        }
    }

    let mut out = format!("Latest release: v{}\n", sections[0].version);
    let min_line = sections[0].start_line;
    let mut max_line = sections[0].end_line;
    for sec in sections.iter().take(3) {
        max_line = max_line.max(sec.end_line);
        let snippet: String = sec.body.chars().take(1000).collect();
        out.push_str(&format!(
            "\n## [{}] - {} (CHANGELOG.md L{}-{})\n{}\n",
            sec.version, sec.date, sec.start_line, sec.end_line, snippet
        ));
    }

    (out, Some((min_line, max_line)))
}

pub(crate) async fn build_repo_snapshot_async(repo_root: PathBuf) -> Result<RepoSnapshot> {
    tokio::task::spawn_blocking(move || build_repo_snapshot(&repo_root))
        .await
        .context("repo snapshot blocking task failed")
}

pub(crate) async fn get_release_info_async(
    repo_root: PathBuf,
    version_query: Option<String>,
) -> Result<(String, Option<(usize, usize)>)> {
    tokio::task::spawn_blocking(move || {
        get_release_info(&repo_root, version_query.as_deref())
    })
    .await
    .context("release info blocking task failed")
}

pub(crate) async fn read_repo_file_lines_async(
    repo_root: PathBuf,
    store: Arc<RagStore>,
    rel_path: String,
    start_line: usize,
    end_line: usize,
) -> Result<String> {
    tokio::task::spawn_blocking(move || {
        read_repo_file_lines(&repo_root, &store, &rel_path, start_line, end_line)
    })
    .await
    .context("repo file read blocking task failed")?
}

fn is_forbidden_secret_path(norm_lower: &str) -> bool {
    let filename = norm_lower.rsplit('/').next().unwrap_or(norm_lower);
    filename == ".env"
        || (filename.starts_with(".env.") && filename != ".env.example")
        || filename.ends_with(".pem")
        || filename.ends_with(".key")
        || filename.contains("id_rsa")
        || filename.contains("credentials")
        || norm_lower.contains("state/bot-deploy")
}

pub fn read_repo_file_lines(
    repo_root: &Path,
    store: &RagStore,
    rel_path: &str,
    start_line: usize,
    end_line: usize,
) -> Result<String> {
    let norm = normalize_rel_path(rel_path);
    let lower = norm.to_ascii_lowercase();

    if norm.is_empty()
        || norm.starts_with('/')
        || norm.contains("..")
        || is_forbidden_secret_path(&lower)
    {
        anyhow::bail!("access denied for path `{rel_path}`");
    }

    if !store.is_indexed_file(&norm)? {
        anyhow::bail!("file `{norm}` is not in the indexed repository allowlist");
    }

    let safe_start = start_line.max(1);
    let safe_end = end_line.max(safe_start).min(safe_start + MAX_READ_LINES - 1);

    let canon_root = repo_root
        .canonicalize()
        .unwrap_or_else(|_| repo_root.to_path_buf());
    let full_path = repo_root.join(&norm);

    if let Ok(canon_file) = full_path.canonicalize() {
        if !canon_file.starts_with(&canon_root) {
            anyhow::bail!("path `{norm}` resolves outside repository root");
        }
        if let Ok(raw) = fs::read_to_string(&canon_file) {
            let lines: Vec<&str> = raw.lines().collect();
            if lines.is_empty() {
                return Ok(format!("`{norm}` is empty."));
            }
            let total = lines.len();
            let s_idx = safe_start.saturating_sub(1).min(total.saturating_sub(1));
            let e_idx = safe_end.min(total);
            let mut out = format!("`{norm}` (L{}-{} of {}):\n", s_idx + 1, e_idx, total);
            for (idx, line) in lines[s_idx..e_idx].iter().enumerate() {
                let next_line = format!("L{}: {}\n", s_idx + idx + 1, line);
                if out.len() + next_line.len() > MAX_READ_CHARS {
                    out.push_str("...[truncated]");
                    break;
                }
                out.push_str(&next_line);
            }
            return Ok(out);
        }
    }

    if let Some(from_chunks) = store.get_file_lines_from_chunks(&norm, safe_start, safe_end)? {
        return Ok(format!(
            "`{norm}` (L{safe_start}-{safe_end}, from index):\n{from_chunks}"
        ));
    }

    anyhow::bail!("could not read `{norm}` from disk or index");
}

pub fn extract_version_mention(text: &str) -> Option<String> {
    for raw_tok in text.split(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | '?' | '!' | '(' | ')' | '`')) {
        let trimmed = raw_tok
            .trim_matches('.')
            .trim_start_matches(['v', 'V'])
            .trim_start_matches('.');
        let parts: Vec<&str> = trimmed.split('.').collect();
        if parts.len() == 3
            && parts
                .iter()
                .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        {
            return Some(trimmed.to_string());
        }
    }
    None
}

pub fn support_tool_definitions(
    include_web_search: bool,
    include_ui_atlas: bool,
) -> Vec<ToolDefinition> {
    let mut tools = vec![
        ToolDefinition::function(
            "get_release_info",
            "Read CHANGELOG.md release notes for a specific KŌMA Studio version (e.g. '1.4.7' or '1.4.8') or 'latest'. When querying an older version, also shows newer releases so you can tell the user if a feature was added in a later update.",
            json!({
                "type": "object",
                "properties": {
                    "version": {
                        "type": "string",
                        "description": "Optional semver like '1.4.7', '1.4.8', or 'latest'"
                    }
                }
            }),
        ),
        ToolDefinition::function(
            "search_codebase",
            "Hybrid search across KŌMA Studio source code and docs. Supports filtering by area or path_prefix.",
            json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Keywords, setting name, error message, or symbol"
                    },
                    "area": {
                        "type": "string",
                        "description": "Optional area: tauri-rust-desktop, studio-react-interface, ai-python-sidecar, design-system-ui, repository-docs"
                    },
                    "path_prefix": {
                        "type": "string",
                        "description": "Optional path prefix like 'packages/interface/src/pages/settings' or 'apps/tauri/src-tauri'"
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Max chunks to return (1-8)"
                    }
                },
                "required": ["query"]
            }),
        ),
        ToolDefinition::function(
            "grep_repo",
            "Exact case-insensitive substring search across indexed repository files (ideal for finding IPC commands, env vars like KOMA_MODELS_ROOT, or UI component names).",
            json!({
                "type": "object",
                "properties": {
                    "pattern": {
                        "type": "string",
                        "description": "Exact substring to search for"
                    },
                    "path_prefix": {
                        "type": "string",
                        "description": "Optional path prefix filter"
                    },
                    "max_results": {
                        "type": "integer",
                        "description": "Max line hits (1-20)"
                    }
                },
                "required": ["pattern"]
            }),
        ),
        ToolDefinition::function(
            "list_files",
            "List indexed file paths in the repository matching an optional path prefix and/or filename substring.",
            json!({
                "type": "object",
                "properties": {
                    "path_prefix": {
                        "type": "string",
                        "description": "Optional directory prefix"
                    },
                    "name_contains": {
                        "type": "string",
                        "description": "Optional substring in path/filename"
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Max paths to list (1-40)"
                    }
                }
            }),
        ),
        ToolDefinition::function(
            "read_file_lines",
            "Read an exact line range (max 120 lines) from an indexed repository file to verify implementation details before answering.",
            json!({
                "type": "object",
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "Repository-relative file path (e.g. 'packages/mini-backend/core/models_store.py')"
                    },
                    "start_line": {
                        "type": "integer",
                        "description": "1-based start line"
                    },
                    "end_line": {
                        "type": "integer",
                        "description": "1-based end line"
                    }
                },
                "required": ["file_path", "start_line", "end_line"]
            }),
        ),
        ToolDefinition::function(
            "search_github_issues",
            "Search existing open/closed GitHub issues and PRs on the repository to check if a bug or feature request is already tracked.",
            json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Short search query in English"
                    }
                },
                "required": ["query"]
            }),
        ),
        ToolDefinition::function(
            "flag_github_opportunity",
            "Flag that this conversation surfaced a genuine bug, missing feature, or improvement worth opening as a GitHub Issue or Draft PR. Does NOT publish anything — it only attaches a user-permission confirmation card to your reply.",
            json!({
                "type": "object",
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["issue", "draft_pr"],
                        "description": "Whether an 'issue' or 'draft_pr' fits best"
                    },
                    "reason": {
                        "type": "string",
                        "description": "Brief reason why this is worth tracking on GitHub"
                    },
                    "summary": {
                        "type": "string",
                        "description": "Concise technical summary of the bug or feature"
                    }
                },
                "required": ["kind", "reason", "summary"]
            }),
        ),
    ];

    if include_ui_atlas {
        tools.push(ToolDefinition::function(
            "search_ui_screenshots",
            "Search the KŌMA Studio UI Visual Atlas for cropped screenshots of specific buttons, panels, modals, or settings tabs.",
            json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Keywords describing the UI screen, button, or workflow (English or Portuguese)"
                    },
                    "category": {
                        "type": "string",
                        "description": "Optional category filter: navigation, workspace, aio, models, cleaner, typesetter, translator, export, utilities, settings, shortcuts"
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Max matching screenshots to return (1-8)"
                    }
                },
                "required": ["query"]
            }),
        ));
        tools.push(ToolDefinition::function(
            "attach_ui_screenshots",
            "Attach 1 to 4 cropped KŌMA Studio UI screenshots to your Discord reply in step-by-step order to visually guide the user to exact buttons, menus, or settings.",
            json!({
                "type": "object",
                "properties": {
                    "shot_ids": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Ordered list of 1-4 valid UI shot IDs from the UI Visual Atlas (e.g. ['aio-sidebar-manage-models', 'model-manager-modal', 'model-card-install'])"
                    },
                    "captions": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional concise step labels matching each shot_id in order"
                    }
                },
                "required": ["shot_ids"]
            }),
        ));
    }

    if include_web_search {
        tools.push(ToolDefinition::function(
            "web_search",
            "Search the web via /v1/search for external documentation, GPU driver issues, HuggingFace models, or OS-specific errors outside the KŌMA codebase.",
            json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Web search query"
                    },
                    "max_results": {
                        "type": "integer",
                        "description": "Number of results (1-6)"
                    },
                    "topic": {
                        "type": "string",
                        "enum": ["general", "news"],
                        "description": "Search topic"
                    }
                },
                "required": ["query"]
            }),
        ));
    }

    tools
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rag::chunker::CodeChunk;

    #[test]
    fn extracts_semver_from_user_questions() {
        assert_eq!(
            extract_version_mention("In version v1.4.7 can I change model location?"),
            Some("1.4.7".to_string())
        );
        assert_eq!(
            extract_version_mention("na versao v.1.4.7?"),
            Some("1.4.7".to_string())
        );
        assert_eq!(
            extract_version_mention("na versao 1.4.7?"),
            Some("1.4.7".to_string())
        );
    }

    #[test]
    fn parses_changelog_and_includes_newer_releases() {
        let sample = "# Changelog\n\n## [1.4.8] - 2026-12-01\nAdded custom Model Vault storage folder.\n\n## [1.4.7] - 2026-12-01\nAdded 6 lightweight models.\n";
        let sections = parse_changelog_text(sample);
        assert_eq!(sections.len(), 2);
        assert_eq!(sections[0].version, "1.4.8");
        assert_eq!(sections[1].version, "1.4.7");
    }

    #[test]
    fn read_repo_file_lines_blocks_traversal_and_unindexed_secrets() {
        let store = RagStore::open_in_memory().unwrap();
        let chunks = vec![CodeChunk {
            file_path: "README.md".into(),
            start_line: 1,
            end_line: 3,
            area: "repository-docs".into(),
            symbol: None,
            content: "Line 1\nLine 2\nLine 3".into(),
        }];
        store
            .upsert_file_chunks("README.md", "h1", &chunks, &[None])
            .unwrap();

        let tmp = std::env::temp_dir();
        assert!(read_repo_file_lines(&tmp, &store, "../../.env", 1, 10).is_err());
        assert!(read_repo_file_lines(&tmp, &store, ".env", 1, 10).is_err());
        assert!(read_repo_file_lines(&tmp, &store, "state/bot-deploy/.env", 1, 10).is_err());
        assert!(read_repo_file_lines(&tmp, &store, "not-indexed.rs", 1, 10).is_err());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn async_repo_tool_wrappers_offload_blocking_reads() {
        let repo_root =
            std::env::temp_dir().join(format!("koma-rag-async-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&repo_root).unwrap();
        std::fs::write(
            repo_root.join("CHANGELOG.md"),
            "# Changelog\n\n## [1.4.8] - 2026-12-01\nAdded storage folder.\n",
        )
        .unwrap();
        std::fs::write(repo_root.join("README.md"), "line one\nline two\nline three\n").unwrap();

        let store = RagStore::open_in_memory().unwrap();
        let chunks = vec![CodeChunk {
            file_path: "README.md".into(),
            start_line: 1,
            end_line: 3,
            area: "repository-docs".into(),
            symbol: None,
            content: "line one\nline two\nline three".into(),
        }];
        store
            .upsert_file_chunks("README.md", "h1", &chunks, &[None])
            .unwrap();

        let snapshot = build_repo_snapshot_async(repo_root.clone()).await.unwrap();
        assert_eq!(snapshot.current_version, "1.4.8");
        let (info, span) = get_release_info_async(repo_root.clone(), Some("1.4.8".into()))
            .await
            .unwrap();
        assert!(info.contains("1.4.8"));
        assert!(span.is_some());
        let lines = read_repo_file_lines_async(
            repo_root.clone(),
            Arc::new(store),
            "README.md".into(),
            1,
            2,
        )
        .await
        .unwrap();
        assert!(lines.contains("line one"));

        let store = RagStore::open_in_memory().unwrap();
        assert!(read_repo_file_lines_async(
            repo_root.clone(),
            Arc::new(store),
            "../../.env".into(),
            1,
            10,
        )
        .await
        .is_err());
        assert!(read_repo_file_lines_async(
            repo_root.clone(),
            Arc::new(RagStore::open_in_memory().unwrap()),
            "not-indexed.rs".into(),
            1,
            10,
        )
        .await
        .is_err());

        let _ = std::fs::remove_dir_all(&repo_root);
    }

    #[test]
    fn real_repo_query_of_older_release_surfaces_newer_releases() {
        let repo_root = Path::new("../..");
        let Ok(raw) = fs::read_to_string(repo_root.join("CHANGELOG.md")) else {
            return;
        };
        let sections = parse_changelog_text(&raw);
        let Some(target) = sections.get(2) else {
            return;
        };
        let newest = &sections[0].version;
        let immediately_newer = &sections[1].version;

        let (info, span) = get_release_info(repo_root, Some(&target.version));
        assert!(span.is_some());
        assert!(info.contains(&target.version));
        assert!(info.contains(newest));
        assert!(info.contains(immediately_newer));
    }
}
