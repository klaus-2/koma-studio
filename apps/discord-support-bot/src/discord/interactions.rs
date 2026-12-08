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
    if !matches!(
        action,
        "gh_cancel" | "gh_edit" | "gh_confirm_issue" | "gh_confirm_pr"
    ) {
        return;
    }

    let proposal_id = proposal_id.to_string();
    let lookup_id = proposal_id.clone();
    let Ok(Some(proposal)) = state
        .rag
        .run_blocking(move |store| store.get_proposal(&lookup_id))
        .await
    else {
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

    if let Err(denial) = authorize_github_proposal_action(
        action,
        actor_id == proposal.requester_id,
        is_staff,
    ) {
        let _ = comp
            .create_response(
                &ctx.http,
                CreateInteractionResponse::Message(
                    CreateInteractionResponseMessage::new()
                        .ephemeral(true)
                        .content(denial_message(denial)),
                ),
            )
            .await;
        return;
    }

    match action {
        "gh_cancel" => {
            let claim_id = proposal_id.clone();
            match state
                .rag
                .run_blocking(move |store| store.claim_proposal(&claim_id))
                .await
            {
                Ok(Some(_)) => {}
                Ok(None) => {
                    let _ = comp
                        .create_response(
                            &ctx.http,
                            CreateInteractionResponse::Message(
                                CreateInteractionResponseMessage::new().ephemeral(true).content(
                                    "This GitHub proposal is already being processed or no longer exists.",
                                ),
                            ),
                        )
                        .await;
                    return;
                }
                Err(err) => {
                    error!("failed canceling GitHub proposal {proposal_id}: {err:#}");
                    let _ = comp
                        .create_response(
                            &ctx.http,
                            CreateInteractionResponse::Message(
                                CreateInteractionResponseMessage::new()
                                    .ephemeral(true)
                                    .content("Could not cancel this proposal. Try again in a moment."),
                            ),
                        )
                        .await;
                    return;
                }
            }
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
            let claim_id = proposal_id.clone();
            let claimed = match state
                .rag
                .run_blocking(move |store| store.claim_proposal(&claim_id))
                .await
            {
                Ok(Some(claimed)) => claimed,
                Ok(None) => {
                    let _ = comp
                        .create_response(
                            &ctx.http,
                            CreateInteractionResponse::Message(
                                CreateInteractionResponseMessage::new().ephemeral(true).content(
                                    "This GitHub proposal is already being processed or no longer exists.",
                                ),
                            ),
                        )
                        .await;
                    return;
                }
                Err(err) => {
                    error!("failed claiming GitHub proposal {proposal_id}: {err:#}");
                    let _ = comp
                        .create_response(
                            &ctx.http,
                            CreateInteractionResponse::Message(
                                CreateInteractionResponseMessage::new()
                                    .ephemeral(true)
                                    .content("Could not claim this proposal. Try again in a moment."),
                            ),
                        )
                        .await;
                    return;
                }
            };

            if let Err(err) = comp
                .create_response(&ctx.http, CreateInteractionResponse::Acknowledge)
                .await
            {
                error!("failed acknowledging confirmation click: {err:#}");
                restore_proposal(&state, &claimed).await;
                return;
            }

            let body_with_attribution = format!(
                "{}\n\n---\n_Confirmed on Discord by user `{}` (`{}`)._",
                claimed.body, comp.user.name, comp.user.id
            );

            let outcome = if action == "gh_confirm_pr" {
                state
                    .github
                    .create_draft_pr(
                        &claimed.id,
                        &claimed.title,
                        &body_with_attribution,
                        claimed.file_path.as_deref(),
                        claimed.file_content.as_deref(),
                    )
                    .await
            } else {
                state
                    .github
                    .create_issue(&claimed.title, &body_with_attribution, &claimed.labels)
                    .await
            };

            match outcome {
                Ok(created) => {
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
                        claimed.title,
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
                    restore_proposal(&state, &claimed).await;
                    let _ = comp
                        .edit_response(
                            &ctx.http,
                            EditInteractionResponse::new().embed(
                                CreateEmbed::new()
                                    .title("GitHub Submission Failed")
                                    .description(format!(
                                        "Could not publish `{}` to GitHub:\n`{err}`\n\nYou can edit and retry below or cancel.",
                                        claimed.title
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

    let proposal_id = proposal_id.to_string();
    let Ok(Some(mut proposal)) = state
        .rag
        .run_blocking(move |store| store.get_proposal(&proposal_id))
        .await
    else {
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

    let updated_proposal = proposal.clone();
    match state
        .rag
        .run_blocking(move |store| store.update_proposal(&updated_proposal))
        .await
    {
        Ok(true) => {}
        Ok(false) => {
            let _ = modal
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
        }
        Err(err) => {
            error!("failed saving edited proposal: {err:#}");
            let _ = modal
                .create_response(
                    &ctx.http,
                    CreateInteractionResponse::Message(
                        CreateInteractionResponseMessage::new()
                            .ephemeral(true)
                            .content("Could not save your edits. Try again in a moment."),
                    ),
                )
                .await;
            return;
        }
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProposalActionDenial {
    NotParticipant,
    DraftPrStaffOnly,
}

pub(crate) fn authorize_github_proposal_action(
    action: &str,
    is_requester: bool,
    is_staff: bool,
) -> Result<(), ProposalActionDenial> {
    if action == "gh_confirm_pr" && !is_staff {
        return Err(ProposalActionDenial::DraftPrStaffOnly);
    }
    if !is_requester && !is_staff {
        return Err(ProposalActionDenial::NotParticipant);
    }
    Ok(())
}

fn denial_message(denial: ProposalActionDenial) -> &'static str {
    match denial {
        ProposalActionDenial::NotParticipant => {
            "Only the user who initiated this proposal (or staff) can confirm, edit, or cancel it."
        }
        ProposalActionDenial::DraftPrStaffOnly => "Only staff can confirm a draft pull request.",
    }
}

async fn restore_proposal(state: &BotState, proposal: &crate::rag::PendingProposal) {
    let proposal_id = proposal.id.clone();
    let proposal = proposal.clone();
    if let Err(err) = state
        .rag
        .run_blocking(move |store| store.save_proposal(&proposal))
        .await
    {
        error!("failed restoring GitHub proposal {proposal_id}: {err:#}");
    }
}

#[cfg(test)]
mod tests {
    use super::{authorize_github_proposal_action, ProposalActionDenial};

    #[test]
    fn draft_pr_confirmation_requires_staff() {
        assert_eq!(
            authorize_github_proposal_action("gh_confirm_pr", true, false),
            Err(ProposalActionDenial::DraftPrStaffOnly)
        );
        assert_eq!(
            authorize_github_proposal_action("gh_confirm_pr", false, false),
            Err(ProposalActionDenial::DraftPrStaffOnly)
        );
        assert_eq!(
            authorize_github_proposal_action("gh_confirm_pr", false, true),
            Ok(())
        );
        assert_eq!(
            authorize_github_proposal_action("gh_confirm_pr", true, true),
            Ok(())
        );
    }

    #[test]
    fn issue_edit_and_cancel_allow_requester_or_staff() {
        assert_eq!(
            authorize_github_proposal_action("gh_confirm_issue", true, false),
            Ok(())
        );
        assert_eq!(
            authorize_github_proposal_action("gh_confirm_issue", false, true),
            Ok(())
        );
        assert_eq!(
            authorize_github_proposal_action("gh_confirm_issue", false, false),
            Err(ProposalActionDenial::NotParticipant)
        );
        assert_eq!(
            authorize_github_proposal_action("gh_edit", true, false),
            Ok(())
        );
        assert_eq!(
            authorize_github_proposal_action("gh_cancel", false, true),
            Ok(())
        );
        assert_eq!(
            authorize_github_proposal_action("gh_cancel", false, false),
            Err(ProposalActionDenial::NotParticipant)
        );
    }
}
