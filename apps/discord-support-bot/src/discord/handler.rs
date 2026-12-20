use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use serenity::all::{
    ActivityData, AutoArchiveDuration, Channel, ChannelId, ChannelType, Command, Context,
    EventHandler, GetMessages, GuildChannel, GuildId, Interaction, Message, MessageType,
    OnlineStatus, Ready, UserId,
};
use serenity::async_trait;
use serenity::builder::{CreateAttachment, CreateEmbed, CreateMessage, CreateThread};
use serenity::model::Colour;
use tracing::{error, info, warn};

use crate::ai::{run_support_agent, ChatMessage};
use crate::discord::commands::{
    build_proposal_from_text, handle_component_interaction, handle_modal_interaction,
    handle_slash_command, register_commands_payload, render_proposal_buttons,
    render_proposal_embed,
};
use crate::discord::formatting::{compose_discord_reply, prepare_text_for_tts};
use crate::discord::prompts::{
    build_thread_title, should_open_support_thread, should_respond_to_message, truncate_chars,
    ThreadPolicy,
};
use crate::discord::releases::spawn_release_watcher;
use crate::discord::BotState;
use crate::moderation::ModAction;
use crate::rag::{sync_repository, SyncOutcome};

pub struct Handler {
    pub state: Arc<BotState>,
}

#[async_trait]
impl EventHandler for Handler {
    async fn ready(&self, ctx: Context, ready: Ready) {
        info!(
            "Discord bot connected as {} ({})",
            ready.user.name, ready.user.id
        );
        self.state.set_bot_user_id(ready.user.id.get());

        if let Some(first_status) = self.state.config.bot_statuses.first() {
            ctx.set_presence(
                Some(ActivityData::custom(first_status)),
                OnlineStatus::Online,
            );
        }

        if self.state.config.bot_statuses.len() > 1
            && self.state.config.bot_status_rotate_secs > 0
            && !self.state.status_task_started.swap(true, Ordering::AcqRel)
        {
            let statuses = self.state.config.bot_statuses.clone();
            let interval_secs = self.state.config.bot_status_rotate_secs;
            let shard = ctx.shard.clone();
            tokio::spawn(async move {
                let mut idx = 1usize;
                loop {
                    tokio::time::sleep(Duration::from_secs(interval_secs)).await;
                    let text = &statuses[idx % statuses.len()];
                    shard.set_presence(Some(ActivityData::custom(text)), OnlineStatus::Online);
                    idx = idx.wrapping_add(1);
                }
            });
        }

        let commands = register_commands_payload();
        if let Some(guild_id) = self.state.config.discord_guild_id {
            match GuildId::new(guild_id)
                .set_commands(&ctx.http, commands)
                .await
            {
                Ok(registered) => {
                    info!(
                        "Registered {} guild slash commands for guild {guild_id}",
                        registered.len()
                    );
                }
                Err(err) => {
                    error!("Failed registering guild slash commands for {guild_id}: {err:#}");
                }
            }
        } else {
            match Command::set_global_commands(&ctx.http, commands).await {
                Ok(registered) => {
                    info!("Registered {} global slash commands", registered.len());
                }
                Err(err) => {
                    error!("Failed registering global slash commands: {err:#}");
                }
            }
        }

        let rag = Arc::clone(&self.state.rag);
        if let Ok(pruned) = rag
            .run_blocking(|store| store.cleanup_expired_proposals(48))
            .await
        {
            if pruned > 0 {
                info!("Cleaned up {pruned} expired GitHub proposals");
            }
        }

        let sync_interval = self.state.config.rag_sync_interval_secs;
        if !self
            .state
            .rag_sync_task_started
            .swap(true, Ordering::AcqRel)
        {
            let state = Arc::clone(&self.state);
            tokio::spawn(async move {
                match sync_repository(
                    Arc::clone(&state.rag),
                    Arc::clone(&state.ai),
                    &state.config,
                    false,
                )
                .await
                {
                    Ok(SyncOutcome::Completed(_)) => {}
                    Ok(SyncOutcome::AlreadyInProgress) => {
                        info!("Initial RAG sync skipped: already in progress");
                    }
                    Err(err) => warn!("Initial background RAG sync reported error: {err:#}"),
                }

                if sync_interval == 0 {
                    return;
                }
                loop {
                    tokio::time::sleep(Duration::from_secs(sync_interval)).await;
                    match sync_repository(
                        Arc::clone(&state.rag),
                        Arc::clone(&state.ai),
                        &state.config,
                        false,
                    )
                    .await
                    {
                        Ok(SyncOutcome::Completed(_)) => {}
                        Ok(SyncOutcome::AlreadyInProgress) => {
                            info!("Periodic RAG sync skipped: already in progress");
                        }
                        Err(err) => warn!("Periodic background RAG sync reported error: {err:#}"),
                    }
                }
            });
        }

        spawn_release_watcher(Arc::clone(&ctx.http), Arc::clone(&self.state));
    }

    async fn thread_create(&self, ctx: Context, thread: GuildChannel) {
        let stored_bot_id = self.state.bot_user_id();
        let bot_id = if stored_bot_id != 0 {
            UserId::new(stored_bot_id)
        } else {
            ctx.cache.current_user().id
        };
        if thread.owner_id == Some(bot_id) {
            let thread_id = thread.id.get();
            let rag = Arc::clone(&self.state.rag);
            if let Err(err) = rag
                .run_blocking(move |store| store.register_thread(thread_id))
                .await
            {
                warn!(
                    "failed registering bot-owned thread {} on create: {err:#}",
                    thread.id
                );
            }
        }
    }

    async fn message(&self, ctx: Context, msg: Message) {
        if msg.author.bot {
            return;
        }
        if !matches!(msg.kind, MessageType::Regular | MessageType::InlineReply) {
            return;
        }

        let stored_bot_id = self.state.bot_user_id();
        let bot_id = if stored_bot_id != 0 {
            UserId::new(stored_bot_id)
        } else {
            ctx.cache.current_user().id
        };
        let is_staff = is_message_author_staff(&ctx, &msg, &self.state).await;

        if msg.guild_id.is_some() {
            let decision = self.state.moderator.evaluate_message(
                msg.author.id.get(),
                &msg.content,
                msg.mentions.len(),
                msg.mention_everyone,
                is_staff,
            );

            if decision.action == ModAction::WarnDelete {
                if let Err(err) = msg.delete(&ctx.http).await {
                    warn!("Moderation could not delete message {}: {err}", msg.id);
                }
                let warn_msg = format!(
                    "<@{}>, your message was removed (`{}`): {}",
                    msg.author.id.get(),
                    decision.rule,
                    decision.reason
                );
                let _ = msg.channel_id.say(&ctx.http, warn_msg).await;

                if let Some(log_ch) = self.state.config.mod_log_channel_id {
                    let embed = CreateEmbed::new()
                        .title("Auto-Moderation Action")
                        .description(format!(
                            "**User:** <@{}> (`{}`)\n**Channel:** <#{}>\n**Rule:** `{}`\n**Reason:** {}\n**Snippet:** ```\n{}\n```",
                            msg.author.id.get(),
                            msg.author.id.get(),
                            msg.channel_id.get(),
                            decision.rule,
                            decision.reason,
                            truncate_chars(&msg.content, 400)
                        ))
                        .colour(Colour::from_rgb(255, 46, 99));
                    let _ = ChannelId::new(log_ch)
                        .send_message(&ctx.http, CreateMessage::new().embed(embed))
                        .await;
                }
                return;
            }
        }

        let is_dm = msg.guild_id.is_none();
        let is_mentioned = is_bot_mentioned(&ctx, &msg, bot_id);
        let mentions_other_user_only = !is_mentioned
            && (msg.mentions.iter().any(|u| u.id != bot_id)
                || msg
                    .referenced_message
                    .as_ref()
                    .is_some_and(|r| r.author.id != bot_id && r.author.id != msg.author.id));
        let is_bot_thread = resolve_is_bot_thread(&ctx, &msg, bot_id, &self.state).await;

        if !should_respond_to_message(is_dm, is_mentioned, is_bot_thread, mentions_other_user_only) {
            return;
        }

        let mut cleaned = strip_bot_mentions(&ctx, &msg, bot_id);
        if cleaned.is_empty() {
            if !is_dm && !is_mentioned && is_bot_thread {
                if has_readable_text_attachment(&msg) {
                    cleaned = "Please inspect the attached file.".to_string();
                } else {
                    return;
                }
            } else {
                let _ = msg
                    .reply(
                        &ctx.http,
                        "Hi! How can I help with **KŌMA Studio**? Mention me (`@KŌMA`) with your question or use `/ask` and `/suggest`.\n-# Tip: include your KŌMA version and what happened for a faster, more accurate answer.",
                    )
                    .await;
                return;
            }
        }

        if is_bot_thread && self.state.recent_history(msg.channel_id.get()).await.is_empty() {
            hydrate_thread_history(&ctx, &msg, bot_id, &self.state).await;
        }

        if let Some(wait_secs) = self
            .state
            .check_and_record_cooldown(msg.author.id.get(), is_staff)
            .await
        {
            let _ = msg
                .reply(
                    &ctx.http,
                    format!("-# Please wait {wait_secs}s before sending another question."),
                )
                .await;
            return;
        }

        let extra_context = extract_message_extra_context(&msg).await;

        let typing = msg.channel_id.start_typing(&ctx.http);
        let result = run_support_agent(
            &self.state,
            msg.channel_id.get(),
            &cleaned,
            extra_context.as_deref(),
        )
        .await;
        drop(typing);

        let reply_chunks = compose_discord_reply(
            &result.answer,
            &result.citations,
            &result.web_sources,
            &result.ui_screenshots,
        );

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

        if result.wants_audio
            && self.state.config.ai_tts_enabled
            && self.state.ai.tts_likely_available()
        {
            let tts_text = prepare_text_for_tts(&result.answer, 1200);
            if !tts_text.is_empty() {
                match self
                    .state
                    .ai
                    .text_to_speech(&tts_text, None, Some("mp3"))
                    .await
                {
                    Ok(audio) => {
                        attachments.push(CreateAttachment::bytes(
                            audio.bytes,
                            format!("koma-reply.{}", audio.file_ext),
                        ));
                    }
                    Err(err) => warn!("TTS generation skipped on message: {err:#}"),
                }
            }
        }

        let is_issue_candidate = result.github_opportunity.is_some();

        let (is_guild_text_channel, already_in_thread) =
            resolve_channel_thread_state(&ctx, &msg, is_bot_thread).await;

        let open_thread = should_open_support_thread(
            is_guild_text_channel,
            already_in_thread,
            &cleaned,
            &result.answer,
            is_issue_candidate,
            ThreadPolicy {
                enabled: self.state.config.auto_threads_enabled,
                min_question_chars: self.state.config.thread_min_question_chars,
                min_answer_chars: self.state.config.thread_min_answer_chars,
            },
        );

        let target_channel = if open_thread {
            let title = build_thread_title(&cleaned);
            match msg
                .channel_id
                .create_thread_from_message(
                    &ctx.http,
                    msg.id,
                    CreateThread::new(title)
                        .kind(ChannelType::PublicThread)
                        .auto_archive_duration(AutoArchiveDuration::OneDay),
                )
                .await
            {
                Ok(thread) => {
                    let thread_id = thread.id.get();
                    let rag = Arc::clone(&self.state.rag);
                    if let Err(err) = rag
                        .run_blocking(move |store| store.register_thread(thread_id))
                        .await
                    {
                        warn!("failed registering support thread {}: {err:#}", thread.id);
                    }
                    self.state
                        .push_history(thread.id.get(), ChatMessage::user(cleaned.clone()))
                        .await;
                    self.state
                        .push_history(thread.id.get(), ChatMessage::assistant(result.answer.clone()))
                        .await;
                    for (idx, chunk) in reply_chunks.iter().enumerate() {
                        let mut m = CreateMessage::new().content(chunk);
                        if idx + 1 == reply_chunks.len() {
                            for att in attachments.drain(..) {
                                m = m.add_file(att);
                            }
                        }
                        if let Err(err) = thread.id.send_message(&ctx.http, m).await {
                            error!("failed sending support reply in new thread: {err:#}");
                            return;
                        }
                    }
                    thread.id
                }
                Err(err) => {
                    warn!("could not create support thread (falling back to reply): {err}");
                    if !send_reply_chunks(&ctx, &msg, &reply_chunks, attachments).await {
                        return;
                    }
                    msg.channel_id
                }
            }
        } else {
            if !send_reply_chunks(&ctx, &msg, &reply_chunks, attachments).await {
                return;
            }
            msg.channel_id
        };

        if is_issue_candidate {
            let preferred_kind = result.github_opportunity.as_ref().map(|o| o.kind.clone());
            let opp_summary = result
                .github_opportunity
                .as_ref()
                .map(|o| format!("{}\n\nSummary: {}\nReason: {}", cleaned, o.summary, o.reason))
                .unwrap_or_else(|| cleaned.clone());

            if let Ok((true, proposal, similar)) = build_proposal_from_text(
                &self.state,
                &msg.author.id.get().to_string(),
                &target_channel.get().to_string(),
                &opp_summary,
                &result.answer,
                preferred_kind,
            )
            .await
            {
                let embed = render_proposal_embed(
                    &proposal,
                    &similar,
                    self.state.github.is_configured(),
                    &self.state.github.repo_slug(),
                );
                let buttons = render_proposal_buttons(
                    &proposal,
                    self.state.github.is_configured(),
                    &self.state.github,
                );
                let prompt_line = format!(
                    "<@{}> This looks worth tracking on **{}** — would you like to confirm creating it below? *(Or use `/suggest` anytime.)*",
                    msg.author.id.get(),
                    self.state.github.repo_slug()
                );
                let _ = target_channel
                    .send_message(
                        &ctx.http,
                        CreateMessage::new()
                            .content(prompt_line)
                            .embed(embed)
                            .components(buttons),
                    )
                    .await;
            }
        }
    }

    async fn interaction_create(&self, ctx: Context, interaction: Interaction) {
        match interaction {
            Interaction::Command(cmd) => {
                handle_slash_command(&ctx, &cmd, Arc::clone(&self.state)).await;
            }
            Interaction::Component(comp) => {
                handle_component_interaction(&ctx, &comp, Arc::clone(&self.state)).await;
            }
            Interaction::Modal(modal) => {
                handle_modal_interaction(&ctx, &modal, Arc::clone(&self.state)).await;
            }
            _ => {}
        }
    }
}

async fn send_reply_chunks(
    ctx: &Context,
    msg: &Message,
    chunks: &[String],
    mut attachments: Vec<CreateAttachment>,
) -> bool {
    for (idx, chunk) in chunks.iter().enumerate() {
        let mut m = CreateMessage::new().content(chunk);
        if idx == 0 {
            m = m.reference_message(msg);
        }
        if idx + 1 == chunks.len() {
            for att in attachments.drain(..) {
                m = m.add_file(att);
            }
        }
        let res = msg.channel_id.send_message(&ctx.http, m).await;
        if let Err(err) = res {
            error!("failed sending support reply chunk {idx}: {err:#}");
            return false;
        }
    }
    true
}

async fn extract_message_extra_context(msg: &Message) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();

    if let Some(ref_msg) = msg.referenced_message.as_ref() {
        let ref_text = ref_msg.content.trim();
        if !ref_text.is_empty() {
            parts.push(format!(
                "Replied-to message from `{}`:\n{}",
                ref_msg.author.name,
                truncate_chars(ref_text, 1200)
            ));
        }
    }

    for att in msg.attachments.iter().take(2) {
        let name_lower = att.filename.to_ascii_lowercase();
        let is_text_like = name_lower.ends_with(".log")
            || name_lower.ends_with(".txt")
            || name_lower.ends_with(".json")
            || name_lower.ends_with(".md");
        if is_text_like && att.size > 0 && att.size <= 24 * 1024 {
            if let Ok(bytes) = att.download().await {
                if let Ok(text) = String::from_utf8(bytes) {
                    parts.push(format!(
                        "Attached file `{}`:\n```\n{}\n```",
                        att.filename,
                        truncate_chars(text.trim(), 2200)
                    ));
                }
            }
        }
    }

    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n\n"))
    }
}

fn is_bot_mentioned(ctx: &Context, msg: &Message, bot_id: UserId) -> bool {
    if msg.mentions.iter().any(|u| u.id == bot_id) {
        return true;
    }
    let raw_a = format!("<@{}>", bot_id.get());
    let raw_b = format!("<@!{}>", bot_id.get());
    if msg.content.contains(&raw_a) || msg.content.contains(&raw_b) {
        return true;
    }
    msg.guild_id.is_some_and(|gid| {
        !msg.mention_roles.is_empty()
            && ctx.cache.guild(gid).is_some_and(|guild| {
                msg.mention_roles.iter().any(|rid| {
                    guild
                        .roles
                        .get(rid)
                        .and_then(|role| role.tags.bot_id)
                        .is_some_and(|role_bot_id| role_bot_id == bot_id)
                })
            })
    })
}

fn strip_bot_mentions(ctx: &Context, msg: &Message, bot_id: UserId) -> String {
    let mut text = msg
        .content
        .replace(&format!("<@{}>", bot_id.get()), "")
        .replace(&format!("<@!{}>", bot_id.get()), "");

    if let Some(gid) = msg.guild_id {
        if let Some(guild) = ctx.cache.guild(gid) {
            for rid in &msg.mention_roles {
                if guild
                    .roles
                    .get(rid)
                    .and_then(|role| role.tags.bot_id)
                    .is_some_and(|role_bot_id| role_bot_id == bot_id)
                {
                    text = text.replace(&format!("<@&{}>", rid.get()), "");
                }
            }
        }
    }

    text.trim().to_string()
}

async fn resolve_channel_thread_state(
    ctx: &Context,
    msg: &Message,
    known_bot_thread: bool,
) -> (bool, bool) {
    if known_bot_thread {
        return (false, true);
    }
    let Some(_guild_id) = msg.guild_id else {
        return (false, false);
    };
    match msg.channel(&ctx.http).await {
        Ok(Channel::Guild(gc)) => {
            let is_thread = matches!(
                gc.kind,
                ChannelType::PublicThread | ChannelType::PrivateThread | ChannelType::NewsThread
            );
            (gc.kind == ChannelType::Text && !is_thread, is_thread)
        }
        _ => (false, false),
    }
}

fn has_readable_text_attachment(msg: &Message) -> bool {
    msg.attachments.iter().take(2).any(|att| {
        let name_lower = att.filename.to_ascii_lowercase();
        let is_text_like = name_lower.ends_with(".log")
            || name_lower.ends_with(".txt")
            || name_lower.ends_with(".json")
            || name_lower.ends_with(".md");
        is_text_like && att.size > 0 && att.size <= 24 * 1024
    })
}

async fn resolve_is_bot_thread(
    ctx: &Context,
    msg: &Message,
    bot_id: UserId,
    state: &BotState,
) -> bool {
    let Some(guild_id) = msg.guild_id else {
        return false;
    };
    let channel_id = msg.channel_id.get();
    if state
        .rag
        .run_blocking(move |store| store.is_bot_thread(channel_id))
        .await
        .unwrap_or(false)
    {
        return true;
    }

    enum CacheLookup {
        RegularChannel,
        ThreadOwned(bool),
        Unknown,
    }

    let lookup = ctx.cache.guild(guild_id).map_or(CacheLookup::Unknown, |guild| {
        if guild.channels.contains_key(&msg.channel_id) {
            CacheLookup::RegularChannel
        } else if let Some(thread) = guild.threads.iter().find(|t| t.id == msg.channel_id) {
            CacheLookup::ThreadOwned(thread.owner_id == Some(bot_id))
        } else {
            CacheLookup::Unknown
        }
    });

    match lookup {
        CacheLookup::RegularChannel => false,
        CacheLookup::ThreadOwned(true) => {
            let channel_id = msg.channel_id.get();
            let _ = state
                .rag
                .run_blocking(move |store| store.register_thread(channel_id))
                .await;
            true
        }
        CacheLookup::ThreadOwned(false) => false,
        CacheLookup::Unknown => match msg.channel_id.to_channel(&ctx.http).await {
            Ok(Channel::Guild(ch))
                if ch.thread_metadata.is_some() && ch.owner_id == Some(bot_id) =>
            {
                let channel_id = msg.channel_id.get();
                let _ = state
                    .rag
                    .run_blocking(move |store| store.register_thread(channel_id))
                    .await;
                true
            }
            _ => false,
        },
    }
}

async fn hydrate_thread_history(
    ctx: &Context,
    msg: &Message,
    bot_id: UserId,
    state: &BotState,
) {
    let Ok(mut recent) = msg
        .channel_id
        .messages(&ctx.http, GetMessages::new().before(msg.id).limit(6))
        .await
    else {
        return;
    };
    recent.reverse();
    for item in recent {
        let content = item.content.trim();
        if content.is_empty() {
            continue;
        }
        let chat_msg = if item.author.id == bot_id {
            ChatMessage::assistant(content.to_string())
        } else {
            ChatMessage::user(content.to_string())
        };
        state.push_history(msg.channel_id.get(), chat_msg).await;
    }
}

async fn is_message_author_staff(ctx: &Context, msg: &Message, state: &BotState) -> bool {
    let Some(guild_id) = msg.guild_id else {
        return false;
    };
    if let Ok(member) = guild_id.member(&ctx.http, msg.author.id).await {
        if member
            .roles
            .iter()
            .any(|r| state.config.staff_role_ids.contains(&r.get()))
        {
            return true;
        }
        if let Some(perms) = member.permissions {
            if perms.administrator() || perms.manage_messages() {
                return true;
            }
        }
    }
    false
}
