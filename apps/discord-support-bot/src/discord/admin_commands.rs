use std::sync::Arc;

use anyhow::Result;
use serenity::all::{CommandInteraction, Context};
use serenity::builder::{
    CreateEmbed, CreateInteractionResponse, CreateInteractionResponseMessage,
    EditInteractionResponse,
};
use serenity::model::Colour;

use crate::discord::commands::{get_bool_opt, is_staff_member};
use crate::discord::prompts::truncate_chars;
use crate::discord::releases::effective_release_channel_id;
use crate::discord::BotState;
use crate::rag::repo_tools::build_repo_snapshot_async;
use crate::rag::{sync_repository, SyncOutcome};

pub(super) async fn handle_status(
    ctx: &Context,
    cmd: &CommandInteraction,
    state: &BotState,
) -> Result<()> {
    cmd.create_response(
        &ctx.http,
        CreateInteractionResponse::Defer(CreateInteractionResponseMessage::new()),
    )
    .await?;

    let health = state.ai.health_check().await;
    let stats = state.rag.run_blocking(|store| store.stats()).await?;
    let embed_sig = state
        .rag
        .run_blocking(|store| store.get_meta("embed_family_sig"))
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| "none".to_string());
    let decision_models = if state.config.ai_decisions_enabled {
        state
            .ai
            .list_decision_models()
            .await
            .map(|m| format!("{} models", m.iter().filter(|x| x.available).count()))
            .unwrap_or_else(|_| "unavailable".to_string())
    } else {
        "disabled".to_string()
    };
    let search_engines = if state.config.ai_search_enabled {
        state
            .ai
            .list_search_engines()
            .await
            .map(|e| {
                if e.is_empty() {
                    "none".to_string()
                } else {
                    e.join(", ")
                }
            })
            .unwrap_or_else(|_| "unavailable".to_string())
    } else {
        "disabled".to_string()
    };
    let mod_stats = state.moderator.stats();
    let uptime_secs = state.started_at.elapsed().as_secs();
    let snapshot = build_repo_snapshot_async(state.config.repo_root.clone()).await?;

    let ai_summary = if health.reachable {
        format!(
            "Online (`{}` • {} models)\nChat: `{}` • Tools: `{}` (max `{}`)\nDecisions (`/v1/decisions`): `{}`",
            state.ai.base_url(),
            health.models_count,
            state.ai.chat_model(),
            state.config.ai_tools_enabled,
            state.config.ai_max_tool_rounds,
            decision_models
        )
    } else {
        format!(
            "Offline (`{}` • {})\nChat: `{}` • Decisions: `{}`",
            state.ai.base_url(),
            health.error.as_deref().unwrap_or("unreachable"),
            state.ai.chat_model(),
            decision_models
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
        .field("Chat & Decisions", ai_summary, false)
        .field(
            "SQLite Hybrid RAG & Embeddings",
            format!(
                "Files: `{}` • Chunks: `{}` • Vectors: `{}`\nEmbed Model: `{}` • Family: `{}`",
                stats.files_count,
                stats.chunks_count,
                stats.embedded_chunks_count,
                state.ai.embed_model(),
                embed_sig
            ),
            false,
        )
        .field(
            "Search & Speech APIs",
            format!(
                "Search (`/v1/search`): `{}`\nTTS (`/v1/audio/speech`): `{}` (voice: `{}`)",
                search_engines,
                state.config.ai_tts_enabled,
                state.ai.tts_voice()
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
        )
        .field(
            "UI Visual Atlas",
            {
                let atlas = state.ui_atlas.stats();
                if !atlas.enabled {
                    "Disabled (`UI_ATLAS_ENABLED=false`)".to_string()
                } else if atlas.loaded {
                    format!(
                        "Loaded (v{}) • Shots: `{}` • Guides: `{}` • Max/reply: `{}`",
                        atlas.version.as_deref().unwrap_or("?"),
                        atlas.shots_count,
                        atlas.guides_count,
                        state.ui_atlas.max_images()
                    )
                } else {
                    format!(
                        "Not generated yet (`{}` — run `bun run ui-atlas:capture`)",
                        atlas.dir_display
                    )
                }
            },
            false,
        )
        .field(
            "Release Watcher",
            {
                let ch = effective_release_channel_id(state)
                    .await
                    .map(|id| format!("<#{id}>"))
                    .unwrap_or_else(|| "unset".to_string());
                let last = state
                    .rag
                    .run_blocking(|store| store.latest_announced_release())
                    .await
                    .ok()
                    .flatten()
                    .map(|(tag, _)| format!("`{tag}`"))
                    .unwrap_or_else(|| "none".to_string());
                format!(
                    "Channel: {ch} • Interval: `{}s` • Last: {last}",
                    state.config.release_check_interval_secs
                )
            },
            false,
        );

    cmd.edit_response(&ctx.http, EditInteractionResponse::new().embed(embed))
        .await?;
    Ok(())
}

pub(super) async fn handle_reindex(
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

    let outcome = sync_repository(
        Arc::clone(&state.rag),
        Arc::clone(&state.ai),
        &state.config,
        force,
    )
    .await?;

    let atlas_stats = state.ui_atlas.reload_now();
    let msg = match outcome {
        SyncOutcome::Completed(report) => format!(
            "Repository RAG re-index finished:\n- Scanned: `{}` files\n- Updated: `{}` (`{}` chunks)\n- Unchanged skipped: `{}`\n- Removed stale: `{}`\n- Embeddings enabled: `{}`\n- UI Visual Atlas: `{}` shots, `{}` guides (loaded: `{}`)",
            report.scanned_files,
            report.updated_files,
            report.indexed_chunks,
            report.skipped_unchanged,
            report.removed_files,
            report.embeddings_enabled,
            atlas_stats.shots_count,
            atlas_stats.guides_count,
            atlas_stats.loaded
        ),
        SyncOutcome::AlreadyInProgress => {
            format!(
                "Repository RAG re-index was skipped: another sync is already in progress. UI Visual Atlas reloaded (`{}` shots, `{}` guides).",
                atlas_stats.shots_count, atlas_stats.guides_count
            )
        }
    };
    cmd.edit_response(&ctx.http, EditInteractionResponse::new().content(msg))
        .await?;
    Ok(())
}

pub(super) async fn handle_modstatus(
    ctx: &Context,
    cmd: &CommandInteraction,
    state: &BotState,
) -> Result<()> {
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
