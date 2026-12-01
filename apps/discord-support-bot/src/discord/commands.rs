use std::sync::Arc;

use anyhow::Result;
use serenity::all::{
    ButtonStyle, CommandInteraction, CommandOptionType, Context, ResolvedOption, ResolvedValue,
};
use serenity::builder::{
    CreateActionRow, CreateButton, CreateCommand, CreateCommandOption, CreateEmbed,
    CreateEmbedFooter, CreateInteractionResponse, CreateInteractionResponseFollowup,
    CreateInteractionResponseMessage, EditInteractionResponse,
};
use serenity::model::Colour;
use tracing::error;

use crate::ai::run_support_agent;
use crate::discord::formatting::{compose_discord_reply, detect_portuguese};
use crate::discord::prompts::{looks_like_bug_or_feature_candidate, truncate_chars};
use crate::discord::BotState;
use crate::github::{evaluate_viability, GitHubClient};
use crate::rag::repo_tools::build_repo_snapshot;
use crate::rag::{sync_repository, PendingProposal, ProposalKind};

pub use super::interactions::{handle_component_interaction, handle_modal_interaction};

pub fn register_commands_payload() -> Vec<CreateCommand> {
    vec![
        CreateCommand::new("ask")
            .description("Ask KŌMA Assistant a technical question grounded in the koma-studio repo")
            .add_option(
                CreateCommandOption::new(
                    CommandOptionType::String,
                    "question",
                    "Your question about KŌMA Studio features, setup, architecture, or bugs",
                )
                .required(true),
            )
            .add_option(
                CreateCommandOption::new(
                    CommandOptionType::Boolean,
                    "private",
                    "Send the reply ephemerally so only you can see it",
                )
                .required(false),
            ),
        CreateCommand::new("search")
            .description("Search the KŌMA Studio codebase and docs directly via hybrid FTS5 + vector RAG")
            .add_option(
                CreateCommandOption::new(
                    CommandOptionType::String,
                    "query",
                    "Keywords, symbol name, error message, or file topic",
                )
                .required(true),
            )
            .add_option(
                CreateCommandOption::new(
                    CommandOptionType::Integer,
                    "limit",
                    "Max snippets to return (1-10)",
                )
                .min_int_value(1)
                .max_int_value(10)
                .required(false),
            ),
        CreateCommand::new("suggest")
            .description("Evaluate a bug report or feature idea and optionally submit an Issue or Draft PR to GitHub")
            .add_option(
                CreateCommandOption::new(
                    CommandOptionType::String,
                    "description",
                    "Describe the bug, reproduction steps, or improvement idea",
                )
                .required(true),
            )
            .add_option(
                CreateCommandOption::new(
                    CommandOptionType::String,
                    "type",
                    "Preferred GitHub submission type",
                )
                .add_string_choice("Auto / Issue", "issue")
                .add_string_choice("Draft Pull Request", "draft_pr")
                .required(false),
            ),
        CreateCommand::new("status")
            .description("Show AI model health, RAG index coverage, GitHub status, and uptime"),
        CreateCommand::new("reindex")
            .description("[Staff] Re-index the KŌMA Studio repository for RAG")
            .add_option(
                CreateCommandOption::new(
                    CommandOptionType::Boolean,
                    "force",
                    "Recompute all chunks & embeddings even if file hashes match",
                )
                .required(false),
            ),
        CreateCommand::new("modstatus")
            .description("[Staff] Show moderation filter configuration and live counters"),
    ]
}

pub async fn handle_slash_command(ctx: &Context, cmd: &CommandInteraction, state: Arc<BotState>) {
    let result = match cmd.data.name.as_str() {
        "ask" => handle_ask(ctx, cmd, &state).await,
        "search" => handle_search(ctx, cmd, &state).await,
        "suggest" => handle_suggest(ctx, cmd, &state).await,
        "status" => handle_status(ctx, cmd, &state).await,
        "reindex" => handle_reindex(ctx, cmd, &state).await,
        "modstatus" => handle_modstatus(ctx, cmd, &state).await,
        other => {
            let _ = cmd
                .create_response(
                    &ctx.http,
                    CreateInteractionResponse::Message(
                        CreateInteractionResponseMessage::new()
                            .ephemeral(true)
                            .content(format!("Unknown command: `{other}`")),
                    ),
                )
                .await;
            Ok(())
        }
    };

    if let Err(err) = result {
        error!("error executing slash command /{}: {err:#}", cmd.data.name);
        let _ = cmd
            .edit_response(
                &ctx.http,
                EditInteractionResponse::new()
                    .content(format!("Command failed cleanly with error: `{err}`")),
            )
            .await;
    }
}

pub async fn build_proposal_from_text(
    state: &BotState,
    requester_id: &str,
    channel_id: &str,
    description: &str,
    conversation_context: &str,
    preferred_kind: Option<ProposalKind>,
) -> Result<(bool, PendingProposal, Vec<crate::github::ExistingIssue>)> {
    let has_embeddings = state
        .rag
        .stats()
        .map(|s| s.embedded_chunks_count > 0)
        .unwrap_or(false);
    let query_vec = if has_embeddings && state.ai.embeddings_likely_available() {
        state
            .ai
            .embed_batch(&[description.to_string()])
            .await
            .ok()
            .and_then(|mut v| v.pop())
    } else {
        None
    };

    let chunks = state
        .rag
        .hybrid_search(description, query_vec.as_deref(), 6)
        .unwrap_or_default();

    let snapshot = build_repo_snapshot(&state.config.repo_root);
    let enriched_context = if conversation_context.trim().is_empty() {
        format!("Current KŌMA Studio version: v{}", snapshot.current_version)
    } else {
        format!(
            "Current KŌMA Studio version: v{}\n\n{}",
            snapshot.current_version, conversation_context
        )
    };

    let assessment = evaluate_viability(
        &state.ai,
        description,
        &enriched_context,
        &chunks,
        preferred_kind,
    )
    .await;

    let is_viable = assessment.viable && assessment.confidence >= 0.5;

    let similar = if is_viable {
        state
            .github
            .search_similar_issues(&assessment.suggested_title)
            .await
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    let proposal = PendingProposal {
        id: uuid::Uuid::new_v4().to_string(),
        kind: assessment.proposal_kind(),
        requester_id: requester_id.to_string(),
        channel_id: channel_id.to_string(),
        title: truncate_chars(&assessment.suggested_title, 180),
        summary: truncate_chars(&assessment.summary, 400),
        body: truncate_chars(&assessment.markdown_body, 3200),
        labels: assessment.labels.into_iter().take(6).collect(),
        file_path: assessment.target_file,
        file_content: assessment.proposed_file_patch,
        viability_reason: truncate_chars(&assessment.reason, 400),
        created_at: chrono::Utc::now().to_rfc3339(),
    };

    if is_viable {
        state.rag.save_proposal(&proposal)?;
    }

    Ok((is_viable, proposal, similar))
}

pub fn render_proposal_embed(
    proposal: &PendingProposal,
    similar: &[crate::github::ExistingIssue],
    github_configured: bool,
    repo_slug: &str,
    is_pt: bool,
) -> CreateEmbed {
    let kind_label = match (proposal.kind.clone(), is_pt) {
        (ProposalKind::Issue, true) => "Proposta de Issue no GitHub",
        (ProposalKind::Issue, false) => "GitHub Issue Proposal",
        (ProposalKind::DraftPr, true) => "Proposta de Draft PR no GitHub",
        (ProposalKind::DraftPr, false) => "GitHub Draft PR Proposal",
    };

    let mut desc = if is_pt {
        format!(
            "**Título:** {}\n**Destino:** `{}`\n\n**Motivo:** {}\n\n**Prévia:**\n{}",
            proposal.title,
            repo_slug,
            proposal.viability_reason,
            truncate_chars(&proposal.body, 900)
        )
    } else {
        format!(
            "**Title:** {}\n**Target:** `{}`\n\n**Why it looks viable:** {}\n\n**Preview:**\n{}",
            proposal.title,
            repo_slug,
            proposal.viability_reason,
            truncate_chars(&proposal.body, 900)
        )
    };

    if !similar.is_empty() {
        let heading = if is_pt {
            "\n\n**Issues/PRs parecidos encontrados (confira antes de confirmar):**\n"
        } else {
            "\n\n**Similar existing issues/PRs found (check before confirming):**\n"
        };
        desc.push_str(heading);
        for item in similar.iter().take(3) {
            let tag = if item.is_pr { "PR" } else { "Issue" };
            desc.push_str(&format!(
                "- [{tag} #{} ({})](<{}>): {}\n",
                item.number,
                item.state,
                item.html_url,
                truncate_chars(&item.title, 70)
            ));
        }
    }

    if !github_configured {
        if is_pt {
            desc.push_str("\n\n-# `GITHUB_TOKEN` não configurado no bot — clique em **Abrir no GitHub** para enviar já preenchido com sua conta.");
        } else {
            desc.push_str("\n\n-# `GITHUB_TOKEN` is unset on the bot — click **Open on GitHub** to submit it pre-filled with your own account.");
        }
    }

    let footer_text = if is_pt {
        format!(
            "Proposta {} • Requer confirmação explícita do autor",
            &proposal.id[..8.min(proposal.id.len())]
        )
    } else {
        format!(
            "Proposal {} • Requires explicit requester confirmation",
            &proposal.id[..8.min(proposal.id.len())]
        )
    };

    CreateEmbed::new()
        .title(kind_label)
        .description(truncate_chars(&desc, 3800))
        .colour(Colour::from_rgb(255, 46, 99))
        .footer(CreateEmbedFooter::new(footer_text))
}

pub fn render_proposal_buttons(
    proposal: &PendingProposal,
    github_configured: bool,
    github: &GitHubClient,
    is_pt: bool,
) -> Vec<CreateActionRow> {
    let mut buttons = Vec::new();
    if github_configured {
        buttons.push(
            CreateButton::new(format!("gh_confirm_issue:{}", proposal.id))
                .label(if is_pt {
                    "Confirmar Issue"
                } else {
                    "Confirm Issue"
                })
                .style(ButtonStyle::Success),
        );
        buttons.push(
            CreateButton::new(format!("gh_confirm_pr:{}", proposal.id))
                .label(if is_pt {
                    "Confirmar Draft PR"
                } else {
                    "Confirm Draft PR"
                })
                .style(ButtonStyle::Primary),
        );
    } else {
        let url = github.build_prefilled_issue_url(
            &proposal.title,
            &proposal.body,
            &proposal.labels,
        );
        buttons.push(
            CreateButton::new_link(url).label(if is_pt {
                "Abrir no GitHub"
            } else {
                "Open on GitHub"
            }),
        );
    }

    buttons.push(
        CreateButton::new(format!("gh_edit:{}", proposal.id))
            .label(if is_pt { "Editar" } else { "Edit Details" })
            .style(ButtonStyle::Secondary),
    );
    buttons.push(
        CreateButton::new(format!("gh_cancel:{}", proposal.id))
            .label(if is_pt { "Cancelar" } else { "Cancel" })
            .style(ButtonStyle::Danger),
    );

    vec![CreateActionRow::Buttons(buttons)]
}

async fn handle_ask(ctx: &Context, cmd: &CommandInteraction, state: &BotState) -> Result<()> {
    let options = cmd.data.options();
    let question = get_str_opt(&options, "question").unwrap_or_default();
    let ephemeral = get_bool_opt(&options, "private").unwrap_or(false);

    cmd.create_response(
        &ctx.http,
        CreateInteractionResponse::Defer(
            CreateInteractionResponseMessage::new().ephemeral(ephemeral),
        ),
    )
    .await?;

    let result = run_support_agent(state, cmd.channel_id.get(), &question, None).await;
    let chunks = compose_discord_reply(&result.answer, &result.citations);

    let first = chunks
        .first()
        .cloned()
        .unwrap_or_else(|| "No response generated.".to_string());

    let mut edit = EditInteractionResponse::new().content(first);
    let is_issue_candidate = result.github_opportunity.is_some()
        || (result.tool_calls_used == 0 && looks_like_bug_or_feature_candidate(&question));

    let mut attached_proposal: Option<(PendingProposal, Vec<crate::github::ExistingIssue>)> = None;
    if is_issue_candidate {
        let preferred_kind = result.github_opportunity.as_ref().map(|o| o.kind.clone());
        let opp_summary = result
            .github_opportunity
            .as_ref()
            .map(|o| format!("{}\n\nSummary: {}\nReason: {}", question, o.summary, o.reason))
            .unwrap_or_else(|| question.clone());

        if let Ok((true, proposal, similar)) = build_proposal_from_text(
            state,
            &cmd.user.id.get().to_string(),
            &cmd.channel_id.get().to_string(),
            &opp_summary,
            &result.answer,
            preferred_kind,
        )
        .await
        {
            attached_proposal = Some((proposal, similar));
        }
    }

    let is_pt = detect_portuguese(&question);
    if chunks.len() == 1 {
        if let Some((ref proposal, ref similar)) = attached_proposal {
            edit = edit
                .embed(render_proposal_embed(
                    proposal,
                    similar,
                    state.github.is_configured(),
                    &state.github.repo_slug(),
                    is_pt,
                ))
                .components(render_proposal_buttons(
                    proposal,
                    state.github.is_configured(),
                    &state.github,
                    is_pt,
                ));
        }
    }

    cmd.edit_response(&ctx.http, edit).await?;

    for (idx, chunk) in chunks.iter().enumerate().skip(1) {
        let mut followup = CreateInteractionResponseFollowup::new()
            .content(chunk)
            .ephemeral(ephemeral);
        if idx + 1 == chunks.len() {
            if let Some((ref proposal, ref similar)) = attached_proposal {
                followup = followup
                    .embed(render_proposal_embed(
                        proposal,
                        similar,
                        state.github.is_configured(),
                        &state.github.repo_slug(),
                        is_pt,
                    ))
                    .components(render_proposal_buttons(
                        proposal,
                        state.github.is_configured(),
                        &state.github,
                        is_pt,
                    ));
            }
        }
        cmd.create_followup(&ctx.http, followup).await?;
    }

    Ok(())
}

async fn handle_search(ctx: &Context, cmd: &CommandInteraction, state: &BotState) -> Result<()> {
    let options = cmd.data.options();
    let query = get_str_opt(&options, "query").unwrap_or_default();
    let limit = get_int_opt(&options, "limit").unwrap_or(5).clamp(1, 10) as usize;

    cmd.create_response(
        &ctx.http,
        CreateInteractionResponse::Defer(CreateInteractionResponseMessage::new()),
    )
    .await?;

    let has_embeddings = state
        .rag
        .stats()
        .map(|s| s.embedded_chunks_count > 0)
        .unwrap_or(false);
    let query_vec = if has_embeddings && state.ai.embeddings_likely_available() {
        state
            .ai
            .embed_batch(std::slice::from_ref(&query))
            .await
            .ok()
            .and_then(|mut v| v.pop())
    } else {
        None
    };

    let chunks = state
        .rag
        .hybrid_search(&query, query_vec.as_deref(), limit)?;
    let embed = if chunks.is_empty() {
        CreateEmbed::new()
            .title("KŌMA Codebase Search")
            .description(format!("No indexed snippets matched `{query}`."))
            .colour(Colour::from_rgb(255, 200, 87))
    } else {
        let mut e = CreateEmbed::new()
            .title(format!(
                "KŌMA Codebase Search • `{}`",
                truncate_chars(&query, 60)
            ))
            .colour(Colour::from_rgb(62, 242, 176));
        for chunk in chunks.iter().take(limit) {
            let preview: String = chunk.content.lines().take(5).collect::<Vec<_>>().join("\n");
            let sym = chunk
                .symbol
                .as_deref()
                .map(|s| format!(" • `{s}`"))
                .unwrap_or_default();
            e = e.field(
                format!(
                    "`{}` (L{}-{}){}",
                    chunk.file_path, chunk.start_line, chunk.end_line, sym
                ),
                format!("```\n{}\n```", truncate_chars(&preview, 320)),
                false,
            );
        }
        e
    };

    cmd.edit_response(&ctx.http, EditInteractionResponse::new().embed(embed))
        .await?;
    Ok(())
}

async fn handle_suggest(ctx: &Context, cmd: &CommandInteraction, state: &BotState) -> Result<()> {
    let options = cmd.data.options();
    let description = get_str_opt(&options, "description").unwrap_or_default();
    let preferred = get_str_opt(&options, "type").map(|s| ProposalKind::from_str_lossy(&s));
    let is_pt = detect_portuguese(&description);

    cmd.create_response(
        &ctx.http,
        CreateInteractionResponse::Defer(CreateInteractionResponseMessage::new()),
    )
    .await?;

    let (viable, proposal, similar) = build_proposal_from_text(
        state,
        &cmd.user.id.get().to_string(),
        &cmd.channel_id.get().to_string(),
        &description,
        "",
        preferred,
    )
    .await?;

    if !viable {
        let embed = CreateEmbed::new()
            .title(if is_pt {
                "Proposta ainda não pronta para o GitHub"
            } else {
                "GitHub Proposal Not Submitted"
            })
            .description(if is_pt {
                format!(
                    "Após analisar no contexto do repositório **KŌMA Studio**, ainda faltam detalhes acionáveis para abrir no GitHub.\n\n**Motivo:** {}\n\n-# Dica: informe a versão do app, passos para reproduzir ou componente afetado e tente `/suggest` novamente.",
                    proposal.viability_reason
                )
            } else {
                format!(
                    "After reviewing this against KŌMA Studio's repository context, it doesn't look ready or actionable enough for GitHub yet.\n\n**Reason:** {}\n\n-# Tip: share your app version, reproduction steps, or affected component and try `/suggest` again.",
                    proposal.viability_reason
                )
            })
            .colour(Colour::from_rgb(255, 200, 87));
        cmd.edit_response(&ctx.http, EditInteractionResponse::new().embed(embed))
            .await?;
        return Ok(());
    }

    let embed = render_proposal_embed(
        &proposal,
        &similar,
        state.github.is_configured(),
        &state.github.repo_slug(),
        is_pt,
    );
    let buttons = render_proposal_buttons(
        &proposal,
        state.github.is_configured(),
        &state.github,
        is_pt,
    );
    cmd.edit_response(
        &ctx.http,
        EditInteractionResponse::new()
            .embed(embed)
            .components(buttons),
    )
    .await?;
    Ok(())
}

async fn handle_status(ctx: &Context, cmd: &CommandInteraction, state: &BotState) -> Result<()> {
    cmd.create_response(
        &ctx.http,
        CreateInteractionResponse::Defer(CreateInteractionResponseMessage::new()),
    )
    .await?;

    let health = state.ai.health_check().await;
    let stats = state.rag.stats()?;
    let mod_stats = state.moderator.stats();
    let uptime_secs = state.started_at.elapsed().as_secs();
    let snapshot = build_repo_snapshot(&state.config.repo_root);

    let ai_summary = if health.reachable {
        format!(
            "Online (`{}` • {} models)\nChat: `{}`\nTools: `{}` (max `{}` rounds) • Embed: `{}`",
            state.ai.base_url(),
            health.models_count,
            state.ai.chat_model(),
            state.config.ai_tools_enabled,
            state.config.ai_max_tool_rounds,
            state.ai.embed_model()
        )
    } else {
        format!(
            "Offline (`{}` • {})\nChat: `{}`\nTools: `{}` • Embed: `{}`",
            state.ai.base_url(),
            health.error.as_deref().unwrap_or("unreachable"),
            state.ai.chat_model(),
            state.config.ai_tools_enabled,
            state.ai.embed_model()
        )
    };

    let gh_status = if state.github.is_configured() {
        match state.github.check_auth().await {
            Ok(login) => format!("Connected as `@{login}` (Issues + Draft PRs)"),
            Err(err) => format!("Token error (`{}`)", truncate_chars(&err.to_string(), 60)),
        }
    } else {
        "Disabled (missing `GITHUB_TOKEN`, pre-filled link fallback active)".to_string()
    };

    let embed = CreateEmbed::new()
        .title(format!(
            "KŌMA Support Bot Status (Repo v{})",
            snapshot.current_version
        ))
        .colour(if health.reachable {
            Colour::from_rgb(62, 242, 176)
        } else {
            Colour::from_rgb(255, 200, 87)
        })
        .field("AI Engine", ai_summary, false)
        .field(
            "SQLite Hybrid RAG",
            format!(
                "Files: `{}` • Chunks: `{}` • Vector Embeddings: `{}`",
                stats.files_count, stats.chunks_count, stats.embedded_chunks_count
            ),
            false,
        )
        .field(
            "GitHub Integration",
            format!("Repo: `{}`\n{}", state.github.repo_slug(), gh_status),
            true,
        )
        .field(
            "Moderation & Uptime",
            format!(
                "Enabled: `{}` • Checked: `{}` • Uptime: `{}m {}s`",
                mod_stats.enabled,
                mod_stats.messages_checked,
                uptime_secs / 60,
                uptime_secs % 60
            ),
            true,
        );

    cmd.edit_response(&ctx.http, EditInteractionResponse::new().embed(embed))
        .await?;
    Ok(())
}

async fn handle_reindex(
    ctx: &Context,
    cmd: &CommandInteraction,
    state: &Arc<BotState>,
) -> Result<()> {
    if !is_staff_member(cmd, &state.config.staff_role_ids) {
        cmd.create_response(
            &ctx.http,
            CreateInteractionResponse::Message(
                CreateInteractionResponseMessage::new()
                    .ephemeral(true)
                    .content("Only configured staff members or server admins can run `/reindex`."),
            ),
        )
        .await?;
        return Ok(());
    }

    let force = get_bool_opt(&cmd.data.options(), "force").unwrap_or(false);
    cmd.create_response(
        &ctx.http,
        CreateInteractionResponse::Defer(CreateInteractionResponseMessage::new().ephemeral(true)),
    )
    .await?;

    let report = sync_repository(
        Arc::clone(&state.rag),
        Arc::clone(&state.ai),
        &state.config,
        force,
    )
    .await?;

    let msg = format!(
        "Repository RAG re-index finished:\n- Scanned: `{}` files\n- Updated: `{}` (`{}` chunks)\n- Unchanged skipped: `{}`\n- Removed stale: `{}`\n- Embeddings enabled: `{}`",
        report.scanned_files,
        report.updated_files,
        report.indexed_chunks,
        report.skipped_unchanged,
        report.removed_files,
        report.embeddings_enabled
    );
    cmd.edit_response(&ctx.http, EditInteractionResponse::new().content(msg))
        .await?;
    Ok(())
}

async fn handle_modstatus(ctx: &Context, cmd: &CommandInteraction, state: &BotState) -> Result<()> {
    if !is_staff_member(cmd, &state.config.staff_role_ids) {
        cmd.create_response(
            &ctx.http,
            CreateInteractionResponse::Message(
                CreateInteractionResponseMessage::new()
                    .ephemeral(true)
                    .content(
                        "Only configured staff members or server admins can run `/modstatus`.",
                    ),
            ),
        )
        .await?;
        return Ok(());
    }

    let s = state.moderator.stats();
    let embed = CreateEmbed::new()
        .title("Moderation Status")
        .description(format!(
            "Enabled: `{}`\nChecked messages: `{}`\nFlood actions: `{}`\nBlocked invites: `{}`\nPhishing blocks: `{}`\nMass-mention blocks: `{}`",
            s.enabled,
            s.messages_checked,
            s.flagged_flood,
            s.flagged_invites,
            s.flagged_phishing,
            s.flagged_mentions
        ))
        .colour(Colour::from_rgb(77, 201, 255));

    cmd.create_response(
        &ctx.http,
        CreateInteractionResponse::Message(
            CreateInteractionResponseMessage::new()
                .ephemeral(true)
                .embed(embed),
        ),
    )
    .await?;
    Ok(())
}

fn is_staff_member(cmd: &CommandInteraction, staff_role_ids: &[u64]) -> bool {
    let Some(member) = cmd.member.as_ref() else {
        return false;
    };
    if member
        .permissions
        .map(|p| p.administrator() || p.manage_messages())
        .unwrap_or(false)
    {
        return true;
    }
    member
        .roles
        .iter()
        .any(|r| staff_role_ids.contains(&r.get()))
}

fn get_str_opt(options: &[ResolvedOption<'_>], name: &str) -> Option<String> {
    options.iter().find_map(|opt| {
        if opt.name == name {
            if let ResolvedValue::String(s) = opt.value {
                return Some(s.to_string());
            }
        }
        None
    })
}

fn get_bool_opt(options: &[ResolvedOption<'_>], name: &str) -> Option<bool> {
    options.iter().find_map(|opt| {
        if opt.name == name {
            if let ResolvedValue::Boolean(b) = opt.value {
                return Some(b);
            }
        }
        None
    })
}

fn get_int_opt(options: &[ResolvedOption<'_>], name: &str) -> Option<i64> {
    options.iter().find_map(|opt| {
        if opt.name == name {
            if let ResolvedValue::Integer(v) = opt.value {
                return Some(v);
            }
        }
        None
    })
}
