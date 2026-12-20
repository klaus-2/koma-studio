use std::collections::HashSet;
use std::sync::Arc;

use serde::{Deserialize, Deserializer};
use tracing::{debug, warn};

use crate::ai::client::{
    is_tools_unsupported_error, strip_tool_call_tags, ChatMessage, ToolCall,
};
use crate::ai::decisions::{
    classify_support_turn, evaluate_answer_and_triage, evaluate_context_sufficiency,
};
use crate::discord::prompts::build_agent_system_prompt;
use crate::discord::BotState;
use crate::rag::repo_tools::{
    build_repo_snapshot, extract_version_mention, get_release_info, get_release_info_async,
    read_repo_file_lines_async, support_tool_definitions, RepoSnapshot,
};
use crate::rag::{ProposalKind, RetrievedChunk};
use crate::ui_atlas::{extract_ui_shots_marker, AttachedUiShot};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceCitation {
    pub file_path: String,
    pub start_line: usize,
    pub end_line: usize,
}

#[derive(Debug, Clone)]
pub struct GitHubOpportunity {
    pub kind: ProposalKind,
    pub reason: String,
    pub summary: String,
}

#[derive(Debug, Clone)]
pub struct SupportAnswer {
    pub answer: String,
    pub citations: Vec<SourceCitation>,
    pub web_sources: Vec<(String, String)>,
    pub github_opportunity: Option<GitHubOpportunity>,
    pub wants_audio: bool,
    pub ui_screenshots: Vec<AttachedUiShot>,
}

fn value_to_usize(v: &serde_json::Value) -> Option<usize> {
    match v {
        serde_json::Value::Number(n) => n
            .as_u64()
            .map(|u| u as usize)
            .or_else(|| n.as_f64().filter(|f| *f >= 0.0).map(|f| f.round() as usize)),
        serde_json::Value::String(s) => s
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|f| *f >= 0.0)
            .map(|f| f.round() as usize),
        _ => None,
    }
}

fn deserialize_usize_lenient<'de, D>(deserializer: D) -> Result<usize, D::Error>
where
    D: Deserializer<'de>,
{
    let val = serde_json::Value::deserialize(deserializer)?;
    value_to_usize(&val).ok_or_else(|| serde::de::Error::custom("expected positive integer"))
}

fn deserialize_opt_usize_lenient<'de, D>(deserializer: D) -> Result<Option<usize>, D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(opt.and_then(|v| value_to_usize(&v)))
}

#[derive(Deserialize)]
struct SearchArgs {
    query: String,
    #[serde(default)]
    area: Option<String>,
    #[serde(default)]
    path_prefix: Option<String>,
    #[serde(default, deserialize_with = "deserialize_opt_usize_lenient")]
    limit: Option<usize>,
}

#[derive(Deserialize)]
struct GrepArgs {
    pattern: String,
    #[serde(default)]
    path_prefix: Option<String>,
    #[serde(default, deserialize_with = "deserialize_opt_usize_lenient")]
    max_results: Option<usize>,
}

#[derive(Deserialize)]
struct ListFilesArgs {
    #[serde(default)]
    path_prefix: Option<String>,
    #[serde(default)]
    name_contains: Option<String>,
    #[serde(default, deserialize_with = "deserialize_opt_usize_lenient")]
    limit: Option<usize>,
}

#[derive(Deserialize)]
struct ReadFileArgs {
    file_path: String,
    #[serde(deserialize_with = "deserialize_usize_lenient")]
    start_line: usize,
    #[serde(deserialize_with = "deserialize_usize_lenient")]
    end_line: usize,
}

#[derive(Deserialize)]
struct ReleaseArgs {
    #[serde(default)]
    version: Option<String>,
}

#[derive(Deserialize)]
struct SearchIssuesArgs {
    query: String,
}

#[derive(Deserialize)]
struct WebSearchArgs {
    query: String,
    #[serde(default, deserialize_with = "deserialize_opt_usize_lenient")]
    max_results: Option<usize>,
    #[serde(default)]
    topic: Option<String>,
}

#[derive(Deserialize)]
struct FlagGithubArgs {
    kind: String,
    reason: String,
    summary: String,
}

#[derive(Deserialize)]
struct SearchUiScreenshotsArgs {
    query: String,
    #[serde(default)]
    category: Option<String>,
    #[serde(default, deserialize_with = "deserialize_opt_usize_lenient")]
    limit: Option<usize>,
}

#[derive(Deserialize)]
struct AttachUiScreenshotsArgs {
    #[serde(default)]
    shot_ids: Vec<String>,
    #[serde(default)]
    captions: Vec<String>,
}

pub async fn run_support_agent(
    state: &BotState,
    channel_id: u64,
    question: &str,
    extra_context: Option<&str>,
) -> SupportAnswer {
    // Phase 1: Decision Gate 1 — Intent, complexity, routing, web search & audio flags.
    let classification = classify_support_turn(&state.ai, question, extra_context).await;
    let model_override = classification.recommended_model_override(state.ai.chat_model());
    let task_type = classification.recommended_task_type();

    let version_mention = extract_version_mention(question);
    let snapshot_repo_root = state.config.repo_root.clone();
    let (snapshot, version_context, version_line_span) = tokio::task::spawn_blocking(move || {
        let snapshot = build_repo_snapshot(&snapshot_repo_root);
        let (version_context, version_line_span) = match version_mention.as_deref() {
            Some(v) => {
                let (text, span) = get_release_info(&snapshot_repo_root, Some(v));
                (Some(text), span)
            }
            None => (None, None),
        };
        (snapshot, version_context, version_line_span)
    })
    .await
    .unwrap_or_else(|_| {
        (
            RepoSnapshot {
                current_version: "unknown".to_string(),
                recent_releases: Vec::new(),
            },
            None,
            None,
        )
    });

    // Phase 2: Fast Hybrid RAG retrieval (/v1/embeddings + FTS5 v2).
    let has_embeddings = state
        .rag
        .run_blocking(|store| store.stats())
        .await
        .map(|s| s.embedded_chunks_count > 0)
        .unwrap_or(false);

    let query_vec = if classification.intent != "chitchat"
        && has_embeddings
        && state.ai.embeddings_likely_available()
    {
        state
            .ai
            .embed_batch(&[question.to_string()])
            .await
            .ok()
            .and_then(|mut v| v.pop())
    } else {
        None
    };

    let initial_chunks = if classification.intent == "chitchat" {
        Vec::new()
    } else {
        let search_question = question.to_string();
        let search_vec = query_vec.clone();
        let top_k = state.config.rag_top_k;
        state
            .rag
            .run_blocking(move |store| {
                store.hybrid_search(&search_question, search_vec.as_deref(), top_k)
            })
            .await
            .unwrap_or_default()
    };

    let mut web_sources: Vec<(String, String)> = Vec::new();
    let mut web_context_buf: Option<String> = None;

    if (classification.needs_web_search || classification.intent == "external_help")
        && state.config.ai_search_enabled
        && state.ai.search_likely_available()
    {
        if let Ok(sr) = state.ai.web_search(question, 3, None).await {
            if !sr.results.is_empty() || sr.answer.is_some() {
                let mut lines = Vec::new();
                if let Some(ans) = sr.answer {
                    lines.push(format!("Summary ({}/{}): {}", sr.provider, sr.engine, ans));
                }
                for hit in sr.results.into_iter().take(3) {
                    if !hit.url.is_empty() {
                        let title = if hit.title.trim().is_empty() {
                            hit.url.clone()
                        } else {
                            hit.title.clone()
                        };
                        web_sources.push((title.clone(), hit.url.clone()));
                        let snippet: String = hit.content.chars().take(350).collect();
                        lines.push(format!("- [{}]({}) — {}", title, hit.url, snippet));
                    }
                }
                if !lines.is_empty() {
                    web_context_buf = Some(lines.join("\n"));
                }
            }
        }
    }

    let intent_hint = if classification.used_decision_api {
        Some(format!(
            "Classified intent: `{}` | complexity: `{}`",
            classification.intent, classification.complexity
        ))
    } else {
        None
    };

    let ui_atlas_context = if classification.intent == "chitchat" {
        None
    } else {
        state.ui_atlas.build_prompt_catalog(question)
    };

    let history = state.recent_history(channel_id).await;
    let system_prompt = build_agent_system_prompt(
        &snapshot,
        &initial_chunks,
        version_context.as_deref(),
        extra_context,
        web_context_buf.as_deref(),
        intent_hint.as_deref(),
        ui_atlas_context.as_deref(),
    );

    let mut messages = Vec::with_capacity(12);
    messages.push(ChatMessage::system(system_prompt));
    for prev in history.iter().skip(history.len().saturating_sub(6)) {
        messages.push(prev.clone());
    }
    messages.push(ChatMessage::user(question));

    let mut verified_citations: Vec<SourceCitation> = Vec::new();
    let mut github_opportunity: Option<GitHubOpportunity> = None;
    let mut selected_ui_shots: Vec<(String, Option<String>)> = Vec::new();
    let mut tool_calls_used = 0usize;

    if let Some((s, e)) = version_line_span {
        verified_citations.push(SourceCitation {
            file_path: "CHANGELOG.md".to_string(),
            start_line: s,
            end_line: e,
        });
    }

    // Phase 3: Decision Gate 2 — Skip tool loop if chitchat or context is already sufficient.
    let mut skip_tools = !state.config.ai_tools_enabled || classification.intent == "chitchat";
    if !skip_tools && !classification.needs_code_investigation && !initial_chunks.is_empty() {
        let preview = build_snippets_preview(&initial_chunks, version_context.as_deref());
        let check = evaluate_context_sufficiency(&state.ai, question, &preview).await;
        if check.sufficient {
            debug!(
                "Skipping tool loop per Decision Gate 2 (confidence={:.2})",
                check.confidence
            );
            skip_tools = true;
        }
    }

    let mut final_raw_answer: Option<String> = None;
    let mut tools_rejected = skip_tools;

    if !tools_rejected {
        let include_web_tool = state.config.ai_search_enabled && state.ai.search_likely_available();
        let include_ui_atlas = state.ui_atlas.has_shots();
        let tools = support_tool_definitions(include_web_tool, include_ui_atlas);
        let max_rounds = state.config.ai_max_tool_rounds.clamp(1, 6);
        let mut seen_tool_calls: HashSet<String> = HashSet::new();

        for round in 0..max_rounds {
            let is_last_round = round + 1 == max_rounds;
            let turn_tools: &[crate::ai::client::ToolDefinition] =
                if is_last_round { &[] } else { &tools };

            match state
                .ai
                .chat_with_tools(
                    &messages,
                    turn_tools,
                    model_override.as_deref(),
                    Some(task_type),
                    0.2,
                    1300,
                )
                .await
            {
                Ok(turn) => {
                    if turn.tool_calls.is_empty() {
                        final_raw_answer = turn.content;
                        break;
                    }

                    if turn.inline_rescued {
                        let mut tool_outputs = Vec::with_capacity(turn.tool_calls.len());
                        for call in turn.tool_calls {
                            tool_calls_used += 1;
                            let out = run_dedup_tool(
                                state,
                                &call,
                                &mut seen_tool_calls,
                                &mut verified_citations,
                                &mut web_sources,
                                &mut github_opportunity,
                                &mut selected_ui_shots,
                            )
                            .await;
                            let capped: String = out.chars().take(2400).collect();
                            tool_outputs.push(format!(
                                "### Tool `{}` result:\n{}",
                                call.function.name, capped
                            ));
                        }
                        if let Some(prose) = turn.content {
                            messages.push(ChatMessage::assistant(prose));
                        }
                        messages.push(ChatMessage::user(format!(
                            "[Tool Results]\n{}\n\nUse these verified tool results to write your final answer in clean Discord Markdown. Do NOT emit `<tool_call>` or `<function=...>` tags.",
                            tool_outputs.join("\n\n")
                        )));
                    } else {
                        messages.push(ChatMessage::assistant_with_tool_calls(
                            turn.content.clone(),
                            turn.tool_calls.clone(),
                        ));

                        for call in turn.tool_calls {
                            tool_calls_used += 1;
                            let out = run_dedup_tool(
                                state,
                                &call,
                                &mut seen_tool_calls,
                                &mut verified_citations,
                                &mut web_sources,
                                &mut github_opportunity,
                                &mut selected_ui_shots,
                            )
                            .await;
                            let capped: String = out.chars().take(2800).collect();
                            messages.push(ChatMessage::tool_result(
                                call.id,
                                call.function.name,
                                capped,
                            ));
                        }
                    }
                }
                Err(err) => {
                    if round == 0 && is_tools_unsupported_error(&err) {
                        debug!("AI endpoint does not support tool-calling; falling back to single-shot RAG");
                        tools_rejected = true;
                        break;
                    }
                    warn!("AI tool turn failed on round {round}: {err:#}");
                    break;
                }
            }
        }
    }

    // Phase 4: Zero-leak synthesis guard if tool loop ended without clean prose or tools were skipped.
    let needs_clean_synthesis = final_raw_answer
        .as_deref()
        .map(|s| strip_tool_call_tags(s).is_empty())
        .unwrap_or(true);

    if needs_clean_synthesis && (tools_rejected || tool_calls_used > 0) {
        if tool_calls_used > 0 {
            messages.push(ChatMessage::user(
                "Synthesize your final answer now in clean Discord Markdown based on the verified tool results above. Never output `<tool_call>` or `<function=...>` XML tags.",
            ));
        }
        match state
            .ai
            .chat_with_options(
                &messages,
                model_override.as_deref(),
                Some(task_type),
                0.25,
                1300,
            )
            .await
        {
            Ok(reply) => final_raw_answer = Some(reply),
            Err(err) => {
                warn!("AI synthesis chat failed: {err:#}");
            }
        }
    }

    let answer = match final_raw_answer {
        Some(raw) => {
            let no_tags = strip_tool_call_tags(&raw);
            let (no_gh, marker_opp) = extract_github_opportunity_marker(&no_tags);
            let (cleaned, marker_shots) = extract_ui_shots_marker(&no_gh);
            if github_opportunity.is_none() {
                github_opportunity = marker_opp;
            }
            if selected_ui_shots.is_empty() && !marker_shots.is_empty() {
                for id in marker_shots {
                    selected_ui_shots.push((id, None));
                }
            }
            if cleaned.trim().is_empty() {
                build_offline_fallback_answer(state, &initial_chunks)
            } else {
                state
                    .push_history(channel_id, ChatMessage::user(question.to_string()))
                    .await;
                state
                    .push_history(channel_id, ChatMessage::assistant(cleaned.clone()))
                    .await;
                cleaned
            }
        }
        None => build_offline_fallback_answer(state, &initial_chunks),
    };

    // Phase 5: Decision Gate 3 — Calibrated post-answer GitHub triage.
    if classification.intent != "chitchat" {
        if let Some(post_dec) = evaluate_answer_and_triage(
            &state.ai,
            question,
            &answer,
            &snapshot.current_version,
        )
        .await
        {
            if !post_dec.should_suggest_github {
                // Suppress noisy GitHub cards when the feature already exists or question was answered.
                github_opportunity = None;
            } else if github_opportunity.is_none() {
                if let Some(kind) = post_dec.github_kind {
                    github_opportunity = Some(GitHubOpportunity {
                        kind,
                        reason: "Detected unresolved bug or missing feature via Decision triage."
                            .to_string(),
                        summary: question.chars().take(240).collect(),
                    });
                }
            }
        }
    } else {
        github_opportunity = None;
    }

    let citations = merge_and_dedup_citations(verified_citations, &initial_chunks, 4);

    let ui_screenshots = if classification.intent == "chitchat" {
        Vec::new()
    } else if !selected_ui_shots.is_empty() {
        let ids: Vec<String> = selected_ui_shots.iter().map(|(id, _)| id.clone()).collect();
        let captions: Vec<String> = selected_ui_shots
            .iter()
            .map(|(_, cap)| cap.clone().unwrap_or_default())
            .collect();
        let atlas = Arc::clone(&state.ui_atlas);
        tokio::task::spawn_blocking(move || atlas.resolve_attachments(&ids, &captions))
            .await
            .unwrap_or_default()
    } else {
        let atlas = Arc::clone(&state.ui_atlas);
        let q = question.to_string();
        let intent = classification.intent.clone();
        tokio::task::spawn_blocking(move || atlas.auto_select_for_question(&q, &intent))
            .await
            .unwrap_or_default()
    };

    SupportAnswer {
        answer,
        citations,
        web_sources,
        github_opportunity,
        wants_audio: classification.wants_audio_reply,
        ui_screenshots,
    }
}

fn build_snippets_preview(chunks: &[RetrievedChunk], version_ctx: Option<&str>) -> String {
    let mut parts = Vec::new();
    if let Some(v) = version_ctx {
        parts.push(v.chars().take(800).collect::<String>());
    }
    for c in chunks.iter().take(4) {
        let body: String = c.content.chars().take(500).collect();
        parts.push(format!("`{}` (L{}-{}):\n{}", c.file_path, c.start_line, c.end_line, body));
    }
    parts.join("\n\n")
}

async fn run_dedup_tool(
    state: &BotState,
    call: &ToolCall,
    seen_tool_calls: &mut HashSet<String>,
    citations: &mut Vec<SourceCitation>,
    web_sources: &mut Vec<(String, String)>,
    github_opp: &mut Option<GitHubOpportunity>,
    selected_ui_shots: &mut Vec<(String, Option<String>)>,
) -> String {
    let dedup_key = format!("{}:{}", call.function.name, call.function.arguments);
    if !seen_tool_calls.insert(dedup_key) {
        return "Already executed this exact tool call earlier in this turn; use the previous output or try different parameters.".to_string();
    }
    execute_repo_tool(
        state,
        call,
        citations,
        web_sources,
        github_opp,
        selected_ui_shots,
    )
    .await
}

async fn execute_repo_tool(
    state: &BotState,
    call: &ToolCall,
    citations: &mut Vec<SourceCitation>,
    web_sources: &mut Vec<(String, String)>,
    github_opp: &mut Option<GitHubOpportunity>,
    selected_ui_shots: &mut Vec<(String, Option<String>)>,
) -> String {
    let name = call.function.name.as_str();
    let args = call.function.arguments.as_str();

    match name {
        "get_release_info" => {
            let parsed = serde_json::from_str::<ReleaseArgs>(args).unwrap_or(ReleaseArgs {
                version: None,
            });
            let repo_root = state.config.repo_root.clone();
            let (text, span) = get_release_info_async(repo_root, parsed.version)
                .await
                .unwrap_or_else(|err| (format!("Release info unavailable: {err}"), None));
            if let Some((s, e)) = span {
                citations.push(SourceCitation {
                    file_path: "CHANGELOG.md".to_string(),
                    start_line: s,
                    end_line: e,
                });
            }
            text
        }
        "search_codebase" => {
            let Ok(parsed) = serde_json::from_str::<SearchArgs>(args) else {
                return "Invalid JSON arguments for search_codebase.".to_string();
            };
            let limit = parsed.limit.unwrap_or(6).clamp(1, 8);
            let query = parsed.query.clone();
            let area = parsed.area.clone();
            let path_prefix = parsed.path_prefix.clone();
            let chunks = state
                .rag
                .run_blocking(move |store| {
                    store.hybrid_search_filtered(
                        &query,
                        None,
                        limit,
                        area.as_deref(),
                        path_prefix.as_deref(),
                    )
                })
                .await
                .unwrap_or_default();
            if chunks.is_empty() {
                return format!("No codebase matches found for `{}`.", parsed.query);
            }
            let mut out = Vec::with_capacity(chunks.len());
            for c in chunks {
                citations.push(SourceCitation {
                    file_path: c.file_path.clone(),
                    start_line: c.start_line,
                    end_line: c.end_line,
                });
                let body: String = c.content.chars().take(700).collect();
                out.push(format!(
                    "`{}` (L{}-{}, area={}):\n```\n{}\n```",
                    c.file_path, c.start_line, c.end_line, c.area, body
                ));
            }
            out.join("\n\n")
        }
        "grep_repo" => {
            let Ok(parsed) = serde_json::from_str::<GrepArgs>(args) else {
                return "Invalid JSON arguments for grep_repo.".to_string();
            };
            let max_res = parsed.max_results.unwrap_or(12).clamp(1, 20);
            let pattern = parsed.pattern.clone();
            let path_prefix = parsed.path_prefix.clone();
            match state
                .rag
                .run_blocking(move |store| {
                    store.grep_indexed_chunks(&pattern, path_prefix.as_deref(), max_res)
                })
                .await
            {
                Ok(hits) if hits.is_empty() => {
                    format!("No exact matches for `{}`.", parsed.pattern)
                }
                Ok(hits) => {
                    for h in hits.iter().take(4) {
                        citations.push(SourceCitation {
                            file_path: h.file_path.clone(),
                            start_line: h.line_number,
                            end_line: h.line_number,
                        });
                    }
                    hits.into_iter()
                        .map(|h| format!("{}:{}: {}", h.file_path, h.line_number, h.line_text))
                        .collect::<Vec<_>>()
                        .join("\n")
                }
                Err(err) => format!("grep_repo error: {err}"),
            }
        }
        "list_files" => {
            let parsed = serde_json::from_str::<ListFilesArgs>(args).unwrap_or(ListFilesArgs {
                path_prefix: None,
                name_contains: None,
                limit: None,
            });
            let limit = parsed.limit.unwrap_or(25).clamp(1, 40);
            let path_prefix = parsed.path_prefix.clone();
            let name_contains = parsed.name_contains.clone();
            match state
                .rag
                .run_blocking(move |store| {
                    store.list_files_matching(path_prefix.as_deref(), name_contains.as_deref(), limit)
                })
                .await
            {
                Ok(files) if files.is_empty() => "No matching indexed files.".to_string(),
                Ok(files) => files.join("\n"),
                Err(err) => format!("list_files error: {err}"),
            }
        }
        "read_file_lines" => {
            let Ok(parsed) = serde_json::from_str::<ReadFileArgs>(args) else {
                return "Invalid JSON arguments for read_file_lines.".to_string();
            };
            match read_repo_file_lines_async(
                state.config.repo_root.clone(),
                Arc::clone(&state.rag),
                parsed.file_path.clone(),
                parsed.start_line,
                parsed.end_line,
            )
            .await
            {
                Ok(text) => {
                    let s = parsed.start_line.max(1);
                    let e = parsed.end_line.max(s).min(s + 119);
                    citations.push(SourceCitation {
                        file_path: parsed.file_path,
                        start_line: s,
                        end_line: e,
                    });
                    text
                }
                Err(err) => format!("read_file_lines denied/failed: {err}"),
            }
        }
        "search_github_issues" => {
            let Ok(parsed) = serde_json::from_str::<SearchIssuesArgs>(args) else {
                return "Invalid JSON arguments for search_github_issues.".to_string();
            };
            match state.github.search_similar_issues(&parsed.query).await {
                Ok(items) if items.is_empty() => {
                    format!("No existing GitHub issues/PRs matched `{}`.", parsed.query)
                }
                Ok(items) => items
                    .into_iter()
                    .map(|i| {
                        let tag = if i.is_pr { "PR" } else { "Issue" };
                        format!("[{tag} #{} ({})] {} -> {}", i.number, i.state, i.title, i.html_url)
                    })
                    .collect::<Vec<_>>()
                    .join("\n"),
                Err(err) => format!("GitHub search unavailable: {err}"),
            }
        }
        "web_search" => {
            let Ok(parsed) = serde_json::from_str::<WebSearchArgs>(args) else {
                return "Invalid JSON arguments for web_search.".to_string();
            };
            let max_results = parsed.max_results.unwrap_or(4).clamp(1, 6);
            match state
                .ai
                .web_search(&parsed.query, max_results, parsed.topic.as_deref())
                .await
            {
                Ok(resp) if resp.results.is_empty() && resp.answer.is_none() => {
                    format!("No web search results for `{}`.", parsed.query)
                }
                Ok(resp) => {
                    let mut out = Vec::new();
                    if let Some(ans) = resp.answer {
                        out.push(format!("Summary: {ans}"));
                    }
                    for hit in resp.results {
                        if !hit.url.is_empty() {
                            let title = if hit.title.trim().is_empty() {
                                hit.url.clone()
                            } else {
                                hit.title.clone()
                            };
                            web_sources.push((title.clone(), hit.url.clone()));
                            let snippet: String = hit.content.chars().take(400).collect();
                            out.push(format!("- [{}]({}) — {}", title, hit.url, snippet));
                        }
                    }
                    out.join("\n")
                }
                Err(err) => format!("web_search unavailable: {err}"),
            }
        }
        "search_ui_screenshots" => {
            let Ok(parsed) = serde_json::from_str::<SearchUiScreenshotsArgs>(args) else {
                return "Invalid JSON arguments for search_ui_screenshots.".to_string();
            };
            let limit = parsed.limit.unwrap_or(6).clamp(1, 8);
            let shots = state
                .ui_atlas
                .search_shots(&parsed.query, parsed.category.as_deref(), limit);
            if shots.is_empty() {
                return format!("No UI screenshots matched `{}`.", parsed.query);
            }
            shots
                .into_iter()
                .map(|s| format!("- `{}` [{}] — {}: {}", s.id, s.category, s.title, s.description))
                .collect::<Vec<_>>()
                .join("\n")
        }
        "attach_ui_screenshots" => {
            let Ok(parsed) = serde_json::from_str::<AttachUiScreenshotsArgs>(args) else {
                return "Invalid JSON arguments for attach_ui_screenshots.".to_string();
            };
            if parsed.shot_ids.is_empty() {
                return "Provide at least one valid shot_id to attach.".to_string();
            }
            let max_images = state.ui_atlas.max_images();
            let resolved = state
                .ui_atlas
                .resolve_attachments(&parsed.shot_ids, &parsed.captions);
            if resolved.is_empty() {
                return "None of the requested shot_ids exist in the UI Visual Atlas. Use `search_ui_screenshots` to find valid IDs.".to_string();
            }
            selected_ui_shots.clear();
            for item in &resolved {
                selected_ui_shots.push((item.shot.id.clone(), Some(item.caption.clone())));
            }
            let summary = resolved
                .iter()
                .enumerate()
                .map(|(i, s)| format!("{}. `{}` ({})", i + 1, s.shot.id, s.caption))
                .collect::<Vec<_>>()
                .join(", ");
            format!(
                "Queued {} UI screenshot(s) (max {max_images}) to attach to your Discord reply in order: {summary}. Reference them naturally in your steps.",
                resolved.len()
            )
        }
        "flag_github_opportunity" => {
            let Ok(parsed) = serde_json::from_str::<FlagGithubArgs>(args) else {
                return "Invalid JSON arguments for flag_github_opportunity.".to_string();
            };
            let kind = ProposalKind::from_str_lossy(&parsed.kind);
            *github_opp = Some(GitHubOpportunity {
                kind,
                reason: parsed.reason,
                summary: parsed.summary,
            });
            "Recorded GitHub opportunity. The Discord UI will attach a user-permission confirmation card after your message — remind the user they can click to confirm or use `/suggest`.".to_string()
        }
        other => format!("Unknown tool `{other}`."),
    }
}

fn build_offline_fallback_answer(state: &BotState, chunks: &[RetrievedChunk]) -> String {
    if chunks.is_empty() {
        format!(
            "The AI endpoint (`{}`) is currently unreachable, and no matching snippets were found in the RAG index.",
            state.ai.base_url()
        )
    } else {
        let refs = chunks
            .iter()
            .take(4)
            .map(|c| format!("- `{}` (L{}-{})", c.file_path, c.start_line, c.end_line))
            .collect::<Vec<_>>()
            .join("\n");
        format!(
            "The AI chat model is currently offline, so here are the most relevant repository sections I found:\n{refs}"
        )
    }
}

pub fn extract_github_opportunity_marker(raw: &str) -> (String, Option<GitHubOpportunity>) {
    let marker_prefix = "[GITHUB_OPPORTUNITY:";
    let Some(start) = raw.find(marker_prefix) else {
        return (raw.to_string(), None);
    };
    let Some(rel_end) = raw[start..].find(']') else {
        return (raw.to_string(), None);
    };
    let end = start + rel_end + 1;
    let inner = &raw[start + marker_prefix.len()..end - 1];
    let mut parts = inner.splitn(2, '|');
    let kind_str = parts.next().unwrap_or("issue").trim();
    let reason = parts.next().unwrap_or("").trim().to_string();

    let mut cleaned = raw.to_string();
    cleaned.replace_range(start..end, "");

    let opp = if reason.is_empty() {
        None
    } else {
        Some(GitHubOpportunity {
            kind: ProposalKind::from_str_lossy(kind_str),
            reason: reason.clone(),
            summary: reason,
        })
    };

    (cleaned.trim().to_string(), opp)
}

fn merge_and_dedup_citations(
    verified: Vec<SourceCitation>,
    fallback_chunks: &[RetrievedChunk],
    max_items: usize,
) -> Vec<SourceCitation> {
    let mut out = Vec::new();
    let mut seen_paths = HashSet::new();

    for c in verified {
        if seen_paths.insert(c.file_path.clone()) {
            out.push(c);
            if out.len() >= max_items {
                return out;
            }
        }
    }

    for chunk in fallback_chunks {
        if seen_paths.insert(chunk.file_path.clone()) {
            out.push(SourceCitation {
                file_path: chunk.file_path.clone(),
                start_line: chunk.start_line,
                end_line: chunk.end_line,
            });
            if out.len() >= max_items {
                break;
            }
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_and_strips_github_opportunity_marker() {
        let raw = "You can update to v1.4.8.\n[GITHUB_OPPORTUNITY:issue|Model path reset button fails on Linux]";
        let (cleaned, opp) = extract_github_opportunity_marker(raw);
        assert_eq!(cleaned, "You can update to v1.4.8.");
        let opp = opp.unwrap();
        assert_eq!(opp.kind, ProposalKind::Issue);
        assert!(opp.reason.contains("Linux"));
    }

    #[test]
    fn lenient_grep_args_accepts_float_from_qwen_xml() {
        let json = r#"{"max_results": 10.0, "path_prefix": "packages/interface/src", "pattern": "Model Vault"}"#;
        let parsed: GrepArgs = serde_json::from_str(json).unwrap();
        assert_eq!(parsed.max_results, Some(10));
        assert_eq!(parsed.pattern, "Model Vault");
    }
}
