use super::*;

#[test]
fn hybrid_search_combines_fts_and_vectors_safely() {
    let store = RagStore::open_in_memory().unwrap();
    let chunks = vec![
        CodeChunk {
            file_path: "packages/interface/src/themes/noir/noir.css".into(),
            start_line: 1,
            end_line: 20,
            area: "studio-react-interface".into(),
            symbol: Some("noir-crimson".into()),
            content: "--noir-crimson controls the primary Noir accent color tint".into(),
        },
        CodeChunk {
            file_path: "apps/tauri/src-tauri/src/commands/discord.rs".into(),
            start_line: 10,
            end_line: 40,
            area: "tauri-rust-desktop".into(),
            symbol: Some("resolve_client_id".into()),
            content: "Discord Rich Presence client ID and preset activity status".into(),
        },
    ];
    let embs = vec![Some(vec![1.0, 0.0, 0.0]), Some(vec![0.0, 1.0, 0.0])];
    store
        .upsert_file_chunks("doc1", "hash1", &chunks, &embs)
        .unwrap();

    let stats = store.stats().unwrap();
    assert_eq!(stats.chunks_count, 2);
    assert_eq!(stats.embedded_chunks_count, 2);

    let results = store
        .hybrid_search(
            "How does --noir-crimson custom \"color\" work?",
            Some(&[0.98, 0.02, 0.0]),
            5,
        )
        .unwrap();
    assert!(!results.is_empty());
    assert_eq!(
        results[0].file_path,
        "packages/interface/src/themes/noir/noir.css"
    );
}

#[test]
fn finds_camel_case_identifiers_via_search_tokens_and_caps_per_file() {
    let store = RagStore::open_in_memory().unwrap();

    let changelog_chunks = (0..3)
        .map(|i| CodeChunk {
            file_path: "CHANGELOG.md".into(),
            start_line: i * 50 + 1,
            end_line: i * 50 + 40,
            area: "repository-docs".into(),
            symbol: Some(format!("Release {i}")),
            content: format!("Added model download storage option in release {i}"),
        })
        .collect::<Vec<_>>();
    store
        .upsert_file_chunks("CHANGELOG.md", "h1", &changelog_chunks, &[None, None, None])
        .unwrap();

    let ui_chunk = vec![CodeChunk {
        file_path: "packages/interface/src/components/models/DiskSpaceIndicatorNoir.tsx".into(),
        start_line: 1,
        end_line: 60,
        area: "studio-react-interface".into(),
        symbol: Some("DiskSpaceIndicatorNoir".into()),
        content: "export function DiskSpaceIndicatorNoir() { const chooseStorageDir = () => invoke('desktop-models:choose-storage-dir'); }"
            .into(),
    }];
    store
        .upsert_file_chunks(
            "packages/interface/src/components/models/DiskSpaceIndicatorNoir.tsx",
            "h2",
            &ui_chunk,
            &[None],
        )
        .unwrap();

    let results = store
        .hybrid_search("Can I change the model storage directory?", None, 5)
        .unwrap();
    assert!(results.iter().any(|r| r.file_path.contains("DiskSpaceIndicatorNoir")));
    let changelog_count = results
        .iter()
        .filter(|r| r.file_path == "CHANGELOG.md")
        .count();
    assert!(changelog_count <= 2, "expected max 2 chunks from CHANGELOG.md, got {changelog_count}");
}

#[test]
fn grep_and_list_files_work_on_indexed_chunks() {
    let store = RagStore::open_in_memory().unwrap();
    let chunks = vec![CodeChunk {
        file_path: "packages/mini-backend/core/models_store.py".into(),
        start_line: 1,
        end_line: 15,
        area: "ai-python-sidecar".into(),
        symbol: Some("resolve_models_root".into()),
        content: "MODEL_ROOT_ENV = \"KOMA_MODELS_ROOT\"\ndef resolve_models_root():\n    pass"
            .into(),
    }];
    store
        .upsert_file_chunks("packages/mini-backend/core/models_store.py", "h3", &chunks, &[None])
        .unwrap();

    assert!(store
        .is_indexed_file("packages/mini-backend/core/models_store.py")
        .unwrap());
    assert!(!store.is_indexed_file(".env").unwrap());

    let files = store
        .list_files_matching(Some("packages/mini-backend"), Some("models_store"), 10)
        .unwrap();
    assert_eq!(files, vec!["packages/mini-backend/core/models_store.py"]);

    let hits = store
        .grep_indexed_chunks("KOMA_MODELS_ROOT", Some("packages/mini-backend"), 5)
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].line_number, 1);
}

#[test]
fn migrates_v1_schema_while_preserving_proposals_and_threads() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "
        CREATE TABLE files (path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, indexed_at TEXT NOT NULL);
        CREATE TABLE chunks (id INTEGER PRIMARY KEY AUTOINCREMENT, file_path TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, area TEXT NOT NULL, symbol TEXT, content TEXT NOT NULL, embedding BLOB);
        CREATE VIRTUAL TABLE chunks_fts USING fts5(file_path, symbol, content, content='chunks', content_rowid='id');
        CREATE TABLE pending_proposals (id TEXT PRIMARY KEY, kind TEXT NOT NULL, requester_id TEXT NOT NULL, channel_id TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, body TEXT NOT NULL, labels_json TEXT NOT NULL, file_path TEXT, file_content TEXT, viability_reason TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE bot_threads (thread_id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
        INSERT INTO bot_threads VALUES ('123456', '2026-11-01T00:00:00Z');
        ",
    )
    .unwrap();

    let store = RagStore::from_connection(conn).unwrap();
    assert!(store.is_bot_thread(123456).unwrap());
    assert_eq!(store.stats().unwrap().files_count, 0);
}

#[test]
fn persists_pending_proposals_for_confirmation() {
    let store = RagStore::open_in_memory().unwrap();
    let proposal = PendingProposal {
        id: "prop-1".into(),
        kind: ProposalKind::DraftPr,
        requester_id: "123".into(),
        channel_id: "456".into(),
        title: "Fix export dropdown scrollbar in Noir theme".into(),
        summary: "Applies custom scrollbar styling".into(),
        body: "Detailed body".into(),
        labels: vec!["ui".into(), "noir".into()],
        file_path: None,
        file_content: None,
        viability_reason: "Reproducible UI regression".into(),
        created_at: "2026-11-27T00:00:00Z".into(),
    };
    store.save_proposal(&proposal).unwrap();
    let fetched = store.get_proposal("prop-1").unwrap().unwrap();
    assert_eq!(fetched.kind, ProposalKind::DraftPr);
    assert_eq!(fetched.labels, vec!["ui", "noir"]);
    assert!(store.claim_proposal("prop-1").unwrap().is_some());
    assert!(store.get_proposal("prop-1").unwrap().is_none());
}

fn sample_proposal(id: &str) -> PendingProposal {
    PendingProposal {
        id: id.into(),
        kind: ProposalKind::DraftPr,
        requester_id: "123".into(),
        channel_id: "456".into(),
        title: "Fix export dropdown scrollbar in Noir theme".into(),
        summary: "Applies custom scrollbar styling".into(),
        body: "Detailed body".into(),
        labels: vec!["ui".into(), "noir".into()],
        file_path: Some("docs/proposals/scrollbar.md".into()),
        file_content: Some("# Scrollbar\n".into()),
        viability_reason: "Reproducible UI regression".into(),
        created_at: "2026-11-27T00:00:00Z".into(),
    }
}

#[test]
fn claim_proposal_is_single_use_and_can_be_restored() {
    let store = RagStore::open_in_memory().unwrap();
    let proposal = sample_proposal("prop-claim");
    store.save_proposal(&proposal).unwrap();

    let first = store
        .claim_proposal("prop-claim")
        .unwrap()
        .expect("first claim");
    assert_eq!(first.kind, ProposalKind::DraftPr);
    assert_eq!(first.labels, vec!["ui", "noir"]);
    assert_eq!(
        first.file_path.as_deref(),
        Some("docs/proposals/scrollbar.md")
    );
    assert!(store.claim_proposal("prop-claim").unwrap().is_none());
    assert!(store.get_proposal("prop-claim").unwrap().is_none());
    assert!(store.claim_proposal("missing").unwrap().is_none());

    store.save_proposal(&first).unwrap();
    let restored = store.get_proposal("prop-claim").unwrap().expect("restored");
    assert_eq!(restored.body, first.body);
    assert!(store.claim_proposal("prop-claim").unwrap().is_some());
    assert!(store.claim_proposal("prop-claim").unwrap().is_none());
}

#[test]
fn concurrent_claims_let_only_one_caller_win() {
    use std::sync::Arc;
    use std::thread;

    let store = Arc::new(RagStore::open_in_memory().unwrap());
    store.save_proposal(&sample_proposal("prop-race")).unwrap();

    let mut handles = Vec::new();
    for _ in 0..8 {
        let store = Arc::clone(&store);
        handles.push(thread::spawn(move || {
            store
                .claim_proposal("prop-race")
                .expect("claim")
                .is_some()
        }));
    }

    let wins = handles
        .into_iter()
        .map(|handle| handle.join().expect("claim thread"))
        .filter(|won| *won)
        .count();
    assert_eq!(wins, 1);
    assert!(store.get_proposal("prop-race").unwrap().is_none());
}

#[test]
fn update_proposal_does_not_resurrect_claimed_row() {
    let store = RagStore::open_in_memory().unwrap();
    let mut proposal = sample_proposal("prop-edit-race");
    store.save_proposal(&proposal).unwrap();

    proposal.title = "Updated title".into();
    assert!(store.update_proposal(&proposal).unwrap());
    assert_eq!(
        store.get_proposal("prop-edit-race").unwrap().unwrap().title,
        "Updated title"
    );

    assert!(store.claim_proposal("prop-edit-race").unwrap().is_some());
    proposal.title = "Stale edit after claim".into();
    assert!(!store.update_proposal(&proposal).unwrap());
    assert!(store.get_proposal("prop-edit-race").unwrap().is_none());
}

#[test]
fn tracks_support_threads_across_queries() {
    let store = RagStore::open_in_memory().unwrap();
    assert!(!store.is_bot_thread(99887766).unwrap());
    store.register_thread(99887766).unwrap();
    assert!(store.is_bot_thread(99887766).unwrap());
}

#[tokio::test(flavor = "current_thread")]
async fn run_blocking_runs_off_the_tokio_worker_without_stalling_concurrent_tasks() {
    use std::sync::mpsc;

    let store = Arc::new(RagStore::open_in_memory().unwrap());
    let worker_thread = std::thread::current().id();
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = mpsc::channel();

    let blocking_task = {
        let store = Arc::clone(&store);
        tokio::spawn(async move {
            store
                .run_blocking(move |rag| {
                    let _ = started_tx.send(std::thread::current().id());
                    release_rx.recv().expect("release signal");
                    rag.stats()
                })
                .await
                .unwrap()
        })
    };

    let blocking_thread = started_rx.await.unwrap();
    assert_ne!(blocking_thread, worker_thread);

    let concurrent_progress = tokio::spawn(async { 42usize }).await.unwrap();
    assert_eq!(concurrent_progress, 42);
    assert!(!blocking_task.is_finished());

    release_tx.send(()).unwrap();
    let stats = blocking_task.await.unwrap();
    assert_eq!(stats.files_count, 0);
}
