use std::sync::Arc;

use anyhow::Result;
use serenity::all::{
    ButtonStyle, CommandInteraction, CommandOptionType, Context, ResolvedOption, ResolvedValue,
};
use serenity::builder::{
    CreateActionRow, CreateAttachment, CreateButton, CreateCommand, CreateCommandOption,
    CreateEmbed, CreateEmbedFooter, CreateInteractionResponse, CreateInteractionResponseFollowup,
    CreateInteractionResponseMessage, EditInteractionResponse,
};
use serenity::model::Colour;
use tracing::{error, warn};

use crate::ai::run_support_agent;
use crate::discord::admin_commands::{handle_modstatus, handle_reindex, handle_status};
use crate::discord::formatting::{compose_discord_reply, prepare_text_for_tts};
use crate::discord::prompts::truncate_chars;
use crate::discord::release_commands::{handle_release, register_release_command};
use crate::discord::BotState;
use crate::github::{evaluate_viability, GitHubClient};
use crate::rag::repo_tools::build_repo_snapshot_async;
use crate::rag::{PendingProposal, ProposalKind};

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
            )
            .add_option(
                CreateCommandOption::new(
                    CommandOptionType::Boolean,
                    "audio",
                    "Also attach a spoken audio reply via /v1/audio/speech",
                )
                .required(false),
            ),
        CreateCommand::new("speak")
            .description("Convert text into spoken audio via /v1/audio/speech")
            .add_option(
                CreateCommandOption::new(
                    CommandOptionType::String,
                    "text",
                    "Text to speak aloud",
                )
                .required(true),
            )
            .add_option(
                CreateCommandOption::new(
                    CommandOptionType::String,
                    "voice",
                    "Voice name (e.g. alloy, echo, fable, onyx, nova, shimmer)",
                )
                .required(false),
            )
            .add_option(
                CreateCommandOption::new(
                    CommandOptionType::Boolean,
                    "private",
                    "Send the audio ephemerally so only you can see it",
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
        register_release_command(),
    ]
}

pub async fn handle_slash_command(ctx: &Context, cmd: &CommandInteraction, state: Arc<BotState>) {
    let result = match cmd.data.name.as_str() {
        "ask" => handle_ask(ctx, cmd, &state).await,
        "speak" => handle_speak(ctx, cmd, &state).await,
        "search" => handle_search(ctx, cmd, &state).await,
        "suggest" => handle_suggest(ctx, cmd, &state).await,
        "status" => handle_status(ctx, cmd, &state).await,
        "reindex" => handle_reindex(ctx, cmd, &state).await,
        "modstatus" => handle_modstatus(ctx, cmd, &state).await,
        "release" => handle_release(ctx, cmd, &state).await,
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
        .run_blocking(|store| store.stats())
        .await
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

    let search_description = description.to_string();
    let search_vec = query_vec.clone();
    let chunks = state
        .rag
        .run_blocking(move |store| {
            store.hybrid_search(&search_description, search_vec.as_deref(), 6)
        })
        .await
        .unwrap_or_default();

    let snapshot = build_repo_snapshot_async(state.config.repo_root.clone()).await?;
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
        let proposal_to_save = proposal.clone();
        state
            .rag
            .run_blocking(move |store| store.save_proposal(&proposal_to_save))
            .await?;
    }

    Ok((is_viable, proposal, similar))
}

pub fn render_proposal_embed(
    proposal: &PendingProposal,
    similar: &[crate::github::ExistingIssue],
    github_configured: bool,
    repo_slug: &str,
) -> CreateEmbed {
    let kind_label = match proposal.kind {
        ProposalKind::Issue => "GitHub Issue Proposal",
        ProposalKind::DraftPr => "GitHub Draft PR Proposal",
    };

    let mut desc = format!(
        "**Title:** {}\n**Target:** `{}`\n\n**Why it looks viable:** {}\n\n**Preview:**\n{}",
        proposal.title,
        repo_slug,
        proposal.viability_reason,
        truncate_chars(&proposal.body, 900)
    );

    if let Some(path) = proposal
        .file_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
    {
        let safe_display = path.replace('`', "'");
        desc.push_str(&format!("\n\n**Proposed file:** `{safe_display}`"));
    }

    if !similar.is_empty() {
        desc.push_str("\n\n**Similar existing issues/PRs found (check before confirming):**\n");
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
        desc.push_str("\n\n-# `GITHUB_TOKEN` is unset on the bot — click **Open on GitHub** to submit it pre-filled with your own account.");
    }

    let confirmation_note = match proposal.kind {
        ProposalKind::DraftPr => "Draft PR confirmation is staff-only",
        ProposalKind::Issue => "Requires explicit requester confirmation",
    };
    let footer_text = format!(
        "Proposal {} • {confirmation_note}",
        &proposal.id[..8.min(proposal.id.len())]
    );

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
) -> Vec<CreateActionRow> {
    let mut buttons = Vec::new();
    if github_configured {
        buttons.push(
            CreateButton::new(format!("gh_confirm_issue:{}", proposal.id))
                .label("Confirm Issue")
                .style(ButtonStyle::Success),
        );
        buttons.push(
            CreateButton::new(format!("gh_confirm_pr:{}", proposal.id))
                .label("Confirm Draft PR (Staff)")
                .style(ButtonStyle::Primary),
        );
    } else {
        let url = github.build_prefilled_issue_url(
            &proposal.title,
            &proposal.body,
            &proposal.labels,
        );
        buttons.push(CreateButton::new_link(url).label("Open on GitHub"));
    }

    buttons.push(
        CreateButton::new(format!("gh_edit:{}", proposal.id))
            .label("Edit Details")
            .style(ButtonStyle::Secondary),
    );
    buttons.push(
        CreateButton::new(format!("gh_cancel:{}", proposal.id))
            .label("Cancel")
            .style(ButtonStyle::Danger),
    );

    vec![CreateActionRow::Buttons(buttons)]
}

async fn handle_ask(ctx: &Context, cmd: &CommandInteraction, state: &BotState) -> Result<()> {
    let options = cmd.data.options();
    let question = get_str_opt(&options, "question").unwrap_or_default();
    let ephemeral = get_bool_opt(&options, "private").unwrap_or(false);
    let want_audio = get_bool_opt(&options, "audio").unwrap_or(false);

    cmd.create_response(
        &ctx.http,
        CreateInteractionResponse::Defer(
            CreateInteractionResponseMessage::new().ephemeral(ephemeral),
        ),
    )
    .await?;

    let result = run_support_agent(state, cmd.channel_id.get(), &question, None).await;
    let chunks = compose_discord_reply(
        &result.answer,
        &result.citations,
        &result.web_sources,
        &result.ui_screenshots,
    );

    let first = chunks
        .first()
        .cloned()
        .unwrap_or_else(|| "No response generated.".to_string());

    let mut edit = EditInteractionResponse::new().content(first);
    let mut attached_proposal: Option<(PendingProposal, Vec<crate::github::ExistingIssue>)> = None;
    if let Some(ref opp) = result.github_opportunity {
        let opp_summary = format!("{}\n\nSummary: {}\nReason: {}", question, opp.summary, opp.reason);

        if let Ok((true, proposal, similar)) = build_proposal_from_text(
            state,
            &cmd.user.id.get().to_string(),
            &cmd.channel_id.get().to_string(),
            &opp_summary,
            &result.answer,
            Some(opp.kind.clone()),
        )
        .await
        {
            attached_proposal = Some((proposal, similar));
        }
    }

    let mut attachments: Vec<CreateAttachment> = result
        .ui_screenshots
        .iter()
        .enumerate()
        .map(|(idx, shot)| {
            CreateAttachment::bytes(
                shot.bytes.clone(),
                format!("{:02}-{}.png", idx + 1, shot.shot.id),
            )
            .description(truncate_chars(&shot.caption, 200))
        })
        .collect();

    if (want_audio || result.wants_audio)
        && state.config.ai_tts_enabled
        && state.ai.tts_likely_available()
    {
        let tts_text = prepare_text_for_tts(&result.answer, 1200);
        if !tts_text.is_empty() {
            match state.ai.text_to_speech(&tts_text, None, Some("mp3")).await {
                Ok(audio) => {
                    attachments.push(CreateAttachment::bytes(
                        audio.bytes,
                        format!("koma-reply.{}", audio.file_ext),
                    ));
                }
                Err(err) => warn!("TTS generation skipped on /ask: {err:#}"),
            }
        }
    }

    if chunks.len() == 1 {
        if let Some((ref proposal, ref similar)) = attached_proposal {
            edit = edit
                .embed(render_proposal_embed(
                    proposal,
                    similar,
                    state.github.is_configured(),
                    &state.github.repo_slug(),
                ))
                .components(render_proposal_buttons(
                    proposal,
                    state.github.is_configured(),
                    &state.github,
                ));
        }
        for att in attachments.drain(..) {
            edit = edit.new_attachment(att);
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
                    ))
                    .components(render_proposal_buttons(
                        proposal,
                        state.github.is_configured(),
                        &state.github,
                    ));
            }
            for att in attachments.drain(..) {
                followup = followup.add_file(att);
            }
        }
        cmd.create_followup(&ctx.http, followup).await?;
    }

    Ok(())
}

async fn handle_speak(ctx: &Context, cmd: &CommandInteraction, state: &BotState) -> Result<()> {
    let options = cmd.data.options();
    let text = get_str_opt(&options, "text").unwrap_or_default();
    let voice = get_str_opt(&options, "voice");
    let ephemeral = get_bool_opt(&options, "private").unwrap_or(false);

    if !state.config.ai_tts_enabled {
        cmd.create_response(
            &ctx.http,
            CreateInteractionResponse::Message(
                CreateInteractionResponseMessage::new()
                    .ephemeral(true)
                    .content("Text-to-Speech (`/v1/audio/speech`) is disabled (`AI_TTS_ENABLED=false`)."),
            ),
        )
        .await?;
        return Ok(());
    }

    cmd.create_response(
        &ctx.http,
        CreateInteractionResponse::Defer(
            CreateInteractionResponseMessage::new().ephemeral(ephemeral),
        ),
    )
    .await?;

    let clean = prepare_text_for_tts(&text, 1800);
    if clean.is_empty() {
        cmd.edit_response(
            &ctx.http,
            EditInteractionResponse::new().content("Provide non-empty text to synthesize."),
        )
        .await?;
        return Ok(());
    }

    match state
        .ai
        .text_to_speech(&clean, voice.as_deref(), Some("mp3"))
        .await
    {
        Ok(audio) => {
            let att = CreateAttachment::bytes(
                audio.bytes,
                format!("koma-speech.{}", audio.file_ext),
            );
            cmd.edit_response(
                &ctx.http,
                EditInteractionResponse::new()
                    .content(format!(
                        "-# Generated via `/v1/audio/speech` (voice: `{}`)",
                        voice.as_deref().unwrap_or(state.ai.tts_voice())
                    ))
                    .new_attachment(att),
            )
            .await?;
        }
        Err(err) => {
            cmd.edit_response(
                &ctx.http,
                EditInteractionResponse::new().content(format!(
                    "Could not generate audio via `/v1/audio/speech`: `{err}`"
                )),
            )
            .await?;
        }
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
        .run_blocking(|store| store.stats())
        .await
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

    let search_query = query.clone();
    let search_vec = query_vec.clone();
    let chunks = state
        .rag
        .run_blocking(move |store| store.hybrid_search(&search_query, search_vec.as_deref(), limit))
        .await?;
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
            .title("GitHub Proposal Not Submitted")
            .description(format!(
                "After reviewing this against KŌMA Studio's repository context, it doesn't look ready or actionable enough for GitHub yet.\n\n**Reason:** {}\n\n-# Tip: share your app version, reproduction steps, or affected component and try `/suggest` again.",
                proposal.viability_reason
            ))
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
    );
    let buttons = render_proposal_buttons(
        &proposal,
        state.github.is_configured(),
        &state.github,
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

pub(super) fn is_staff_member(cmd: &CommandInteraction, staff_role_ids: &[u64]) -> bool {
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

pub(super) fn get_str_opt(options: &[ResolvedOption<'_>], name: &str) -> Option<String> {
    options.iter().find_map(|opt| {
        if opt.name == name {
            if let ResolvedValue::String(s) = opt.value {
                return Some(s.to_string());
            }
        }
        None
    })
}

pub(super) fn get_bool_opt(options: &[ResolvedOption<'_>], name: &str) -> Option<bool> {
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
