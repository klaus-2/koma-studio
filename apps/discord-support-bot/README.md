# KŌMA Studio Discord Support Bot (Rust + Serenity)

AI-powered agentic technical support, identifier-aware repository RAG search, interactive GitHub Issue / Draft PR workflow, and community moderation bot for **KŌMA Studio** built in **Rust** (`serenity` 0.12).

## Capabilities

- **Agentic Tool-Calling & Full KŌMA Repository Knowledge (Hybrid RAG v2)**:
  - Incrementally indexes code and docs across `apps/tauri`, `apps/landing`, `apps/auth-server`, `packages/interface`, `packages/mini-backend`, `packages/ui`, `packages/auth`, `packages/types`, and root docs (including full `en.ts` / `ptBR.ts` i18n catalogs and `CHANGELOG.md`).
  - Stored in embedded SQLite (`rusqlite` bundled) combining **identifier-split FTS5 BM25** (`camelCase` / `snake_case` / `kebab-case` + bilingual PT-BR/EN domain synonyms) and **cosine vector similarity** merged via **Reciprocal Rank Fusion (RRF)** with per-file diversity caps.
  - Uses OpenAI-compatible tool-calling (`get_release_info`, `search_codebase`, `grep_repo`, `list_files`, `read_file_lines`, `search_github_issues`, `web_search`, `flag_github_opportunity`) with an inline `<tool_call>` XML/JSON rescue parser and zero-leak synthesis guard — and falls back cleanly if an endpoint doesn't support tool calls.
- **Specialized FreeLLMAPI `/v1` Endpoints**:
  - **Decisions (`/v1/decisions`)**: 3-gate decision pipeline for intent/complexity routing (`auto:fast` vs `auto:smart` + `X-FreeLLM-Task-Type`), context-sufficiency shortcutting, and calibrated post-answer GitHub triage.
  - **Web Search (`/v1/search`)**: Automatic web search for external driver/OS/HuggingFace questions plus a `web_search` agent tool.
  - **Text-to-Speech (`/v1/audio/speech`)**: `/speak` command, `/ask audio:true`, and automatic voice attachments when users ask for an audio reply.
  - **Embeddings (`/v1/embeddings`)**: Family-consistent vector indexing (`embed_family_sig` tracking) with automatic backfill when `/v1/embeddings` becomes available.
- **Smart Triggering & Bot-Thread Auto-Reply**:
  - Responds when `@mentioned`, in DMs, via `/ask`, or automatically inside threads opened by the bot without requiring `/ask` or `@mentions` (staying quiet when a thread message is explicitly directed at another human).
  - Reads replied-to message context and small attached `.log`/`.txt`/`.json`/`.md` files automatically.
- **Discord-Native Markdown & `-#` Subtext Sources**:
  - Normalizes output to Discord's Markdown subset (converts `####`+ to `###`, turns GFM tables into clean bullet lists, removes `---` rules, wraps links cleanly, preserves fenced code blocks across message splits) and appends `-# Sources: ...` using Discord's native small subtext.
- **GitHub Viability Triage & User-Confirmed Issue / Draft PR Creation**:
  - Proactively flags genuine bugs or feature ideas during support conversations or via `/suggest` and asks for user confirmation before publishing anything.
  - Falls back to a 1-click pre-filled **Open on GitHub** link button if `GITHUB_TOKEN` is unset.
- **Release Announcements & Hourly Auto-Watcher (`/release`)**:
  - Automatically checks GitHub every hour (`RELEASE_CHECK_INTERVAL_SECS=3600`) for newly published releases and posts a rich KŌMA-styled embed with platform download links, changelog formatting, interactive **All Files** / **How to Update** buttons, optional role pings, and automatic Announcement channel crossposting.
  - Staff can also use `/release post`, `/release create` (with optional GitHub Release creation or interactive multi-line modal), `/release check`, `/release config`, and `/release status`.
- **Community Moderation**:
  - Sliding-window flood/spam rate limiting, unauthorized Discord invite filtering, phishing/scam URL heuristics, mass-mention protection, and structured mod-log embeds.

## Setup

```powershell
cd apps/discord-support-bot
Copy-Item .env.example .env
# Edit .env with DISCORD_TOKEN, AI_API_BASE_URL/AI_CHAT_MODEL, and optional GITHUB_TOKEN
cargo run --release
```

## Verification

```powershell
cargo test --manifest-path apps/discord-support-bot/Cargo.toml
cargo clippy --manifest-path apps/discord-support-bot/Cargo.toml --all-targets -- -D warnings
cargo check --manifest-path apps/discord-support-bot/Cargo.toml --release
```
