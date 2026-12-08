use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context as _, Result};
use serenity::all::{
    ActionRowComponent, ButtonStyle, ChannelId, ComponentInteraction, Context, CreateActionRow,
    CreateAllowedMentions, CreateButton, CreateEmbed, CreateEmbedAuthor, CreateEmbedFooter,
    CreateInteractionResponse, CreateInteractionResponseMessage, CreateMessage, Http,
    ModalInteraction, RoleId, Timestamp,
};
use serenity::model::Colour;
use tracing::{error, info, warn};

use crate::discord::prompts::truncate_chars;
use crate::discord::BotState;
use crate::github::{GitHubRelease, ReleaseAsset};

const KOMA_CRIMSON: Colour = Colour::from_rgb(255, 46, 99);
const KOMA_GOLD: Colour = Colour::from_rgb(255, 200, 87);
const KOMA_TEAL: Colour = Colour::from_rgb(62, 242, 176);
const KOMA_BLUE: Colour = Colour::from_rgb(77, 201, 255);

const META_RELEASE_CHANNEL_ID: &str = "release_channel_id";
const META_RELEASE_PING_ROLE_ID: &str = "release_ping_role_id";
const META_RELEASE_INCLUDE_PRERELEASES: &str = "release_include_prereleases";
const META_RELEASE_WATCHER_SEEDED: &str = "release_watcher_seeded";

#[derive(Debug, Clone)]
pub enum ReleaseCheckOutcome {
    NoChannelConfigured,
    NoReleasesFound,
    SeededBaseline(String),
    AlreadyAnnounced(String),
    Announced {
        tag_name: String,
        channel_id: u64,
        message_id: u64,
    },
}

pub async fn effective_release_channel_id(state: &BotState) -> Option<u64> {
    if let Ok(Some(raw)) = state
        .rag
        .run_blocking(|store| store.get_meta(META_RELEASE_CHANNEL_ID))
        .await
    {
        if let Ok(id) = raw.trim().parse::<u64>() {
            if id > 0 {
                return Some(id);
            }
        }
    }
    state.config.release_channel_id
}

pub async fn effective_release_ping_role_id(state: &BotState) -> Option<u64> {
    if let Ok(Some(raw)) = state
        .rag
        .run_blocking(|store| store.get_meta(META_RELEASE_PING_ROLE_ID))
        .await
    {
        let trimmed = raw.trim();
        if trimmed == "0" || trimmed.eq_ignore_ascii_case("none") {
            return None;
        }
        if let Ok(id) = trimmed.parse::<u64>() {
            if id > 0 {
                return Some(id);
            }
        }
    }
    state.config.release_ping_role_id
}

pub async fn effective_include_prereleases(state: &BotState) -> bool {
    if let Ok(Some(raw)) = state
        .rag
        .run_blocking(|store| store.get_meta(META_RELEASE_INCLUDE_PRERELEASES))
        .await
    {
        match raw.trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" => return true,
            "false" | "0" | "no" => return false,
            _ => {}
        }
    }
    state.config.release_include_prereleases
}

pub async fn save_release_config(
    state: &BotState,
    channel_id: Option<u64>,
    ping_role_id: Option<Option<u64>>,
    include_prereleases: Option<bool>,
) -> Result<()> {
    state
        .rag
        .run_blocking(move |store| {
            if let Some(ch) = channel_id {
                store.set_meta(META_RELEASE_CHANNEL_ID, &ch.to_string())?;
            }
            if let Some(role_opt) = ping_role_id {
                let val = role_opt
                    .map(|id| id.to_string())
                    .unwrap_or_else(|| "0".to_string());
                store.set_meta(META_RELEASE_PING_ROLE_ID, &val)?;
            }
            if let Some(pre) = include_prereleases {
                store.set_meta(
                    META_RELEASE_INCLUDE_PRERELEASES,
                    if pre { "true" } else { "false" },
                )?;
            }
            Ok(())
        })
        .await
}

pub fn spawn_release_watcher(http: Arc<Http>, state: Arc<BotState>) {
    let interval_secs = state.config.release_check_interval_secs;
    if interval_secs == 0 {
        info!("Automatic GitHub release watcher disabled (RELEASE_CHECK_INTERVAL_SECS=0)");
        return;
    }
    if state
        .release_watcher_task_started
        .swap(true, Ordering::AcqRel)
    {
        return;
    }

    info!(
        "Starting automatic GitHub release watcher (interval={}s)",
        interval_secs
    );

    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(12)).await;
        loop {
            match check_and_announce_new_release(&http, &state).await {
                Ok(ReleaseCheckOutcome::Announced {
                    tag_name,
                    channel_id,
                    message_id,
                }) => {
                    info!(
                        "Auto-announced new release {} in channel {} (msg {})",
                        tag_name, channel_id, message_id
                    );
                }
                Ok(ReleaseCheckOutcome::SeededBaseline(tag)) => {
                    info!(
                        "Seeded release watcher baseline with {} (run /release post to announce it manually)",
                        tag
                    );
                }
                Ok(ReleaseCheckOutcome::NoChannelConfigured) => {
                    tracing::debug!("Release watcher skipped: no RELEASE_CHANNEL_ID configured");
                }
                Ok(ReleaseCheckOutcome::AlreadyAnnounced(_))
                | Ok(ReleaseCheckOutcome::NoReleasesFound) => {}
                Err(err) => {
                    warn!("Hourly GitHub release check failed: {err:#}");
                }
            }
            tokio::time::sleep(Duration::from_secs(interval_secs)).await;
        }
    });
}

pub async fn fetch_target_release(
    state: &BotState,
    include_prereleases: bool,
) -> Result<Option<GitHubRelease>> {
    if !include_prereleases {
        return state.github.fetch_latest_release().await;
    }
    let releases = state.github.fetch_releases(10).await?;
    Ok(releases.into_iter().find(|r| !r.draft))
}

pub async fn check_and_announce_new_release(
    http: &Http,
    state: &BotState,
) -> Result<ReleaseCheckOutcome> {
    let Some(channel_id) = effective_release_channel_id(state).await else {
        return Ok(ReleaseCheckOutcome::NoChannelConfigured);
    };

    let include_pre = effective_include_prereleases(state).await;
    let Some(release) = fetch_target_release(state, include_pre).await? else {
        return Ok(ReleaseCheckOutcome::NoReleasesFound);
    };

    let tag = release.tag_name.clone();
    let read_tag = tag.clone();
    let (is_announced, already_seeded, has_any_announced) = state
        .rag
        .run_blocking(move |store| {
            let announced = store.is_release_announced(&read_tag).unwrap_or(false);
            let seeded = store
                .get_meta(META_RELEASE_WATCHER_SEEDED)
                .ok()
                .flatten()
                .is_some();
            let any_announced = store.latest_announced_release().ok().flatten().is_some();
            Ok((announced, seeded, any_announced))
        })
        .await?;

    if is_announced {
        return Ok(ReleaseCheckOutcome::AlreadyAnnounced(tag));
    }

    if !already_seeded && !has_any_announced {
        let seed_tag = tag.clone();
        let release_id = release.id;
        state
            .rag
            .run_blocking(move |store| {
                store.set_meta(META_RELEASE_WATCHER_SEEDED, "1")?;
                store.record_announced_release(&seed_tag, Some(release_id), channel_id, None)
            })
            .await?;
        return Ok(ReleaseCheckOutcome::SeededBaseline(tag));
    }

    let ping_role = effective_release_ping_role_id(state).await;
    let msg_id =
        post_release_announcement(http, state, channel_id, &release, ping_role, None, None).await?;

    Ok(ReleaseCheckOutcome::Announced {
        tag_name: tag,
        channel_id,
        message_id: msg_id,
    })
}

pub async fn post_release_announcement(
    http: &Http,
    state: &BotState,
    channel_id: u64,
    release: &GitHubRelease,
    ping_role_id: Option<u64>,
    extra_note: Option<&str>,
    banner_url: Option<&str>,
) -> Result<u64> {
    let embed = build_release_embed(
        release,
        &state.github.repo_slug(),
        &state.github.repo_url(),
        extra_note,
        banner_url,
    );
    let components = build_release_components(release, &state.github.repo_url());

    let mut msg = CreateMessage::new().embed(embed).components(components);

    if let Some(role_id) = ping_role_id.filter(|&id| id > 0) {
        let label = if release.prerelease {
            "New pre-release available"
        } else {
            "New release available"
        };
        msg = msg
            .content(format!(
                "📣 <@&{role_id}> • **{label}:** `{}`",
                release.tag_name
            ))
            .allowed_mentions(CreateAllowedMentions::new().roles([RoleId::new(role_id)]));
    }

    let sent = ChannelId::new(channel_id)
        .send_message(http, msg)
        .await
        .with_context(|| format!("failed sending release announcement to channel {channel_id}"))?;

    if let Err(err) = sent.crosspost(http).await {
        tracing::debug!("crosspost skipped for channel {channel_id}: {err}");
    }

    let tag = release.tag_name.clone();
    let release_id = release.id;
    let message_id = sent.id.get();
    state
        .rag
        .run_blocking(move |store| {
            store.set_meta(META_RELEASE_WATCHER_SEEDED, "1")?;
            store.record_announced_release(
                &tag,
                Some(release_id),
                channel_id,
                Some(message_id),
            )
        })
        .await?;

    Ok(sent.id.get())
}

pub fn build_release_embed(
    release: &GitHubRelease,
    repo_slug: &str,
    repo_url: &str,
    extra_note: Option<&str>,
    banner_url: Option<&str>,
) -> CreateEmbed {
    let colour = if release.prerelease {
        KOMA_GOLD
    } else {
        KOMA_CRIMSON
    };

    let author_label = if release.prerelease {
        "KŌMA Studio • Pre-Release Channel"
    } else {
        "KŌMA Studio • Official Release"
    };

    let mut author = CreateEmbedAuthor::new(author_label).url(&release.html_url);
    if let Some(avatar) = release
        .author
        .as_ref()
        .and_then(|a| a.avatar_url.as_deref())
        .filter(|u| !u.is_empty())
    {
        author = author.icon_url(avatar);
    }

    let raw_name = release
        .name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty() && !n.eq_ignore_ascii_case(&release.tag_name));

    let title = match (release.prerelease, raw_name) {
        (true, Some(name)) => format!(
            "🧪 KŌMA Studio {} — {}",
            release.tag_name,
            truncate_chars(name, 140)
        ),
        (true, None) => format!("🧪 KŌMA Studio {} (Pre-Release)", release.tag_name),
        (false, Some(name)) => format!(
            "🚀 KŌMA Studio {} — {}",
            release.tag_name,
            truncate_chars(name, 140)
        ),
        (false, None) => format!("🚀 KŌMA Studio {} is Live!", release.tag_name),
    };

    let mut desc = String::new();
    if let Some(note) = extra_note.map(str::trim).filter(|n| !n.is_empty()) {
        desc.push_str(&format!(
            "> 💬 **Announcement Note:** {}\n\n",
            truncate_chars(note, 400)
        ));
    }

    let formatted_notes = format_release_notes(release.body.as_deref().unwrap_or(""));
    if formatted_notes.is_empty() {
        desc.push_str(&format!(
            "A new version of **KŌMA Studio** (`{}`) has been published on GitHub.\nClick **Full Changelog** below to inspect all commits and artifacts.",
            release.tag_name
        ));
    } else {
        desc.push_str(&formatted_notes);
    }

    let version_badge = if release.prerelease {
        format!("`{}`\n🟡 `Pre-Release`", release.tag_name)
    } else {
        format!("`{}`\n🟢 `Stable`", release.tag_name)
    };

    let published_ts = release
        .published_at
        .as_deref()
        .or(release.created_at.as_deref())
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok());

    let released_field = match published_ts {
        Some(dt) => {
            let unix = dt.timestamp();
            format!("<t:{unix}:D>\n<t:{unix}:R>")
        }
        None => "Just now".to_string(),
    };

    let platforms_summary = detect_platforms_summary(&release.assets);

    let mut embed = CreateEmbed::new()
        .author(author)
        .title(truncate_chars(&title, 250))
        .url(&release.html_url)
        .description(truncate_chars(&desc, 3200))
        .colour(colour)
        .field("🏷️ Version", version_badge, true)
        .field("📅 Published", released_field, true)
        .field("📦 Artifacts", platforms_summary, true);

    let featured = build_featured_downloads(&release.assets);
    if !featured.is_empty() {
        embed = embed.field("⬇️ Quick Downloads", featured, false);
    }

    if let Some(url) = banner_url
        .map(str::trim)
        .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
    {
        embed = embed.image(url);
    }

    let footer_text = format!(
        "KŌMA Studio • {repo_slug} • Auto-Updater & OTA Hot-Swap • {}",
        repo_url.trim_start_matches("https://")
    );
    embed = embed.footer(CreateEmbedFooter::new(footer_text));
    if let Some(dt) = published_ts {
        if let Ok(ts) = Timestamp::from_unix_timestamp(dt.timestamp()) {
            embed = embed.timestamp(ts);
        }
    }

    embed
}

pub fn build_release_components(release: &GitHubRelease, repo_url: &str) -> Vec<CreateActionRow> {
    let primary_download = pick_primary_download_url(release);
    let issues_url = format!("{}/issues/new/choose", repo_url.trim_end_matches('/'));
    let tag_safe = truncate_chars(&release.tag_name, 64);

    let mut row = vec![
        CreateButton::new_link(primary_download).label(format!(
            "⬇️ Download {}",
            truncate_chars(&release.tag_name, 20)
        )),
        CreateButton::new_link(&release.html_url).label("📜 Full Changelog"),
        CreateButton::new_link(issues_url).label("🐛 Report Bug"),
    ];

    if !release.assets.is_empty() {
        row.push(
            CreateButton::new(format!("rel_assets:{tag_safe}"))
                .label(format!("📦 All Files ({})", release.assets.len()))
                .style(ButtonStyle::Secondary),
        );
    }

    row.push(
        CreateButton::new(format!("rel_update:{tag_safe}"))
            .label("⚡ How to Update")
            .style(ButtonStyle::Secondary),
    );

    vec![CreateActionRow::Buttons(row)]
}

pub async fn handle_release_component(
    ctx: &Context,
    comp: &ComponentInteraction,
    state: Arc<BotState>,
) -> bool {
    let custom_id = comp.data.custom_id.as_str();
    if let Some(tag) = custom_id.strip_prefix("rel_update:") {
        let embed = CreateEmbed::new()
            .title(format!("⚡ Updating to KŌMA Studio {tag}"))
            .description(
                "Choose the update path that fits your installation:\n\n\
                **1. In-App Auto-Updater (Recommended)**\n\
                • Open **KŌMA Studio → Settings → Updates** (or wait for the startup banner).\n\
                • Click **Download & Install** — signed via Minisign and verified automatically.\n\n\
                **2. OTA UI Hot-Swap & Backend Overlay**\n\
                • Releases without native Rust/Tauri changes hot-swap the UI bundle (`koma-ui-*.tar.zst`) and Python overlay automatically on launch.\n\n\
                **3. Manual Installer**\n\
                • Download the installer for your OS from the **📦 All Files** button or the GitHub Release page and run it over your existing install (your projects & models are preserved)."
            )
            .colour(KOMA_TEAL)
            .footer(CreateEmbedFooter::new("KŌMA Studio • Signed Updates via Minisign"));

        let _ = comp
            .create_response(
                &ctx.http,
                CreateInteractionResponse::Message(
                    CreateInteractionResponseMessage::new()
                        .ephemeral(true)
                        .embed(embed),
                ),
            )
            .await;
        return true;
    }

    if let Some(tag) = custom_id.strip_prefix("rel_assets:") {
        let release_res = state.github.fetch_release_by_tag(tag).await;
        let embed = match release_res {
            Ok(Some(release)) => build_all_assets_embed(&release),
            Ok(None) => CreateEmbed::new()
                .title(format!("Release `{tag}` Not Found"))
                .description("This release may be a custom announcement without GitHub assets, or it was removed from GitHub.")
                .colour(KOMA_GOLD),
            Err(err) => CreateEmbed::new()
                .title("Could Not Fetch Release Assets")
                .description(format!("GitHub API error: `{err}`"))
                .colour(KOMA_CRIMSON),
        };

        let _ = comp
            .create_response(
                &ctx.http,
                CreateInteractionResponse::Message(
                    CreateInteractionResponseMessage::new()
                        .ephemeral(true)
                        .embed(embed),
                ),
            )
            .await;
        return true;
    }

    false
}

pub async fn handle_release_modal(
    ctx: &Context,
    modal: &ModalInteraction,
    state: Arc<BotState>,
) -> bool {
    let Some(rest) = modal.data.custom_id.strip_prefix("rel_create_modal:") else {
        return false;
    };

    let parts: Vec<&str> = rest.split(':').collect();
    if parts.len() < 4 {
        return false;
    }
    let channel_id = parts[0].parse::<u64>().unwrap_or(modal.channel_id.get());
    let ping_role_id = parts[1].parse::<u64>().ok().filter(|&id| id > 0);
    let prerelease = parts[2] == "1";
    let publish_github = parts[3] == "1";

    let mut tag = String::new();
    let mut title = String::new();
    let mut notes = String::new();
    let mut banner_url = String::new();

    for row in &modal.data.components {
        for component in &row.components {
            if let ActionRowComponent::InputText(input) = component {
                let val = input.value.as_deref().unwrap_or("").trim().to_string();
                match input.custom_id.as_str() {
                    "tag" => tag = val,
                    "title" => title = val,
                    "notes" => notes = val,
                    "banner_url" => banner_url = val,
                    _ => {}
                }
            }
        }
    }

    if tag.is_empty() {
        let _ = modal
            .create_response(
                &ctx.http,
                CreateInteractionResponse::Message(
                    CreateInteractionResponseMessage::new()
                        .ephemeral(true)
                        .content("Release tag cannot be empty."),
                ),
            )
            .await;
        return true;
    }

    if let Err(err) = modal
        .create_response(
            &ctx.http,
            CreateInteractionResponse::Defer(
                CreateInteractionResponseMessage::new().ephemeral(true),
            ),
        )
        .await
    {
        error!("failed deferring release modal: {err:#}");
        return true;
    }

    let release = if publish_github {
        let req = crate::github::CreateGitHubReleaseRequest {
            tag_name: &tag,
            target_commitish: Some(&state.config.github_base_branch),
            name: (!title.is_empty()).then_some(title.as_str()),
            body: (!notes.is_empty()).then_some(notes.as_str()),
            draft: false,
            prerelease,
            generate_release_notes: notes.is_empty(),
        };
        match state.github.create_release(&req).await {
            Ok(rel) => rel,
            Err(err) => {
                let _ = modal
                    .edit_response(
                        &ctx.http,
                        serenity::builder::EditInteractionResponse::new()
                            .content(format!("Failed creating GitHub release `{tag}`: `{err}`")),
                    )
                    .await;
                return true;
            }
        }
    } else {
        GitHubRelease {
            id: 0,
            tag_name: tag.clone(),
            name: (!title.is_empty()).then_some(title.clone()),
            body: (!notes.is_empty()).then_some(notes.clone()),
            html_url: format!("{}/releases/tag/{}", state.github.repo_url(), tag),
            draft: false,
            prerelease,
            published_at: Some(chrono::Utc::now().to_rfc3339()),
            created_at: None,
            author: None,
            assets: Vec::new(),
        }
    };

    let banner = (!banner_url.is_empty()).then_some(banner_url.as_str());
    match post_release_announcement(
        &ctx.http,
        &state,
        channel_id,
        &release,
        ping_role_id,
        None,
        banner,
    )
    .await
    {
        Ok(msg_id) => {
            let _ = modal
                .edit_response(
                    &ctx.http,
                    serenity::builder::EditInteractionResponse::new().embed(
                        CreateEmbed::new()
                            .title("✅ Release Announcement Published")
                            .description(format!(
                                "**Tag:** `{}`\n**Channel:** <#{}>\n**Message ID:** `{}`\n**GitHub Release:** {}",
                                release.tag_name,
                                channel_id,
                                msg_id,
                                if publish_github {
                                    format!("[Created on GitHub](<{}>)", release.html_url)
                                } else {
                                    "Discord-only announcement".to_string()
                                }
                            ))
                            .colour(KOMA_TEAL),
                    ),
                )
                .await;
        }
        Err(err) => {
            let _ = modal
                .edit_response(
                    &ctx.http,
                    serenity::builder::EditInteractionResponse::new()
                        .content(format!("Failed posting release announcement: `{err}`")),
                )
                .await;
        }
    }

    true
}

fn build_all_assets_embed(release: &GitHubRelease) -> CreateEmbed {
    let mut win = Vec::new();
    let mut mac = Vec::new();
    let mut linux = Vec::new();
    let mut ota = Vec::new();

    for asset in &release.assets {
        let lower = asset.name.to_ascii_lowercase();
        let line = format!(
            "• [{}](<{}>) — `{}`",
            asset.name,
            asset.browser_download_url,
            format_bytes(asset.size)
        );
        if lower.ends_with(".exe")
            || lower.ends_with(".msi")
            || lower.contains("windows")
            || lower.contains("win32")
        {
            win.push(line);
        } else if lower.ends_with(".dmg")
            || lower.contains("darwin")
            || lower.contains("macos")
            || lower.ends_with(".app.tar.gz")
        {
            mac.push(line);
        } else if lower.ends_with(".appimage")
            || lower.ends_with(".deb")
            || lower.ends_with(".rpm")
            || lower.contains("linux")
        {
            linux.push(line);
        } else if !lower.ends_with(".sig") && !lower.ends_with(".minisig") {
            ota.push(line);
        }
    }

    let mut embed = CreateEmbed::new()
        .title(format!("📦 All Downloads — {}", release.tag_name))
        .url(&release.html_url)
        .colour(KOMA_BLUE);

    if !win.is_empty() {
        embed = embed.field("🪟 Windows", truncate_chars(&win.join("\n"), 1000), false);
    }
    if !mac.is_empty() {
        embed = embed.field("🍎 macOS", truncate_chars(&mac.join("\n"), 1000), false);
    }
    if !linux.is_empty() {
        embed = embed.field("🐧 Linux", truncate_chars(&linux.join("\n"), 1000), false);
    }
    if !ota.is_empty() {
        embed = embed.field(
            "⚡ OTA / Manifests / Other",
            truncate_chars(&ota.join("\n"), 1000),
            false,
        );
    }

    embed
}

fn pick_primary_download_url(release: &GitHubRelease) -> String {
    release
        .assets
        .iter()
        .find(|a| {
            let l = a.name.to_ascii_lowercase();
            l.ends_with("-setup.exe") || l.ends_with(".exe") || l.ends_with(".msi")
        })
        .map(|a| a.browser_download_url.clone())
        .unwrap_or_else(|| release.html_url.clone())
}

fn build_featured_downloads(assets: &[ReleaseAsset]) -> String {
    if assets.is_empty() {
        return String::new();
    }
    let mut picked: Vec<String> = Vec::new();

    if let Some(win) = assets.iter().find(|a| {
        let l = a.name.to_ascii_lowercase();
        (l.ends_with(".exe") || l.ends_with(".msi")) && !l.ends_with(".sig")
    }) {
        picked.push(format!(
            "🪟 **Windows:** [{}](<{}>) (`{}`)",
            win.name,
            win.browser_download_url,
            format_bytes(win.size)
        ));
    }
    if let Some(mac) = assets.iter().find(|a| {
        let l = a.name.to_ascii_lowercase();
        l.ends_with(".dmg") && !l.ends_with(".sig")
    }) {
        picked.push(format!(
            "🍎 **macOS:** [{}](<{}>) (`{}`)",
            mac.name,
            mac.browser_download_url,
            format_bytes(mac.size)
        ));
    }
    if let Some(linux) = assets.iter().find(|a| {
        let l = a.name.to_ascii_lowercase();
        (l.ends_with(".appimage") || l.ends_with(".deb")) && !l.ends_with(".sig")
    }) {
        picked.push(format!(
            "🐧 **Linux:** [{}](<{}>) (`{}`)",
            linux.name,
            linux.browser_download_url,
            format_bytes(linux.size)
        ));
    }
    if let Some(ui) = assets.iter().find(|a| {
        let l = a.name.to_ascii_lowercase();
        l.starts_with("koma-ui-") && l.ends_with(".tar.zst")
    }) {
        picked.push(format!(
            "⚡ **UI Hot-Swap OTA:** [{}](<{}>) (`{}`)",
            ui.name,
            ui.browser_download_url,
            format_bytes(ui.size)
        ));
    }

    picked.join("\n")
}

pub fn detect_platforms_summary(assets: &[ReleaseAsset]) -> String {
    if assets.is_empty() {
        return "Announcement\n(GitHub tag)".to_string();
    }
    let mut badges = Vec::new();
    let has_win = assets.iter().any(|a| {
        let l = a.name.to_ascii_lowercase();
        l.ends_with(".exe") || l.ends_with(".msi")
    });
    let has_mac = assets.iter().any(|a| {
        let l = a.name.to_ascii_lowercase();
        l.ends_with(".dmg") || l.ends_with(".app.tar.gz")
    });
    let has_linux = assets.iter().any(|a| {
        let l = a.name.to_ascii_lowercase();
        l.ends_with(".appimage") || l.ends_with(".deb") || l.ends_with(".rpm")
    });
    let has_ota = assets.iter().any(|a| {
        let l = a.name.to_ascii_lowercase();
        l.starts_with("koma-ui-") || l.contains("overlay") || l == "latest.json"
    });

    if has_win {
        badges.push("🪟 Win");
    }
    if has_mac {
        badges.push("🍎 macOS");
    }
    if has_linux {
        badges.push("🐧 Linux");
    }
    if has_ota {
        badges.push("⚡ OTA");
    }

    if badges.is_empty() {
        format!("`{}` files", assets.len())
    } else {
        format!("{}\n`{}` total files", badges.join(" · "), assets.len())
    }
}

pub fn format_bytes(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;
    let b = bytes as f64;
    if b >= GB {
        format!("{:.2} GB", b / GB)
    } else if b >= MB {
        format!("{:.1} MB", b / MB)
    } else if b >= KB {
        format!("{:.0} KB", b / KB)
    } else {
        format!("{bytes} B")
    }
}

pub fn format_release_notes(raw: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut in_comment = false;
    let mut in_checksum_block = false;

    for raw_line in raw.lines() {
        let trimmed = raw_line.trim();
        if trimmed.contains("<!--") {
            in_comment = true;
        }
        if in_comment {
            if trimmed.contains("-->") {
                in_comment = false;
            }
            continue;
        }

        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("## sha256")
            || lower.starts_with("### sha256")
            || lower.starts_with("## checksum")
            || lower.starts_with("### checksum")
        {
            in_checksum_block = true;
            continue;
        }
        if in_checksum_block {
            if trimmed.starts_with('#') {
                in_checksum_block = false;
            } else {
                continue;
            }
        }

        if trimmed.is_empty() {
            if out.last().is_some_and(|l| !l.is_empty()) {
                out.push(String::new());
            }
            continue;
        }

        if trimmed.starts_with('#') {
            let heading = trimmed.trim_start_matches('#').trim();
            if heading.is_empty() {
                continue;
            }
            let h_lower = heading.to_ascii_lowercase();
            let icon = if h_lower.contains("fix") || h_lower.contains("bug") {
                "🐛"
            } else if h_lower.contains("sec") {
                "🔒"
            } else if h_lower.contains("perf") || h_lower.contains("speed") {
                "⚡"
            } else if h_lower.contains("add")
                || h_lower.contains("feat")
                || h_lower.contains("highlight")
                || h_lower.contains("new")
            {
                "✨"
            } else if h_lower.contains("break") {
                "⚠️"
            } else {
                "📦"
            };
            out.push(format!("{icon} **{heading}**"));
        } else if let Some(rest) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
        {
            out.push(format!("• {rest}"));
        } else {
            out.push(trimmed.to_string());
        }
    }

    let joined = out.join("\n").trim().to_string();
    if joined.chars().count() > 1900 {
        format!(
            "{}\n\n*…Read the complete changelog using the **📜 Full Changelog** button below.*",
            truncate_chars(&joined, 1820)
        )
    } else {
        joined
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_release_notes_cleanly_and_strips_checksums() {
        let raw = "<!-- auto-generated -->\n### Added\n- Fast batch cleaner\n- Dark Noir accents\n\n### Bug Fixes\n* Fixed memory leak\n\n### SHA256 Checksums\nabc123 file.exe\n";
        let formatted = format_release_notes(raw);
        assert!(formatted.contains("✨ **Added**"));
        assert!(formatted.contains("• Fast batch cleaner"));
        assert!(formatted.contains("🐛 **Bug Fixes**"));
        assert!(formatted.contains("• Fixed memory leak"));
        assert!(!formatted.contains("auto-generated"));
        assert!(!formatted.contains("abc123"));
    }

    #[test]
    fn formats_human_readable_byte_sizes() {
        assert_eq!(format_bytes(512), "512 B");
        assert_eq!(format_bytes(2048), "2 KB");
        assert_eq!(format_bytes(45 * 1024 * 1024), "45.0 MB");
    }

    #[test]
    fn detects_platform_badges_from_assets() {
        let assets = vec![
            ReleaseAsset {
                name: "koma-studio-setup.exe".into(),
                size: 100,
                browser_download_url: "https://example.com/a.exe".into(),
            },
            ReleaseAsset {
                name: "koma-ui-1.5.1.tar.zst".into(),
                size: 50,
                browser_download_url: "https://example.com/ui.tar.zst".into(),
            },
        ];
        let summary = detect_platforms_summary(&assets);
        assert!(summary.contains("🪟 Win"));
        assert!(summary.contains("⚡ OTA"));
        assert!(summary.contains("`2` total files"));
    }
}
