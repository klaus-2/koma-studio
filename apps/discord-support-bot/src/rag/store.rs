use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use tokio::sync::{Mutex as AsyncMutex, MutexGuard};
use rusqlite::{params, Connection, OptionalExtension, Row};

use super::chunker::{is_test_or_noise_path, split_identifier_tokens, CodeChunk};
use super::query::{
    build_expanded_fts_query, build_strict_fts_query, cosine_similarity, decode_embedding,
    encode_embedding, extract_keywords,
};

const SCHEMA_VERSION: &str = "2";

#[derive(Debug, Clone)]
pub struct RetrievedChunk {
    pub id: i64,
    pub file_path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub area: String,
    pub symbol: Option<String>,
    pub content: String,
    pub score: f32,
}

#[derive(Debug, Clone)]
pub struct GrepHit {
    pub file_path: String,
    pub line_number: usize,
    pub line_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProposalKind {
    Issue,
    DraftPr,
}

impl ProposalKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            ProposalKind::Issue => "issue",
            ProposalKind::DraftPr => "draft_pr",
        }
    }

    pub fn from_str_lossy(s: &str) -> Self {
        if s.eq_ignore_ascii_case("draft_pr") || s.eq_ignore_ascii_case("pr") {
            ProposalKind::DraftPr
        } else {
            ProposalKind::Issue
        }
    }
}

#[derive(Debug, Clone)]
pub struct PendingProposal {
    pub id: String,
    pub kind: ProposalKind,
    pub requester_id: String,
    pub channel_id: String,
    pub title: String,
    pub summary: String,
    pub body: String,
    pub labels: Vec<String>,
    pub file_path: Option<String>,
    pub file_content: Option<String>,
    pub viability_reason: String,
    pub created_at: String,
}

#[derive(Debug, Clone)]
pub struct RagStats {
    pub files_count: usize,
    pub chunks_count: usize,
    pub embedded_chunks_count: usize,
}

#[derive(Debug, Clone)]
pub struct UnembeddedChunk {
    pub id: i64,
    pub file_path: String,
    pub area: String,
    pub symbol: Option<String>,
    pub content: String,
}

pub struct RagStore {
    conn: Mutex<Connection>,
    sync_lock: AsyncMutex<()>,
}

fn proposal_from_row(row: &Row<'_>) -> rusqlite::Result<PendingProposal> {
    let kind_str: String = row.get(1)?;
    let labels_json: String = row.get(7)?;
    let labels: Vec<String> = serde_json::from_str(&labels_json).unwrap_or_default();
    Ok(PendingProposal {
        id: row.get(0)?,
        kind: ProposalKind::from_str_lossy(&kind_str),
        requester_id: row.get(2)?,
        channel_id: row.get(3)?,
        title: row.get(4)?,
        summary: row.get(5)?,
        body: row.get(6)?,
        labels,
        file_path: row.get(8)?,
        file_content: row.get(9)?,
        viability_reason: row.get(10)?,
        created_at: row.get(11)?,
    })
}

impl RagStore {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).with_context(|| {
                    format!("failed creating RAG directory {}", parent.display())
                })?;
            }
        }
        let conn = Connection::open(path)
            .with_context(|| format!("failed opening SQLite RAG database {}", path.display()))?;
        Self::from_connection(conn)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        Self::from_connection(conn)
    }

    fn from_connection(conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;

            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS pending_proposals (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                requester_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                title TEXT NOT NULL,
                summary TEXT NOT NULL,
                body TEXT NOT NULL,
                labels_json TEXT NOT NULL,
                file_path TEXT,
                file_content TEXT,
                viability_reason TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS bot_threads (
                thread_id TEXT PRIMARY KEY,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS announced_releases (
                tag_name TEXT PRIMARY KEY,
                release_id INTEGER,
                channel_id TEXT NOT NULL,
                message_id TEXT,
                announced_at TEXT NOT NULL
            );
            ",
        )
        .context("failed initializing SQLite RAG base tables")?;

        let current_version: Option<String> = conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'schema_version'",
                [],
                |row| row.get(0),
            )
            .optional()?;

        if current_version.as_deref() != Some(SCHEMA_VERSION) {
            conn.execute_batch(
                "
                DROP TRIGGER IF EXISTS chunks_ai;
                DROP TRIGGER IF EXISTS chunks_ad;
                DROP TRIGGER IF EXISTS chunks_au;
                DROP TABLE IF EXISTS chunks_fts;
                DROP TABLE IF EXISTS chunks;
                DROP TABLE IF EXISTS files;
                ",
            )
            .context("failed migrating old RAG index tables to v2")?;
        }

        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS files (
                path TEXT PRIMARY KEY,
                sha256 TEXT NOT NULL,
                indexed_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS chunks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                file_path TEXT NOT NULL,
                start_line INTEGER NOT NULL,
                end_line INTEGER NOT NULL,
                area TEXT NOT NULL,
                symbol TEXT,
                search_tokens TEXT NOT NULL DEFAULT '',
                content TEXT NOT NULL,
                embedding BLOB
            );

            CREATE INDEX IF NOT EXISTS idx_chunks_file_path ON chunks(file_path);

            CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
                file_path,
                symbol,
                search_tokens,
                content,
                content='chunks',
                content_rowid='id'
            );

            CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
                INSERT INTO chunks_fts(rowid, file_path, symbol, search_tokens, content)
                VALUES (new.id, new.file_path, coalesce(new.symbol, ''), new.search_tokens, new.content);
            END;

            CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
                INSERT INTO chunks_fts(chunks_fts, rowid, file_path, symbol, search_tokens, content)
                VALUES ('delete', old.id, old.file_path, coalesce(old.symbol, ''), old.search_tokens, old.content);
            END;

            CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
                INSERT INTO chunks_fts(chunks_fts, rowid, file_path, symbol, search_tokens, content)
                VALUES ('delete', old.id, old.file_path, coalesce(old.symbol, ''), old.search_tokens, old.content);
                INSERT INTO chunks_fts(rowid, file_path, symbol, search_tokens, content)
                VALUES (new.id, new.file_path, coalesce(new.symbol, ''), new.search_tokens, new.content);
            END;
            ",
        )
        .context("failed initializing SQLite RAG schema v2")?;

        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('schema_version', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![SCHEMA_VERSION],
        )?;

        Ok(Self {
            conn: Mutex::new(conn),
            sync_lock: AsyncMutex::new(()),
        })
    }

    pub(crate) fn try_lock_sync(&self) -> Option<MutexGuard<'_, ()>> {
        self.sync_lock.try_lock().ok()
    }

    pub(crate) async fn run_blocking<T, F>(self: &Arc<Self>, f: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&RagStore) -> Result<T> + Send + 'static,
    {
        let store = Arc::clone(self);
        tokio::task::spawn_blocking(move || f(&store))
            .await
            .context("RAG blocking task failed")?
    }

    pub fn get_file_hash(&self, file_path: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let hash = conn
            .query_row(
                "SELECT sha256 FROM files WHERE path = ?1",
                params![file_path],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        Ok(hash)
    }

    pub fn is_indexed_file(&self, file_path: &str) -> Result<bool> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let found: Option<String> = conn
            .query_row(
                "SELECT path FROM files WHERE path = ?1",
                params![file_path],
                |row| row.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    pub fn list_indexed_files(&self) -> Result<HashSet<String>> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let mut stmt = conn.prepare("SELECT path FROM files")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut out = HashSet::new();
        for r in rows {
            out.insert(r?);
        }
        Ok(out)
    }

    pub fn list_files_matching(
        &self,
        path_prefix: Option<&str>,
        name_contains: Option<&str>,
        limit: usize,
    ) -> Result<Vec<String>> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let cap = limit.clamp(1, 60);
        let prefix_norm = path_prefix
            .map(|p| p.replace('\\', "/").trim_start_matches("./").to_ascii_lowercase())
            .filter(|p| !p.is_empty());
        let name_norm = name_contains
            .map(|n| n.trim().to_ascii_lowercase())
            .filter(|n| !n.is_empty());

        let mut stmt = conn.prepare("SELECT path FROM files ORDER BY path ASC")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;

        let mut matches = Vec::new();
        for row in rows {
            let path = row?;
            let lower = path.to_ascii_lowercase();
            if let Some(ref pref) = prefix_norm {
                if !lower.starts_with(pref) {
                    continue;
                }
            }
            if let Some(ref needle) = name_norm {
                if !lower.contains(needle) {
                    continue;
                }
            }
            matches.push(path);
            if matches.len() >= cap {
                break;
            }
        }
        Ok(matches)
    }

    pub fn grep_indexed_chunks(
        &self,
        pattern: &str,
        path_prefix: Option<&str>,
        max_results: usize,
    ) -> Result<Vec<GrepHit>> {
        let needle = pattern.trim().to_ascii_lowercase();
        if needle.is_empty() {
            return Ok(Vec::new());
        }

        let prefix_norm = path_prefix
            .map(|p| p.replace('\\', "/").trim_start_matches("./").to_ascii_lowercase())
            .filter(|p| !p.is_empty());

        let cap = max_results.clamp(1, 30);
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT file_path, start_line, content FROM chunks ORDER BY file_path ASC, start_line ASC",
        )?;
        let mut rows = stmt.query([])?;

        let mut hits = Vec::new();
        let mut seen: HashSet<(String, usize)> = HashSet::new();

        while let Some(row) = rows.next()? {
            let file_path: String = row.get(0)?;
            if let Some(ref pref) = prefix_norm {
                if !file_path.to_ascii_lowercase().starts_with(pref) {
                    continue;
                }
            }
            let start_line: usize = row.get::<_, i64>(1)? as usize;
            let content: String = row.get(2)?;

            for (offset, line) in content.lines().enumerate() {
                if line.to_ascii_lowercase().contains(&needle) {
                    let line_number = start_line + offset;
                    if seen.insert((file_path.clone(), line_number)) {
                        let trimmed: String = line.trim().chars().take(200).collect();
                        hits.push(GrepHit {
                            file_path: file_path.clone(),
                            line_number,
                            line_text: trimmed,
                        });
                        if hits.len() >= cap {
                            return Ok(hits);
                        }
                    }
                }
            }
        }

        Ok(hits)
    }

    pub fn get_file_lines_from_chunks(
        &self,
        rel_path: &str,
        start_line: usize,
        end_line: usize,
    ) -> Result<Option<String>> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT start_line, content FROM chunks WHERE file_path = ?1 ORDER BY start_line ASC",
        )?;
        let rows = stmt.query_map(params![rel_path], |row| {
            Ok((row.get::<_, i64>(0)? as usize, row.get::<_, String>(1)?))
        })?;

        let mut lines_by_num: HashMap<usize, String> = HashMap::new();
        for row in rows {
            let (chunk_start, content) = row?;
            for (idx, line) in content.lines().enumerate() {
                let ln = chunk_start + idx;
                if ln >= start_line && ln <= end_line {
                    lines_by_num.entry(ln).or_insert_with(|| line.to_string());
                }
            }
        }

        if lines_by_num.is_empty() {
            return Ok(None);
        }

        let mut sorted: Vec<(usize, String)> = lines_by_num.into_iter().collect();
        sorted.sort_by_key(|(ln, _)| *ln);
        let formatted = sorted
            .into_iter()
            .map(|(ln, text)| format!("L{ln}: {text}"))
            .collect::<Vec<_>>()
            .join("\n");
        Ok(Some(formatted))
    }

    pub fn delete_file(&self, file_path: &str) -> Result<()> {
        let mut conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM chunks WHERE file_path = ?1",
            params![file_path],
        )?;
        tx.execute("DELETE FROM files WHERE path = ?1", params![file_path])?;
        tx.commit()?;
        Ok(())
    }

    pub fn upsert_file_chunks(
        &self,
        file_path: &str,
        sha256: &str,
        chunks: &[CodeChunk],
        embeddings: &[Option<Vec<f32>>],
    ) -> Result<()> {
        let mut conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let tx = conn.transaction()?;
        let now = chrono::Utc::now().to_rfc3339();

        tx.execute(
            "INSERT INTO files (path, sha256, indexed_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(path) DO UPDATE SET sha256 = excluded.sha256, indexed_at = excluded.indexed_at",
            params![file_path, sha256, now],
        )?;
        tx.execute(
            "DELETE FROM chunks WHERE file_path = ?1",
            params![file_path],
        )?;

        {
            let mut stmt = tx.prepare(
                "INSERT INTO chunks (file_path, start_line, end_line, area, symbol, search_tokens, content, embedding)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?;

            for (idx, chunk) in chunks.iter().enumerate() {
                let emb_blob = embeddings
                    .get(idx)
                    .and_then(|opt| opt.as_ref())
                    .map(|vec| encode_embedding(vec));
                let token_src = format!(
                    "{} {} {}",
                    chunk.file_path,
                    chunk.symbol.as_deref().unwrap_or(""),
                    chunk.content
                );
                let search_tokens = split_identifier_tokens(&token_src);
                stmt.execute(params![
                    chunk.file_path,
                    chunk.start_line as i64,
                    chunk.end_line as i64,
                    chunk.area,
                    chunk.symbol,
                    search_tokens,
                    chunk.content,
                    emb_blob,
                ])?;
            }
        }

        tx.commit()?;
        Ok(())
    }

    pub fn stats(&self) -> Result<RagStats> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let files_count: i64 = conn.query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))?;
        let chunks_count: i64 = conn.query_row("SELECT COUNT(*) FROM chunks", [], |r| r.get(0))?;
        let embedded_chunks_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM chunks WHERE embedding IS NOT NULL",
            [],
            |r| r.get(0),
        )?;
        Ok(RagStats {
            files_count: files_count as usize,
            chunks_count: chunks_count as usize,
            embedded_chunks_count: embedded_chunks_count as usize,
        })
    }

    pub fn get_meta(&self, key: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        conn.query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| {
            r.get::<_, String>(0)
        })
        .optional()
        .map_err(Into::into)
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn clear_all_embeddings(&self) -> Result<()> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        conn.execute("UPDATE chunks SET embedding = NULL WHERE embedding IS NOT NULL", [])?;
        Ok(())
    }

    pub fn list_chunks_missing_embeddings(&self, limit: usize) -> Result<Vec<UnembeddedChunk>> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT id, file_path, area, symbol, content
             FROM chunks
             WHERE embedding IS NULL
             ORDER BY id ASC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit.max(1) as i64], |row| {
            Ok(UnembeddedChunk {
                id: row.get::<_, i64>(0)?,
                file_path: row.get::<_, String>(1)?,
                area: row.get::<_, String>(2)?,
                symbol: row.get::<_, Option<String>>(3)?,
                content: row.get::<_, String>(4)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn update_chunk_embedding(&self, chunk_id: i64, embedding: &[f32]) -> Result<()> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let blob = encode_embedding(embedding);
        conn.execute(
            "UPDATE chunks SET embedding = ?1 WHERE id = ?2",
            params![blob, chunk_id],
        )?;
        Ok(())
    }

    pub fn hybrid_search(
        &self,
        query: &str,
        query_embedding: Option<&[f32]>,
        top_k: usize,
    ) -> Result<Vec<RetrievedChunk>> {
        self.hybrid_search_filtered(query, query_embedding, top_k, None, None)
    }

    pub fn hybrid_search_filtered(
        &self,
        query: &str,
        query_embedding: Option<&[f32]>,
        top_k: usize,
        area_filter: Option<&str>,
        path_prefix: Option<&str>,
    ) -> Result<Vec<RetrievedChunk>> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let limit = top_k.max(1);
        let candidate_limit = (limit * 6).max(32);

        let mut chunks_by_id: HashMap<i64, RetrievedChunk> = HashMap::new();
        let mut rrf_scores: HashMap<i64, f32> = HashMap::new();

        let keywords = extract_keywords(query);

        if let Some(strict_q) = build_strict_fts_query(&keywords) {
            Self::run_fts_pass(
                &conn,
                &strict_q,
                candidate_limit,
                1.4,
                &mut chunks_by_id,
                &mut rrf_scores,
            )?;
        }

        if let Some(expanded_q) = build_expanded_fts_query(&keywords) {
            Self::run_fts_pass(
                &conn,
                &expanded_q,
                candidate_limit,
                1.0,
                &mut chunks_by_id,
                &mut rrf_scores,
            )?;
        }

        if let Some(q_vec) = query_embedding {
            if !q_vec.is_empty() {
                let mut stmt =
                    conn.prepare("SELECT id, embedding FROM chunks WHERE embedding IS NOT NULL")?;
                let mut scored: Vec<(i64, f32)> = Vec::new();
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    let id: i64 = row.get(0)?;
                    let blob: Vec<u8> = row.get(1)?;
                    let emb = decode_embedding(&blob);
                    let sim = cosine_similarity(q_vec, &emb);
                    if sim > 0.15 {
                        scored.push((id, sim));
                    }
                }
                scored.sort_by(|a, b| b.1.total_cmp(&a.1));
                scored.truncate(candidate_limit);

                for (rank, (id, _sim)) in scored.into_iter().enumerate() {
                    let score = 1.2 / (60.0 + (rank as f32) + 1.0);
                    *rrf_scores.entry(id).or_insert(0.0) += score;

                    if let std::collections::hash_map::Entry::Vacant(entry) = chunks_by_id.entry(id)
                    {
                        if let Some(chunk) = conn
                            .query_row(
                                "SELECT id, file_path, start_line, end_line, area, symbol, content
                                 FROM chunks WHERE id = ?1",
                                params![id],
                                |row| {
                                    Ok(RetrievedChunk {
                                        id: row.get(0)?,
                                        file_path: row.get(1)?,
                                        start_line: row.get::<_, i64>(2)? as usize,
                                        end_line: row.get::<_, i64>(3)? as usize,
                                        area: row.get(4)?,
                                        symbol: row.get(5)?,
                                        content: row.get(6)?,
                                        score: 0.0,
                                    })
                                },
                            )
                            .optional()?
                        {
                            entry.insert(chunk);
                        }
                    }
                }
            }
        }

        let query_lower = query.to_ascii_lowercase();
        let mentions_electron = query_lower.contains("electron");
        let mentions_bot = query_lower.contains("discord") && query_lower.contains("bot");
        let mentions_test = query_lower.contains("test");
        let mentions_version = query_lower.contains("changelog")
            || query_lower.contains("release")
            || query_lower.contains("version")
            || query_lower.contains("versao")
            || query_lower.contains("versão")
            || query_lower.contains("v1.")
            || query_lower.contains("1.4.");

        let area_norm = area_filter
            .map(|a| a.trim().to_ascii_lowercase())
            .filter(|a| !a.is_empty());
        let prefix_norm = path_prefix
            .map(|p| p.replace('\\', "/").trim_start_matches("./").to_ascii_lowercase())
            .filter(|p| !p.is_empty());

        let mut merged: Vec<RetrievedChunk> = chunks_by_id
            .into_values()
            .filter(|chunk| {
                if let Some(ref area) = area_norm {
                    if chunk.area.to_ascii_lowercase() != *area {
                        return false;
                    }
                }
                if let Some(ref pref) = prefix_norm {
                    if !chunk.file_path.to_ascii_lowercase().starts_with(pref) {
                        return false;
                    }
                }
                true
            })
            .map(|mut chunk| {
                let mut score = rrf_scores.get(&chunk.id).copied().unwrap_or(0.0);
                let path_lower = chunk.file_path.to_ascii_lowercase();

                if path_lower.starts_with("apps/electron/") && !mentions_electron {
                    score *= 0.45;
                }
                if path_lower.starts_with("apps/discord-support-bot/") && !mentions_bot {
                    score *= 0.35;
                }
                if is_test_or_noise_path(&chunk.file_path) && !mentions_test {
                    score *= 0.55;
                }
                if path_lower == "changelog.md" {
                    score *= if mentions_version { 1.25 } else { 0.85 };
                }

                chunk.score = score;
                chunk
            })
            .collect();

        merged.sort_by(|a, b| b.score.total_cmp(&a.score));

        let enforce_diversity = prefix_norm.is_none();
        if enforce_diversity {
            let mut per_file_counts: HashMap<String, usize> = HashMap::new();
            let mut diverse = Vec::with_capacity(limit);
            for chunk in merged {
                let count = per_file_counts.entry(chunk.file_path.clone()).or_insert(0);
                if *count < 2 {
                    *count += 1;
                    diverse.push(chunk);
                    if diverse.len() >= limit {
                        break;
                    }
                }
            }
            Ok(diverse)
        } else {
            merged.truncate(limit);
            Ok(merged)
        }
    }

    fn run_fts_pass(
        conn: &Connection,
        fts_query: &str,
        candidate_limit: usize,
        weight: f32,
        chunks_by_id: &mut HashMap<i64, RetrievedChunk>,
        rrf_scores: &mut HashMap<i64, f32>,
    ) -> Result<()> {
        let mut stmt = conn.prepare(
            "SELECT c.id, c.file_path, c.start_line, c.end_line, c.area, c.symbol, c.content
             FROM chunks_fts f
             JOIN chunks c ON c.id = f.rowid
             WHERE chunks_fts MATCH ?1
             ORDER BY bm25(chunks_fts, 4.5, 3.5, 2.5, 1.0)
             LIMIT ?2",
        )?;

        let rows = stmt.query_map(params![fts_query, candidate_limit as i64], |row| {
            Ok(RetrievedChunk {
                id: row.get(0)?,
                file_path: row.get(1)?,
                start_line: row.get::<_, i64>(2)? as usize,
                end_line: row.get::<_, i64>(3)? as usize,
                area: row.get(4)?,
                symbol: row.get(5)?,
                content: row.get(6)?,
                score: 0.0,
            })
        })?;

        for (rank, row) in rows.enumerate() {
            if let Ok(chunk) = row {
                let score = weight / (60.0 + (rank as f32) + 1.0);
                *rrf_scores.entry(chunk.id).or_insert(0.0) += score;
                chunks_by_id.insert(chunk.id, chunk);
            }
        }
        Ok(())
    }

    pub fn save_proposal(&self, proposal: &PendingProposal) -> Result<()> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let labels_json = serde_json::to_string(&proposal.labels)?;
        conn.execute(
            "INSERT INTO pending_proposals
             (id, kind, requester_id, channel_id, title, summary, body, labels_json, file_path, file_content, viability_reason, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(id) DO UPDATE SET
               kind = excluded.kind,
               title = excluded.title,
               summary = excluded.summary,
               body = excluded.body,
               labels_json = excluded.labels_json,
               file_path = excluded.file_path,
               file_content = excluded.file_content,
               viability_reason = excluded.viability_reason",
            params![
                proposal.id,
                proposal.kind.as_str(),
                proposal.requester_id,
                proposal.channel_id,
                proposal.title,
                proposal.summary,
                proposal.body,
                labels_json,
                proposal.file_path,
                proposal.file_content,
                proposal.viability_reason,
                proposal.created_at,
            ],
        )?;
        Ok(())
    }

    pub fn get_proposal(&self, id: &str) -> Result<Option<PendingProposal>> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        conn.query_row(
            "SELECT id, kind, requester_id, channel_id, title, summary, body, labels_json, file_path, file_content, viability_reason, created_at
             FROM pending_proposals WHERE id = ?1",
            params![id],
            proposal_from_row,
        )
        .optional()
        .map_err(Into::into)
    }

    /// Updates an existing pending proposal in place. Returns `false` if it was already claimed or removed.
    pub fn update_proposal(&self, proposal: &PendingProposal) -> Result<bool> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let labels_json = serde_json::to_string(&proposal.labels)?;
        let updated = conn.execute(
            "UPDATE pending_proposals
             SET kind = ?2,
                 title = ?3,
                 summary = ?4,
                 body = ?5,
                 labels_json = ?6,
                 file_path = ?7,
                 file_content = ?8,
                 viability_reason = ?9
             WHERE id = ?1",
            params![
                proposal.id,
                proposal.kind.as_str(),
                proposal.title,
                proposal.summary,
                proposal.body,
                labels_json,
                proposal.file_path,
                proposal.file_content,
                proposal.viability_reason,
            ],
        )?;
        Ok(updated > 0)
    }

    /// Deletes the proposal row and returns it. A second claim returns `None`.
    pub fn claim_proposal(&self, id: &str) -> Result<Option<PendingProposal>> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        conn.query_row(
            "DELETE FROM pending_proposals WHERE id = ?1
             RETURNING id, kind, requester_id, channel_id, title, summary, body, labels_json, file_path, file_content, viability_reason, created_at",
            params![id],
            proposal_from_row,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn cleanup_expired_proposals(&self, max_age_hours: i64) -> Result<usize> {
        let cutoff = (chrono::Utc::now() - chrono::Duration::hours(max_age_hours)).to_rfc3339();
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let deleted = conn.execute(
            "DELETE FROM pending_proposals WHERE created_at < ?1",
            params![cutoff],
        )?;
        Ok(deleted)
    }

    pub fn register_thread(&self, thread_id: u64) -> Result<()> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let now = chrono::Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO bot_threads (thread_id, created_at)
             VALUES (?1, ?2)
             ON CONFLICT(thread_id) DO NOTHING",
            params![thread_id.to_string(), now],
        )?;
        Ok(())
    }

    pub fn is_bot_thread(&self, thread_id: u64) -> Result<bool> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let found: Option<String> = conn
            .query_row(
                "SELECT thread_id FROM bot_threads WHERE thread_id = ?1",
                params![thread_id.to_string()],
                |row| row.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    pub fn is_release_announced(&self, tag_name: &str) -> Result<bool> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let found: Option<String> = conn
            .query_row(
                "SELECT tag_name FROM announced_releases WHERE tag_name = ?1",
                params![tag_name],
                |row| row.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    pub fn record_announced_release(
        &self,
        tag_name: &str,
        release_id: Option<u64>,
        channel_id: u64,
        message_id: Option<u64>,
    ) -> Result<()> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        let now = chrono::Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO announced_releases (tag_name, release_id, channel_id, message_id, announced_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(tag_name) DO UPDATE SET
               release_id = COALESCE(excluded.release_id, announced_releases.release_id),
               channel_id = excluded.channel_id,
               message_id = COALESCE(excluded.message_id, announced_releases.message_id),
               announced_at = excluded.announced_at",
            params![
                tag_name,
                release_id.map(|id| id as i64),
                channel_id.to_string(),
                message_id.map(|id| id.to_string()),
                now,
            ],
        )?;
        Ok(())
    }

    pub fn latest_announced_release(&self) -> Result<Option<(String, String)>> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        conn.query_row(
            "SELECT tag_name, announced_at FROM announced_releases ORDER BY announced_at DESC LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(Into::into)
    }
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;
