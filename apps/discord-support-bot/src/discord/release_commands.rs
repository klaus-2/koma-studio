use anyhow::Result;
use serenity::all::{
    ChannelType, CommandInteraction, CommandOptionType, Context, ResolvedOption, ResolvedValue,
};
use serenity::builder::{
    CreateActionRow, CreateCommand, CreateCommandOption, CreateEmbed, CreateInputText,
    CreateInteractionResponse, CreateInteractionResponseMessage, CreateModal,
    EditInteractionResponse,
};
use serenity::model::application::InputTextStyle;
use serenity::model::Colour;

use super::commands::{get_bool_opt, get_str_opt, is_staff_member};
use crate::discord::prompts::truncate_chars;
use crate::discord::releases::{
    check_and_announce_new_release, effective_include_prereleases, effective_release_channel_id,
    effective_release_ping_role_id, fetch_target_release, post_release_announcement,
    save_release_config, ReleaseCheckOutcome,
};
use crate::discord::BotState;
use crate::github::{CreateGitHubReleaseRequest, GitHubRelease};

pub fn register_release_command() -> CreateCommand {
    CreateCommand::new("release")
        .description("Create, post, and manage KŌMA Studio release announcements")
        .add_option(
            CreateCommandOption::new(
                CommandOptionType::SubCommand,
                "post",
                "[Staff] Post a rich announcement for an existing GitHub release",
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::String,
                    "tag",
                    "Release tag (e.g. v1.5.0); defaults to the latest GitHub release",
                )
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::Channel,
                    "channel",
                    "Target announcement channel (defaults to configured release channel)",
                )
                .channel_types(vec![ChannelType::Text, ChannelType::News])
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::Role,
                    "mention_role",
                    "Role to ping for this announcement",
                )
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::String,
                    "note",
                    "Optional highlighted staff note shown above the changelog",
                )
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::String,
                    "banner_url",
                    "Optional banner image URL for the release embed",
                )
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::Boolean,
                    "force",
                    "Post even if this tag was already announced before",
                )
                .required(false),
            ),
        )
        .add_option(
            CreateCommandOption::new(
                CommandOptionType::SubCommand,
                "create",
                "[Staff] Create and post a release announcement (optionally creating the GitHub Release)",
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::String,
                    "tag",
                    "Version tag (e.g. v1.5.1 or v1.6.0-beta.1)",
                )
                .required(true),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::String,
                    "title",
                    "Release headline (e.g. Faster OCR & Noir UI Polish)",
                )
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::String,
                    "notes",
                    "Markdown release notes (omit to open an interactive composer modal)",
                )
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::Boolean,
                    "prerelease",
                    "Mark as a Pre-Release / Beta (uses gold theme)",
                )
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::Boolean,
                    "publish_github",
                    "Also create and publish this release on GitHub first",
                )
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::Channel,
                    "channel",
                    "Target announcement channel (defaults to configured release channel)",
                )
                .channel_types(vec![ChannelType::Text, ChannelType::News])
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::Role,
                    "mention_role",
                    "Role to ping for this announcement",
                )
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::String,
                    "banner_url",
                    "Optional banner image URL for the release embed",
                )
                .required(false),
            ),
        )
        .add_option(CreateCommandOption::new(
            CommandOptionType::SubCommand,
            "check",
            "[Staff] Immediately check GitHub for a new release and announce if found",
        ))
        .add_option(
            CreateCommandOption::new(
                CommandOptionType::SubCommand,
                "config",
                "[Staff] Configure the automatic release announcement channel and ping role",
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::Channel,
                    "channel",
                    "Default channel where new releases are announced",
                )
                .channel_types(vec![ChannelType::Text, ChannelType::News])
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::Role,
                    "ping_role",
                    "Default role to ping when announcing new releases",
                )
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::Boolean,
                    "clear_ping_role",
                    "Clear the default release ping role",
                )
                .required(false),
            )
            .add_sub_option(
                CreateCommandOption::new(
                    CommandOptionType::Boolean,
                    "include_prereleases",
                    "Also auto-announce GitHub pre-releases / beta tags",
                )
                .required(false),
            ),
        )
        .add_option(CreateCommandOption::new(
            CommandOptionType::SubCommand,
            "status",
            "Show release watcher status, configured channel, and latest release info",
        ))
}

pub async fn handle_release(ctx: &Context, cmd: &CommandInteraction, state: &BotState) -> Result<()> {
    let options = cmd.data.options();
    let Some(sub) = options.first() else {
        return Ok(());
    };
    let sub_opts = match &sub.value {
        ResolvedValue::SubCommand(opts) => opts.as_slice(),
        _ => &[],
    };

    if sub.name == "status" {
        return handle_release_status(ctx, cmd, state).await;
    }

    if !is_staff_member(cmd, &state.config.staff_role_ids) {
        cmd.create_response(
            &ctx.http,
            CreateInteractionResponse::Message(
                CreateInteractionResponseMessage::new()
                    .ephemeral(true)
                    .content("Only configured staff members or server admins can manage releases."),
            ),
        )
        .await?;
        return Ok(());
    }

    match sub.name {
        "post" => handle_release_post(ctx, cmd, state, sub_opts).await,
        "create" => handle_release_create(ctx, cmd, state, sub_opts).await,
        "check" => handle_release_check(ctx, cmd, state).await,
        "config" => handle_release_config(ctx, cmd, state, sub_opts).await,
        _ => Ok(()),
    }
}

fn get_channel_opt(options: &[ResolvedOption<'_>], name: &str) -> Option<u64> {
    options.iter().find_map(|opt| {
        if opt.name == name {
            if let ResolvedValue::Channel(ch) = opt.value {
                return Some(ch.id.get());
            }
        }
        None
    })
}

fn get_role_opt(options: &[ResolvedOption<'_>], name: &str) -> Option<u64> {
    options.iter().find_map(|opt| {
        if opt.name == name {
            if let ResolvedValue::Role(role) = opt.value {
                return Some(role.id.get());
            }
        }
        None
    })
}

async fn handle_release_post(
    ctx: &Context,
    cmd: &CommandInteraction,
    state: &BotState,
    opts: &[ResolvedOption<'_>],
) -> Result<()> {
    let tag_opt = get_str_opt(opts, "tag");
    let channel_id = match get_channel_opt(opts, "channel") {
        Some(id) => id,
        None => effective_release_channel_id(state)
            .await
            .unwrap_or_else(|| cmd.channel_id.get()),
    };
    let ping_role_id = match get_role_opt(opts, "mention_role") {
        Some(id) => Some(id),
        None => effective_release_ping_role_id(state).await,
    };
    let note = get_str_opt(opts, "note");
    let banner_url = get_str_opt(opts, "banner_url");
    let force = get_bool_opt(opts, "force").unwrap_or(false);

    cmd.create_response(
        &ctx.http,
        CreateInteractionResponse::Defer(CreateInteractionResponseMessage::new().ephemeral(true)),
    )
    .await?;

    let release = if let Some(ref tag) = tag_opt {
        state.github.fetch_release_by_tag(tag).await?
    } else {
        fetch_target_release(state, effective_include_prereleases(state).await).await?
    };

    let Some(release) = release else {
        let label = tag_opt.as_deref().unwrap_or("latest");
        cmd.edit_response(
            &ctx.http,
            EditInteractionResponse::new().content(format!(
                "No GitHub release found for `{label}` in `{}`.",
                state.github.repo_slug()
            )),
        )
        .await?;
        return Ok(());
    };

    let already_announced = {
        let tag = release.tag_name.clone();
        state
            .rag
            .run_blocking(move |store| store.is_release_announced(&tag))
            .await
            .unwrap_or(false)
    };
    if !force && already_announced {
        cmd.edit_response(
            &ctx.http,
            EditInteractionResponse::new().content(format!(
                "Release `{}` was already announced. Pass `force:true` to post it again.",
                release.tag_name
            )),
        )
        .await?;
        return Ok(());
    }

    let msg_id = post_release_announcement(
        &ctx.http,
        state,
        channel_id,
        &release,
        ping_role_id,
        note.as_deref(),
        banner_url.as_deref(),
    )
    .await?;

    cmd.edit_response(
        &ctx.http,
        EditInteractionResponse::new().embed(
            CreateEmbed::new()
                .title("🚀 Release Announced")
                .description(format!(
                    "**Version:** `{}`\n**Channel:** <#{}>\n**Message ID:** `{}`\n**GitHub:** [View Release](<{}>)",
                    release.tag_name, channel_id, msg_id, release.html_url
                ))
                .colour(Colour::from_rgb(62, 242, 176)),
        ),
    )
    .await?;
    Ok(())
}

async fn handle_release_create(
    ctx: &Context,
    cmd: &CommandInteraction,
    state: &BotState,
    opts: &[ResolvedOption<'_>],
) -> Result<()> {
    let tag = get_str_opt(opts, "tag").unwrap_or_default();
    let title = get_str_opt(opts, "title");
    let notes = get_str_opt(opts, "notes");
    let prerelease = get_bool_opt(opts, "prerelease")
        .unwrap_or_else(|| tag.to_ascii_lowercase().contains("beta") || tag.to_ascii_lowercase().contains("rc"));
    let publish_github = get_bool_opt(opts, "publish_github").unwrap_or(false);
    let channel_id = match get_channel_opt(opts, "channel") {
        Some(id) => id,
        None => effective_release_channel_id(state)
            .await
            .unwrap_or_else(|| cmd.channel_id.get()),
    };
    let ping_role_id = match get_role_opt(opts, "mention_role") {
        Some(id) => Some(id),
        None => effective_release_ping_role_id(state).await,
    };
    let banner_url = get_str_opt(opts, "banner_url");

    if notes.is_none() && !publish_github {
        let modal_id = format!(
            "rel_create_modal:{channel_id}:{}:{}:{}",
            ping_role_id.unwrap_or(0),
            u8::from(prerelease),
            u8::from(publish_github),
        );
        let tag_input = CreateInputText::new(InputTextStyle::Short, "Release Tag", "tag")
            .value(&tag)
            .required(true)
            .max_length(64)
            .placeholder("v1.5.1");

        let mut title_input = CreateInputText::new(InputTextStyle::Short, "Release Headline", "title")
            .required(false)
            .max_length(140)
            .placeholder("Faster OCR, Noir UI Polish & Security Hardening");
        if let Some(ref t) = title {
            title_input = title_input.value(t);
        }

        let notes_input = CreateInputText::new(
            InputTextStyle::Paragraph,
            "Release Notes (Markdown)",
            "notes",
        )
        .required(true)
        .max_length(3500)
        .placeholder("### Added\n- New feature...\n\n### Bug Fixes\n- Fixed issue...");

        let mut banner_input = CreateInputText::new(
            InputTextStyle::Short,
            "Banner Image URL (optional)",
            "banner_url",
        )
        .required(false)
        .max_length(300)
        .placeholder("https://...");
        if let Some(ref b) = banner_url {
            banner_input = banner_input.value(b);
        }

        let modal = CreateModal::new(modal_id, format!("Create Release {tag}")).components(vec![
            CreateActionRow::InputText(tag_input),
            CreateActionRow::InputText(title_input),
            CreateActionRow::InputText(notes_input),
            CreateActionRow::InputText(banner_input),
        ]);
        cmd.create_response(&ctx.http, CreateInteractionResponse::Modal(modal))
            .await?;
        return Ok(());
    }

    cmd.create_response(
        &ctx.http,
        CreateInteractionResponse::Defer(CreateInteractionResponseMessage::new().ephemeral(true)),
    )
    .await?;

    let release = if publish_github {
        let req = CreateGitHubReleaseRequest {
            tag_name: &tag,
            target_commitish: Some(&state.config.github_base_branch),
            name: title.as_deref(),
            body: notes.as_deref(),
            draft: false,
            prerelease,
            generate_release_notes: notes.is_none(),
        };
        state.github.create_release(&req).await?
    } else {
        GitHubRelease {
            id: 0,
            tag_name: tag.clone(),
            name: title,
            body: notes,
            html_url: format!("{}/releases/tag/{}", state.github.repo_url(), tag),
            draft: false,
            prerelease,
            published_at: Some(chrono::Utc::now().to_rfc3339()),
            created_at: None,
            author: None,
            assets: Vec::new(),
        }
    };

    let msg_id = post_release_announcement(
        &ctx.http,
        state,
        channel_id,
        &release,
        ping_role_id,
        None,
        banner_url.as_deref(),
    )
    .await?;

    cmd.edit_response(
        &ctx.http,
        EditInteractionResponse::new().embed(
            CreateEmbed::new()
                .title("✅ Release Created & Announced")
                .description(format!(
                    "**Tag:** `{}`\n**Channel:** <#{}>\n**Message ID:** `{}`\n**GitHub:** {}",
                    release.tag_name,
                    channel_id,
                    msg_id,
                    if publish_github {
                        format!("[Published on GitHub](<{}>)", release.html_url)
                    } else {
                        "Discord-only announcement".to_string()
                    }
                ))
                .colour(Colour::from_rgb(62, 242, 176)),
        ),
    )
    .await?;
    Ok(())
}

async fn handle_release_check(
    ctx: &Context,
    cmd: &CommandInteraction,
    state: &BotState,
) -> Result<()> {
    cmd.create_response(
        &ctx.http,
        CreateInteractionResponse::Defer(CreateInteractionResponseMessage::new().ephemeral(true)),
    )
    .await?;

    let embed = match check_and_announce_new_release(&ctx.http, state).await? {
        ReleaseCheckOutcome::NoChannelConfigured => CreateEmbed::new()
            .title("No Release Channel Configured")
            .description("Set a release channel first using `/release config channel:#releases` or `RELEASE_CHANNEL_ID`.")
            .colour(Colour::from_rgb(255, 200, 87)),
        ReleaseCheckOutcome::NoReleasesFound => CreateEmbed::new()
            .title("No Releases Found")
            .description(format!("No published releases found on `{}`.", state.github.repo_slug()))
            .colour(Colour::from_rgb(255, 200, 87)),
        ReleaseCheckOutcome::SeededBaseline(tag) => CreateEmbed::new()
            .title("Baseline Seeded")
            .description(format!("Recorded `{tag}` as the initial watcher baseline. Future releases will auto-post; run `/release post` to announce `{tag}` now."))
            .colour(Colour::from_rgb(77, 201, 255)),
        ReleaseCheckOutcome::AlreadyAnnounced(tag) => CreateEmbed::new()
            .title("Up to Date")
            .description(format!("Latest release `{tag}` has already been announced."))
            .colour(Colour::from_rgb(77, 201, 255)),
        ReleaseCheckOutcome::Announced {
            tag_name,
            channel_id,
            message_id,
        } => CreateEmbed::new()
            .title("🚀 New Release Announced!")
            .description(format!(
                "**Tag:** `{tag_name}`\n**Channel:** <#{channel_id}>\n**Message ID:** `{message_id}`"
            ))
            .colour(Colour::from_rgb(62, 242, 176)),
    };

    cmd.edit_response(&ctx.http, EditInteractionResponse::new().embed(embed))
        .await?;
    Ok(())
}

async fn handle_release_config(
    ctx: &Context,
    cmd: &CommandInteraction,
    state: &BotState,
    opts: &[ResolvedOption<'_>],
) -> Result<()> {
    let channel_id = get_channel_opt(opts, "channel");
    let ping_role = get_role_opt(opts, "ping_role");
    let clear_ping = get_bool_opt(opts, "clear_ping_role").unwrap_or(false);
    let include_pre = get_bool_opt(opts, "include_prereleases");

    let role_update = if clear_ping {
        Some(None)
    } else {
        ping_role.map(Some)
    };

    save_release_config(state, channel_id, role_update, include_pre).await?;

    let eff_ch = effective_release_channel_id(state)
        .await
        .map(|id| format!("<#{id}> (`{id}`)"))
        .unwrap_or_else(|| "Not set".to_string());
    let eff_role = effective_release_ping_role_id(state)
        .await
        .map(|id| format!("<@&{id}> (`{id}`)"))
        .unwrap_or_else(|| "None".to_string());
    let eff_pre = effective_include_prereleases(state).await;

    let embed = CreateEmbed::new()
        .title("⚙️ Release Watcher Configuration Saved")
        .description(format!(
            "**Release Channel:** {eff_ch}\n**Ping Role:** {eff_role}\n**Include Pre-Releases:** `{eff_pre}`\n**Poll Interval:** `{}s`",
            state.config.release_check_interval_secs
        ))
        .colour(Colour::from_rgb(62, 242, 176));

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

async fn handle_release_status(
    ctx: &Context,
    cmd: &CommandInteraction,
    state: &BotState,
) -> Result<()> {
    cmd.create_response(
        &ctx.http,
        CreateInteractionResponse::Defer(CreateInteractionResponseMessage::new().ephemeral(true)),
    )
    .await?;

    let eff_ch = effective_release_channel_id(state)
        .await
        .map(|id| format!("<#{id}>"))
        .unwrap_or_else(|| "Not configured".to_string());
    let eff_role = effective_release_ping_role_id(state)
        .await
        .map(|id| format!("<@&{id}>"))
        .unwrap_or_else(|| "None".to_string());
    let eff_pre = effective_include_prereleases(state).await;
    let last_announced = state
        .rag
        .run_blocking(|store| store.latest_announced_release())
        .await
        .ok()
        .flatten()
        .map(|(tag, at)| format!("`{tag}` ({at})"))
        .unwrap_or_else(|| "None yet".to_string());

    let latest_gh = match fetch_target_release(state, eff_pre).await {
        Ok(Some(r)) => format!("[`{}`](<{}>)", r.tag_name, r.html_url),
        Ok(None) => "None".to_string(),
        Err(err) => format!("Error (`{}`)", truncate_chars(&err.to_string(), 50)),
    };

    let embed = CreateEmbed::new()
        .title("📦 KŌMA Release Watcher Status")
        .description(format!(
            "**Repository:** `{}`\n**Release Channel:** {eff_ch}\n**Ping Role:** {eff_role}\n**Check Interval:** `{}s`\n**Include Pre-Releases:** `{eff_pre}`\n**Latest GitHub Release:** {latest_gh}\n**Last Announced:** {last_announced}",
            state.github.repo_slug(),
            state.config.release_check_interval_secs
        ))
        .colour(Colour::from_rgb(77, 201, 255));

    cmd.edit_response(&ctx.http, EditInteractionResponse::new().embed(embed))
        .await?;
    Ok(())
}
