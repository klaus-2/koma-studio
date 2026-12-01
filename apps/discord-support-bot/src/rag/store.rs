use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;

use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};

use super::chunker::{is_test_or_noise_path, split_identifier_tokens, CodeChunk};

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

pub struct RagStore {
    conn: Mutex<Connection>,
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
        })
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
            |row| {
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
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn delete_proposal(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().expect("RAG SQLite mutex poisoned");
        conn.execute("DELETE FROM pending_proposals WHERE id = ?1", params![id])?;
        Ok(())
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
}

pub fn encode_embedding(vec: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(vec.len() * 4);
    for &v in vec {
        bytes.extend_from_slice(&v.to_le_bytes());
    }
    bytes
}

pub fn decode_embedding(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let mut dot = 0.0_f32;
    let mut norm_a = 0.0_f32;
    let mut norm_b = 0.0_f32;
    for (&x, &y) in a.iter().zip(b.iter()) {
        dot += x * y;
        norm_a += x * x;
        norm_b += y * y;
    }
    let denom = norm_a.sqrt() * norm_b.sqrt();
    if denom <= 1e-12 {
        0.0
    } else {
        dot / denom
    }
}

const STOPWORDS: &[&str] = &[
    "the", "and", "for", "can", "you", "how", "what", "when", "where", "why", "who", "does",
    "did", "with", "this", "that", "from", "into", "have", "has", "had", "are", "was", "were",
    "will", "would", "could", "should", "there", "their", "about", "which", "your", "our", "its",
    "app", "koma", "studio", "kōma", "please", "help", "work", "working", "using", "use", "used",
    "como", "para", "com", "uma", "uns", "umas", "que", "posso", "fazer", "usar", "usando",
    "qual", "quais", "onde", "esta", "está", "estao", "estão", "isso", "isto", "aquilo", "nao",
    "não", "sim", "por", "porque", "sobre", "entre", "mais", "menos", "muito", "muita", "tenho",
    "tem", "aqui", "ali", "meu", "minha", "seu", "sua", "dos", "das", "nos", "nas", "pelo", "pela",
    "aplicativo", "programa", "consigo", "pode", "poderia", "queria", "quero", "saber",
];

pub fn extract_keywords(raw: &str) -> Vec<String> {
    let mut keywords = Vec::new();
    let mut seen = HashSet::new();

    let split_camel = split_identifier_tokens(raw);
    let combined = format!("{raw} {split_camel}");

    let mut current = String::new();
    for ch in combined.chars() {
        if ch.is_alphanumeric() || ch == '_' {
            current.push(ch);
        } else if !current.is_empty() {
            push_keyword(&current, &mut keywords, &mut seen);
            current.clear();
        }
    }
    if !current.is_empty() {
        push_keyword(&current, &mut keywords, &mut seen);
    }

    keywords.truncate(12);
    keywords
}

fn push_keyword(raw_tok: &str, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    let lower = raw_tok.to_ascii_lowercase();
    if lower.chars().count() < 2 {
        return;
    }
    if STOPWORDS.contains(&lower.as_str()) {
        return;
    }
    if seen.insert(lower.clone()) {
        out.push(lower);
    }
}

fn format_fts_term(tok: &str) -> String {
    let escaped = tok.replace('"', "");
    if escaped.chars().count() >= 4 {
        format!("\"{escaped}\"*")
    } else {
        format!("\"{escaped}\"")
    }
}

pub fn build_strict_fts_query(keywords: &[String]) -> Option<String> {
    if keywords.len() < 2 {
        return None;
    }
    let terms: Vec<String> = keywords.iter().take(4).map(|k| format_fts_term(k)).collect();
    Some(terms.join(" AND "))
}

pub fn build_expanded_fts_query(keywords: &[String]) -> Option<String> {
    if keywords.is_empty() {
        return None;
    }

    let mut expanded: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for kw in keywords {
        if seen.insert(kw.clone()) {
            expanded.push(kw.clone());
        }
        for syn in domain_synonyms(kw) {
            let s = (*syn).to_string();
            if seen.insert(s.clone()) {
                expanded.push(s);
            }
        }
    }

    expanded.truncate(18);
    let terms: Vec<String> = expanded.iter().map(|t| format_fts_term(t)).collect();
    Some(terms.join(" OR "))
}

fn domain_synonyms(kw: &str) -> &'static [&'static str] {
    match kw {
        "location" | "directory" | "folder" | "path" | "pasta" | "diretorio" | "diretório"
        | "local" | "localizacao" | "localização" | "caminho" | "armazenamento" => {
            &["storage", "dir", "folder", "path", "root", "vault"]
        }
        "download" | "downloads" | "baixar" | "instalar" | "install" => {
            &["download", "install", "models", "storage"]
        }
        "model" | "models" | "modelo" | "modelos" => &["models", "vault", "manifest"],
        "clean" | "cleaner" | "limpar" | "limpeza" | "inpaint" | "inpainting" => {
            &["clean", "inpaint", "lama", "cleaner"]
        }
        "translate" | "translation" | "traduzir" | "traducao" | "tradução" => {
            &["translate", "translator", "ocr"]
        }
        "font" | "fonts" | "fonte" | "fontes" => &["font", "typography", "typeset"],
        "theme" | "tema" | "cor" | "cores" | "color" => &["theme", "noir", "classic", "accent"],
        "gpu" | "vram" | "cuda" | "amd" | "placa" => {
            &["vram", "cuda", "directml", "device", "offload"]
        }
        "update" | "updater" | "atualizar" | "atualizacao" | "atualização" | "version"
        | "versao" | "versão" => &["updater", "hotswap", "ota", "release", "changelog"],
        "shortcut" | "shortcuts" | "atalho" | "atalhos" | "hotkey" => &["shortcut", "keybind"],
        "setting" | "settings" | "config" | "configuracao" | "configuração" | "preferencias" => {
            &["settings", "config", "preferences"]
        }
        _ => &[],
    }
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;
