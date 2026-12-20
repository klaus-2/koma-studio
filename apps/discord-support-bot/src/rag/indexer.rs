use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use anyhow::Result;
use ignore::WalkBuilder;
use tracing::{debug, info, warn};

use crate::ai::AiClient;
use crate::config::AppConfig;

use super::chunker::{chunk_file, normalize_rel_path, sha256_hex, should_index_path, CodeChunk};
use super::store::RagStore;

const MAX_FILE_BYTES: u64 = 1024 * 1024;
const EMBED_BATCH_SIZE: usize = 16;
const BACKFILL_CAP_PER_SYNC: usize = 400;

#[derive(Debug, Clone, Default)]
pub struct IndexReport {
    pub scanned_files: usize,
    pub updated_files: usize,
    pub skipped_unchanged: usize,
    pub removed_files: usize,
    pub indexed_chunks: usize,
    pub backfilled_embeddings: usize,
    pub embeddings_enabled: bool,
}

fn ensure_embedding_family_consistency(
    store: &RagStore,
    configured_model: &str,
    resolved_model: Option<&str>,
    dims: usize,
) -> Result<()> {
    let family = resolved_model
        .filter(|m| !m.trim().is_empty())
        .unwrap_or(configured_model);
    let sig = format!("{family}:{dims}");
    let prev = store.get_meta("embed_family_sig")?;
    if prev.as_deref() != Some(sig.as_str()) {
        if prev.is_some() {
            warn!(
                "Embedding family changed ({:?} -> {}), clearing incompatible vector cache",
                prev, sig
            );
            store.clear_all_embeddings()?;
        }
        store.set_meta("embed_family_sig", &sig)?;
    }
    Ok(())
}

fn format_embed_input(
    file_path: &str,
    area: &str,
    symbol: Option<&str>,
    content: &str,
) -> String {
    let header = match symbol {
        Some(sym) => format!("{file_path} [{area}] ({sym})"),
        None => format!("{file_path} [{area}]"),
    };
    format!("{header}\n{content}")
}

#[derive(Debug, Clone)]
pub enum SyncOutcome {
    Completed(IndexReport),
    AlreadyInProgress,
}

enum PreparedFile {
    Unreadable,
    Unchanged,
    Empty,
    Ready { hash: String, chunks: Vec<CodeChunk> },
}

pub async fn sync_repository(
    store: Arc<RagStore>,
    ai: Arc<AiClient>,
    config: &AppConfig,
    force: bool,
) -> Result<SyncOutcome> {
    let Some(_sync_guard) = store.try_lock_sync() else {
        info!("RAG repository sync skipped: another sync is already in progress");
        return Ok(SyncOutcome::AlreadyInProgress);
    };

    let repo_root = config.repo_root.clone();
    let chunk_lines = config.rag_chunk_lines;
    let chunk_overlap = config.rag_chunk_overlap;
    let embeddings_enabled = ai.embeddings_likely_available();
    let (files, mut report) = store
        .run_blocking(move |store| {
            if !repo_root.exists() {
                anyhow::bail!("repository root does not exist: {}", repo_root.display());
            }
            let files = collect_candidate_files(&repo_root);
            let mut report = IndexReport {
                scanned_files: files.len(),
                embeddings_enabled,
                ..Default::default()
            };
            let existing_paths = store.list_indexed_files()?;
            let seen_paths: HashSet<String> = files.iter().map(|(rel, _)| rel.clone()).collect();
            for stale in existing_paths.difference(&seen_paths) {
                if let Err(err) = store.delete_file(stale) {
                    warn!("failed deleting stale file {stale} from RAG DB: {err}");
                } else {
                    report.removed_files += 1;
                }
            }
            Ok((files, report))
        })
        .await?;

    let mut embed_offline_warned = false;
    let mut family_checked = false;

    for (rel_path, full_path) in files {
        let prepared = {
            let rel_path = rel_path.clone();
            store
                .run_blocking(move |store| {
                    let Ok(content) = fs::read_to_string(&full_path) else {
                        return Ok(PreparedFile::Unreadable);
                    };
                    let hash = sha256_hex(&content);
                    if !force {
                        if let Ok(Some(prev_hash)) = store.get_file_hash(&rel_path) {
                            if prev_hash == hash {
                                return Ok(PreparedFile::Unchanged);
                            }
                        }
                    }
                    let chunks = chunk_file(&rel_path, &content, chunk_lines, chunk_overlap);
                    if chunks.is_empty() {
                        return Ok(PreparedFile::Empty);
                    }
                    Ok(PreparedFile::Ready { hash, chunks })
                })
                .await?
        };

        let (hash, chunks) = match prepared {
            PreparedFile::Unreadable | PreparedFile::Empty => continue,
            PreparedFile::Unchanged => {
                report.skipped_unchanged += 1;
                continue;
            }
            PreparedFile::Ready { hash, chunks } => (hash, chunks),
        };

        let mut embeddings: Vec<Option<Vec<f32>>> = Vec::with_capacity(chunks.len());
        let mut family_update: Option<(String, Option<String>, usize)> = None;
        if report.embeddings_enabled {
            let texts: Vec<String> = chunks
                .iter()
                .map(|c| format_embed_input(&c.file_path, &c.area, c.symbol.as_deref(), &c.content))
                .collect();

            for batch in texts.chunks(EMBED_BATCH_SIZE) {
                match ai.embed_batch_with_meta(batch).await {
                    Ok(out) => {
                        if !family_checked && family_update.is_none() {
                            if let Some(first) = out.vectors.first() {
                                family_update = Some((
                                    ai.embed_model().to_owned(),
                                    out.model.clone(),
                                    first.len(),
                                ));
                            }
                        }
                        for vec in out.vectors {
                            embeddings.push(Some(vec));
                        }
                    }
                    Err(err) => {
                        if !embed_offline_warned {
                            warn!(
                                "embedding endpoint unavailable during indexing (falling back to SQLite FTS5 keyword search): {err}"
                            );
                            embed_offline_warned = true;
                        }
                        report.embeddings_enabled = false;
                        while embeddings.len() < chunks.len() {
                            embeddings.push(None);
                        }
                        break;
                    }
                }
            }
        } else {
            embeddings.resize(chunks.len(), None);
        }

        let had_family_update = family_update.is_some();
        let chunk_count = chunks.len();
        let upsert_rel = rel_path.clone();
        store
            .run_blocking(move |store| {
                if let Some((configured, resolved, dims)) = family_update {
                    ensure_embedding_family_consistency(
                        store,
                        &configured,
                        resolved.as_deref(),
                        dims,
                    )?;
                }
                store.upsert_file_chunks(&upsert_rel, &hash, &chunks, &embeddings)
            })
            .await?;
        if had_family_update {
            family_checked = true;
        }
        report.updated_files += 1;
        report.indexed_chunks += chunk_count;
        debug!("indexed {} ({} chunks)", rel_path, chunk_count);
    }

    if report.embeddings_enabled {
        let missing = store
            .run_blocking(|store| store.list_chunks_missing_embeddings(BACKFILL_CAP_PER_SYNC))
            .await?;
        for batch in missing.chunks(EMBED_BATCH_SIZE) {
            let inputs: Vec<String> = batch
                .iter()
                .map(|c| format_embed_input(&c.file_path, &c.area, c.symbol.as_deref(), &c.content))
                .collect();

            match ai.embed_batch_with_meta(&inputs).await {
                Ok(out) => {
                    let family_update = if !family_checked {
                        out.vectors
                            .first()
                            .map(|first| (ai.embed_model().to_owned(), out.model.clone(), first.len()))
                    } else {
                        None
                    };
                    let had_family_update = family_update.is_some();
                    let ids: Vec<i64> = batch.iter().map(|chunk| chunk.id).collect();
                    let vectors = out.vectors;
                    let updated = store
                        .run_blocking(move |store| {
                            if let Some((configured, resolved, dims)) = family_update {
                                ensure_embedding_family_consistency(
                                    store,
                                    &configured,
                                    resolved.as_deref(),
                                    dims,
                                )?;
                            }
                            let mut count = 0usize;
                            for (id, vec) in ids.into_iter().zip(vectors) {
                                store.update_chunk_embedding(id, &vec)?;
                                count += 1;
                            }
                            Ok(count)
                        })
                        .await?;
                    if had_family_update {
                        family_checked = true;
                    }
                    report.backfilled_embeddings += updated;
                }
                Err(err) => {
                    warn!("embedding backfill paused (endpoint error): {err}");
                    report.embeddings_enabled = false;
                    break;
                }
            }
        }
    }

    info!(
        "RAG repo sync complete: scanned={}, updated={}, skipped={}, removed={}, chunks={}, backfilled={}, embeddings={}",
        report.scanned_files,
        report.updated_files,
        report.skipped_unchanged,
        report.removed_files,
        report.indexed_chunks,
        report.backfilled_embeddings,
        report.embeddings_enabled
    );

    Ok(SyncOutcome::Completed(report))
}

fn collect_candidate_files(repo_root: &Path) -> Vec<(String, std::path::PathBuf)> {
    let mut out = Vec::new();
    let walker = WalkBuilder::new(repo_root)
        .hidden(false)
        .git_ignore(true)
        .git_exclude(true)
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            !matches!(
                name.as_ref(),
                ".git"
                    | "node_modules"
                    | "target"
                    | ".worktrees"
                    | "dist"
                    | "__pycache__"
                    | ".sisyphus"
                    | ".devflow"
                    | ".zcode"
                    | ".zcode-e2e"
                    | "release-artifacts"
                    | "state"
                    | "koma-motion"
            )
        })
        .build();

    for entry in walker.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.len() == 0 || meta.len() > MAX_FILE_BYTES {
            continue;
        }
        let Ok(rel) = path.strip_prefix(repo_root) else {
            continue;
        };
        let rel_str = normalize_rel_path(&rel.to_string_lossy());
        if should_index_path(&rel_str) {
            out.push((rel_str, path.to_path_buf()));
        }
    }

    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AppConfig;
    use std::path::PathBuf;

    fn test_config(repo_root: PathBuf) -> AppConfig {
        AppConfig {
            discord_token: "test".into(),
            discord_guild_id: None,
            support_channel_ids: Vec::new(),
            mod_log_channel_id: None,
            staff_role_ids: Vec::new(),
            ai_api_base_url: "http://127.0.0.1:1/v1".into(),
            ai_api_key: None,
            ai_chat_model: "disabled".into(),
            ai_embed_model: "disabled".into(),
            ai_timeout_secs: 1,
            ai_tools_enabled: false,
            ai_max_tool_rounds: 1,
            ai_decisions_enabled: false,
            ai_decision_model: "disabled".into(),
            ai_search_enabled: false,
            ai_search_engine: None,
            ai_tts_enabled: false,
            ai_tts_model: "disabled".into(),
            ai_tts_voice: "alloy".into(),
            repo_root,
            rag_db_path: PathBuf::from(":memory:"),
            rag_top_k: 5,
            rag_chunk_lines: 20,
            rag_chunk_overlap: 2,
            rag_sync_interval_secs: 60,
            ui_atlas_dir: PathBuf::from("./ui-atlas"),
            ui_atlas_enabled: false,
            ui_atlas_max_images: 4,
            github_token: None,
            github_owner: "owner".into(),
            github_repo: "repo".into(),
            github_base_branch: "main".into(),
            release_channel_id: None,
            release_check_interval_secs: 60,
            release_ping_role_id: None,
            release_include_prereleases: false,
            moderation_enabled: false,
            mod_flood_max_msgs: 10,
            mod_flood_window_secs: 60,
            mod_max_mentions: 10,
            mod_block_invites: false,
            user_cooldown_secs: 1,
            bot_statuses: Vec::new(),
            bot_status_rotate_secs: 60,
            auto_threads_enabled: false,
            thread_min_question_chars: 10,
            thread_min_answer_chars: 10,
        }
    }

    fn temp_repo() -> PathBuf {
        let root = std::env::temp_dir().join(format!("koma-rag-sync-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("README.md"), "# Test\n\nhello\n").unwrap();
        root
    }

    #[tokio::test]
    async fn overlapping_sync_is_reported_and_completes_after_guard_release() {
        let repo_root = temp_repo();
        let config = test_config(repo_root.clone());
        let store = Arc::new(RagStore::open_in_memory().unwrap());
        let ai = Arc::new(AiClient::from_config(&config).unwrap());

        let guard = store.try_lock_sync().unwrap();
        let outcome = sync_repository(Arc::clone(&store), Arc::clone(&ai), &config, false)
            .await
            .unwrap();
        assert!(matches!(outcome, SyncOutcome::AlreadyInProgress));

        drop(guard);
        let outcome = sync_repository(store, ai, &config, false).await.unwrap();
        match outcome {
            SyncOutcome::Completed(report) => {
                assert_eq!(report.scanned_files, 1);
                assert_eq!(report.updated_files, 1);
            }
            SyncOutcome::AlreadyInProgress => panic!("sync should run after guard release"),
        }

        let _ = std::fs::remove_dir_all(&repo_root);
    }

    #[tokio::test]
    async fn missing_repo_root_error_releases_sync_guard() {
        let config = test_config(PathBuf::from("/definitely/missing/koma-rag-repo"));
        let store = Arc::new(RagStore::open_in_memory().unwrap());
        let ai = Arc::new(AiClient::from_config(&config).unwrap());

        let result = sync_repository(Arc::clone(&store), ai, &config, false).await;
        assert!(result.is_err());
        assert!(store.try_lock_sync().is_some());
    }
}
