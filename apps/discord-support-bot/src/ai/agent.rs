use std::collections::HashSet;

use serde::Deserialize;
use tracing::{debug, warn};

use crate::ai::client::{is_tools_unsupported_error, ChatMessage, ToolCall};
use crate::discord::formatting::detect_portuguese;
use crate::discord::prompts::build_agent_system_prompt;
use crate::discord::BotState;
use crate::rag::repo_tools::{
    build_repo_snapshot, extract_version_mention, get_release_info, read_repo_file_lines,
    support_tool_definitions,
};
use crate::rag::{ProposalKind, RetrievedChunk};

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
    pub github_opportunity: Option<GitHubOpportunity>,
    pub tool_calls_used: usize,
}

#[derive(Deserialize)]
struct SearchArgs {
    query: String,
    #[serde(default)]
    area: Option<String>,
    #[serde(default)]
    path_prefix: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Deserialize)]
struct GrepArgs {
    pattern: String,
    #[serde(default)]
    path_prefix: Option<String>,
    #[serde(default)]
    max_results: Option<usize>,
}

#[derive(Deserialize)]
struct ListFilesArgs {
    #[serde(default)]
    path_prefix: Option<String>,
    #[serde(default)]
    name_contains: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Deserialize)]
struct ReadFileArgs {
    file_path: String,
    start_line: usize,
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
struct FlagGithubArgs {
    kind: String,
    reason: String,
    summary: String,
}

pub async fn run_support_agent(
    state: &BotState,
    channel_id: u64,
    question: &str,
    extra_context: Option<&str>,
) -> SupportAnswer {
    let snapshot = build_repo_snapshot(&state.config.repo_root);
    let version_mention = extract_version_mention(question);
    let version_context = version_mention.as_deref().map(|v| {
        let (text, _) = get_release_info(&state.config.repo_root, Some(v));
        text
    });

    let has_embeddings = state
        .rag
        .stats()
        .map(|s| s.embedded_chunks_count > 0)
        .unwrap_or(false);

    let query_vec = if has_embeddings && state.ai.embeddings_likely_available() {
        state
            .ai
            .embed_batch(&[question.to_string()])
            .await
            .ok()
            .and_then(|mut v| v.pop())
    } else {
        None
    };

    let initial_chunks = state
        .rag
        .hybrid_search(question, query_vec.as_deref(), state.config.rag_top_k)
        .unwrap_or_default();

    let history = state.recent_history(channel_id).await;
    let system_prompt = build_agent_system_prompt(
        &snapshot,
        &initial_chunks,
        version_context.as_deref(),
        extra_context,
    );

    let mut messages = Vec::with_capacity(10);
    messages.push(ChatMessage::system(system_prompt));
    for prev in history.iter().skip(history.len().saturating_sub(6)) {
        messages.push(prev.clone());
    }
    messages.push(ChatMessage::user(question));

    let mut verified_citations: Vec<SourceCitation> = Vec::new();
    let mut github_opportunity: Option<GitHubOpportunity> = None;
    let mut tool_calls_used = 0usize;

    if version_mention.is_some() {
        let (_, line_span) = get_release_info(&state.config.repo_root, version_mention.as_deref());
        if let Some((s, e)) = line_span {
            verified_citations.push(SourceCitation {
                file_path: "CHANGELOG.md".to_string(),
                start_line: s,
                end_line: e,
            });
        }
    }

    let mut final_raw_answer: Option<String> = None;
    let mut tools_rejected = !state.config.ai_tools_enabled;

    if !tools_rejected {
        let tools = support_tool_definitions();
        let max_rounds = state.config.ai_max_tool_rounds.clamp(1, 6);
        let mut seen_tool_calls: HashSet<String> = HashSet::new();

        for round in 0..max_rounds {
            let is_last_round = round + 1 == max_rounds;
            let turn_tools: &[crate::ai::client::ToolDefinition] =
                if is_last_round { &[] } else { &tools };

            match state
                .ai
                .chat_with_tools(&messages, turn_tools, 0.2, 1300)
                .await
            {
                Ok(turn) => {
                    if turn.tool_calls.is_empty() {
                        final_raw_answer = turn.content;
                        break;
                    }

                    messages.push(ChatMessage::assistant_with_tool_calls(
                        turn.content.clone(),
                        turn.tool_calls.clone(),
                    ));

                    for call in turn.tool_calls {
                        tool_calls_used += 1;
                        let dedup_key = format!("{}:{}", call.function.name, call.function.arguments);
                        let tool_output = if !seen_tool_calls.insert(dedup_key) {
                            "Already executed this exact tool call earlier in this turn; use the previous output or try different parameters.".to_string()
                        } else {
                            execute_repo_tool(
                                state,
                                &call,
                                &mut verified_citations,
                                &mut github_opportunity,
                            )
                            .await
                        };
                        let capped_output: String = tool_output.chars().take(2800).collect();
                        messages.push(ChatMessage::tool_result(
                            call.id,
                            call.function.name,
                            capped_output,
                        ));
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

    if final_raw_answer.is_none() && tools_rejected {
        match state.ai.chat(&messages, 0.25, 1300).await {
            Ok(reply) => final_raw_answer = Some(reply),
            Err(err) => {
                warn!("AI fallback chat failed: {err:#}");
            }
        }
    }

    let answer = match final_raw_answer {
        Some(raw) => {
            let (cleaned, marker_opp) = extract_github_opportunity_marker(&raw);
            if github_opportunity.is_none() {
                github_opportunity = marker_opp;
            }
            state
                .push_history(channel_id, ChatMessage::user(question.to_string()))
                .await;
            state
                .push_history(channel_id, ChatMessage::assistant(cleaned.clone()))
                .await;
            cleaned
        }
        None => build_offline_fallback_answer(state, question, &initial_chunks),
    };

    let citations = merge_and_dedup_citations(verified_citations, &initial_chunks, 4);

    SupportAnswer {
        answer,
        citations,
        github_opportunity,
        tool_calls_used,
    }
}

async fn execute_repo_tool(
    state: &BotState,
    call: &ToolCall,
    citations: &mut Vec<SourceCitation>,
    github_opp: &mut Option<GitHubOpportunity>,
) -> String {
    let name = call.function.name.as_str();
    let args = call.function.arguments.as_str();

    match name {
        "get_release_info" => {
            let parsed = serde_json::from_str::<ReleaseArgs>(args).unwrap_or(ReleaseArgs {
                version: None,
            });
            let (text, span) = get_release_info(&state.config.repo_root, parsed.version.as_deref());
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
            let chunks = state
                .rag
                .hybrid_search_filtered(
                    &parsed.query,
                    None,
                    limit,
                    parsed.area.as_deref(),
                    parsed.path_prefix.as_deref(),
                )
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
            match state
                .rag
                .grep_indexed_chunks(&parsed.pattern, parsed.path_prefix.as_deref(), max_res)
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
            match state.rag.list_files_matching(
                parsed.path_prefix.as_deref(),
                parsed.name_contains.as_deref(),
                limit,
            ) {
                Ok(files) if files.is_empty() => "No matching indexed files.".to_string(),
                Ok(files) => files.join("\n"),
                Err(err) => format!("list_files error: {err}"),
            }
        }
        "read_file_lines" => {
            let Ok(parsed) = serde_json::from_str::<ReadFileArgs>(args) else {
                return "Invalid JSON arguments for read_file_lines.".to_string();
            };
            match read_repo_file_lines(
                &state.config.repo_root,
                &state.rag,
                &parsed.file_path,
                parsed.start_line,
                parsed.end_line,
            ) {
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

fn build_offline_fallback_answer(
    state: &BotState,
    question: &str,
    chunks: &[RetrievedChunk],
) -> String {
    let is_pt = detect_portuguese(question);
    if chunks.is_empty() {
        if is_pt {
            format!(
                "O serviço de IA local (`{}`) está temporariamente indisponível e não encontrei trechos correspondentes no índice do repositório.",
                state.ai.base_url()
            )
        } else {
            format!(
                "The local AI endpoint (`{}`) is currently unreachable, and no matching snippets were found in the RAG index.",
                state.ai.base_url()
            )
        }
    } else {
        let refs = chunks
            .iter()
            .take(4)
            .map(|c| format!("- `{}` (L{}-{})", c.file_path, c.start_line, c.end_line))
            .collect::<Vec<_>>()
            .join("\n");
        if is_pt {
            format!(
                "O modelo de IA está temporariamente offline, mas encontrei estes arquivos relevantes no repositório:\n{refs}"
            )
        } else {
            format!(
                "The AI chat model is currently offline, so here are the most relevant repository sections I found:\n{refs}"
            )
        }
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
}
