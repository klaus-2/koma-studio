use std::sync::Arc;

use serenity::all::{ComponentInteraction, Context, ModalInteraction};
use serenity::builder::{
    CreateActionRow, CreateEmbed, CreateInputText, CreateInteractionResponse,
    CreateInteractionResponseMessage, CreateModal, EditInteractionResponse,
};
use serenity::model::application::ActionRowComponent;
use serenity::model::application::InputTextStyle;
use serenity::model::Colour;
use tracing::{error, info};

use super::commands::{render_proposal_buttons, render_proposal_embed};
use crate::discord::prompts::truncate_chars;
use crate::discord::BotState;

pub async fn handle_component_interaction(
    ctx: &Context,
    comp: &ComponentInteraction,
    state: Arc<BotState>,
) {
    if crate::discord::releases::handle_release_component(ctx, comp, Arc::clone(&state)).await {
        return;
    }

    let custom_id = comp.data.custom_id.as_str();
    let Some((action, proposal_id)) = custom_id.split_once(':') else {
        return;
    };

    let Ok(Some(proposal)) = state.rag.get_proposal(proposal_id) else {
        let _ = comp
            .create_response(
                &ctx.http,
                CreateInteractionResponse::Message(
                    CreateInteractionResponseMessage::new()
                        .ephemeral(true)
                        .content(
                        "This GitHub proposal has already been processed, canceled, or expired.",
                    ),
                ),
            )
            .await;
        return;
    };

    let actor_id = comp.user.id.get().to_string();
    let is_staff = comp
        .member
        .as_ref()
        .map(|m| {
            m.roles
                .iter()
                .any(|r| state.config.staff_role_ids.contains(&r.get()))
                || m.permissions
                    .map(|p| p.manage_messages() || p.administrator())
                    .unwrap_or(false)
        })
        .unwrap_or(false);

    if actor_id != proposal.requester_id && !is_staff {
        let _ = comp
            .create_response(
                &ctx.http,
                CreateInteractionResponse::Message(
                    CreateInteractionResponseMessage::new()
                        .ephemeral(true)
                        .content("Only the user who initiated this proposal (or staff) can confirm, edit, or cancel it."),
                ),
            )
            .await;
        return;
    }

    match action {
        "gh_cancel" => {
            let _ = state.rag.delete_proposal(proposal_id);
            let _ = comp
                .create_response(
                    &ctx.http,
                    CreateInteractionResponse::UpdateMessage(
                        CreateInteractionResponseMessage::new()
                            .embed(
                                CreateEmbed::new()
                                    .title("Proposal Canceled")
                                    .description(format!(
                                        "Canceled by <@{}> without sending anything to GitHub.",
                                        comp.user.id.get()
                                    ))
                                    .colour(Colour::from_rgb(122, 128, 137)),
                            )
                            .components(Vec::new()),
                    ),
                )
                .await;
        }
        "gh_edit" => {
            let modal = CreateModal::new(
                format!("gh_edit_modal:{proposal_id}"),
                "Edit GitHub Proposal",
            )
            .components(vec![
                CreateActionRow::InputText(
                    CreateInputText::new(InputTextStyle::Short, "Title", "title")
                        .value(&proposal.title)
                        .required(true)
                        .max_length(180),
                ),
                CreateActionRow::InputText(
                    CreateInputText::new(
                        InputTextStyle::Paragraph,
                        "Description (Markdown)",
                        "body",
                    )
                    .value(truncate_chars(&proposal.body, 3000))
                    .required(true)
                    .max_length(3500),
                ),
            ]);
            if let Err(err) = comp
                .create_response(&ctx.http, CreateInteractionResponse::Modal(modal))
                .await
            {
                error!("failed opening GitHub proposal edit modal: {err:#}");
            }
        }
        "gh_confirm_issue" | "gh_confirm_pr" => {
            if let Err(err) = comp
                .create_response(&ctx.http, CreateInteractionResponse::Acknowledge)
                .await
            {
                error!("failed acknowledging confirmation click: {err:#}");
                return;
            }

            let body_with_attribution = format!(
                "{}\n\n---\n_Confirmed on Discord by user `{}` (`{}`)._",
                proposal.body, comp.user.name, comp.user.id
            );

            let outcome = if action == "gh_confirm_pr" {
                state
                    .github
                    .create_draft_pr(
                        &proposal.id,
                        &proposal.title,
                        &body_with_attribution,
                        proposal.file_path.as_deref(),
                        proposal.file_content.as_deref(),
                    )
                    .await
            } else {
                state
                    .github
                    .create_issue(&proposal.title, &body_with_attribution, &proposal.labels)
                    .await
            };

            match outcome {
                Ok(created) => {
                    let _ = state.rag.delete_proposal(proposal_id);
                    info!(
                        "published GitHub item #{} via confirmation: {}",
                        created.number, created.html_url
                    );
                    let heading = if action == "gh_confirm_pr" {
                        format!("Draft PR #{} Created", created.number)
                    } else {
                        format!("Issue #{} Created", created.number)
                    };
                    let mut details = format!(
                        "**Title:** {}\n**URL:** {}\nConfirmed by <@{}>.",
                        proposal.title,
                        created.html_url,
                        comp.user.id.get()
                    );
                    if let Some(branch) = created.branch_name {
                        details.push_str(&format!("\n**Branch:** `{branch}`"));
                    }
                    let _ = comp
                        .edit_response(
                            &ctx.http,
                            EditInteractionResponse::new()
                                .embed(
                                    CreateEmbed::new()
                                        .title(heading)
                                        .description(details)
                                        .colour(Colour::from_rgb(62, 242, 176)),
                                )
                                .components(Vec::new()),
                        )
                        .await;
                }
                Err(err) => {
                    error!("GitHub submission error: {err:#}");
                    let _ = comp
                        .edit_response(
                            &ctx.http,
                            EditInteractionResponse::new().embed(
                                CreateEmbed::new()
                                    .title("GitHub Submission Failed")
                                    .description(format!(
                                        "Could not publish `{}` to GitHub:\n`{err}`\n\nYou can edit and retry below or cancel.",
                                        proposal.title
                                    ))
                                    .colour(Colour::from_rgb(255, 46, 99)),
                            ),
                        )
                        .await;
                }
            }
        }
        _ => {}
    }
}

pub async fn handle_modal_interaction(
    ctx: &Context,
    modal: &ModalInteraction,
    state: Arc<BotState>,
) {
    if crate::discord::releases::handle_release_modal(ctx, modal, Arc::clone(&state)).await {
        return;
    }

    let Some(proposal_id) = modal.data.custom_id.strip_prefix("gh_edit_modal:") else {
        return;
    };

    let Ok(Some(mut proposal)) = state.rag.get_proposal(proposal_id) else {
        let _ = modal
            .create_response(
                &ctx.http,
                CreateInteractionResponse::Message(
                    CreateInteractionResponseMessage::new()
                        .ephemeral(true)
                        .content("Proposal no longer exists."),
                ),
            )
            .await;
        return;
    };

    let actor_id = modal.user.id.get().to_string();
    let is_staff = modal
        .member
        .as_ref()
        .map(|m| {
            m.roles
                .iter()
                .any(|r| state.config.staff_role_ids.contains(&r.get()))
                || m.permissions
                    .map(|p| p.manage_messages() || p.administrator())
                    .unwrap_or(false)
        })
        .unwrap_or(false);

    if actor_id != proposal.requester_id && !is_staff {
        let _ = modal
            .create_response(
                &ctx.http,
                CreateInteractionResponse::Message(
                    CreateInteractionResponseMessage::new()
                        .ephemeral(true)
                        .content("Only the user who initiated this proposal (or staff) can edit it."),
                ),
            )
            .await;
        return;
    }

    for row in &modal.data.components {
        for component in &row.components {
            if let ActionRowComponent::InputText(input) = component {
                if input.custom_id == "title" {
                    if let Some(val) = input.value.as_ref().filter(|s| !s.trim().is_empty()) {
                        proposal.title = truncate_chars(val.trim(), 180);
                    }
                } else if input.custom_id == "body" {
                    if let Some(val) = input.value.as_ref().filter(|s| !s.trim().is_empty()) {
                        proposal.body = truncate_chars(val.trim(), 3200);
                    }
                }
            }
        }
    }

    if let Err(err) = state.rag.save_proposal(&proposal) {
        error!("failed saving edited proposal: {err:#}");
    }

    let embed = render_proposal_embed(
        &proposal,
        &[],
        state.github.is_configured(),
        &state.github.repo_slug(),
    );
    let buttons = render_proposal_buttons(
        &proposal,
        state.github.is_configured(),
        &state.github,
    );
    let _ = modal
        .create_response(
            &ctx.http,
            CreateInteractionResponse::UpdateMessage(
                CreateInteractionResponseMessage::new()
                    .embed(embed)
                    .components(buttons),
            ),
        )
        .await;
}
