use std::collections::HashMap;

use tracing::debug;

use crate::ai::client::{AiClient, DecisionQuestionSpec};
use crate::discord::prompts::looks_like_bug_or_feature_candidate;
use crate::rag::ProposalKind;

#[derive(Debug, Clone)]
pub struct TurnClassification {
    pub intent: String,
    pub complexity: String,
    pub needs_code_investigation: bool,
    pub needs_web_search: bool,
    pub wants_audio_reply: bool,
    pub used_decision_api: bool,
}

impl TurnClassification {
    pub fn fallback(question: &str) -> Self {
        let lower = question.to_ascii_lowercase();
        let word_count = question.split_whitespace().count();
        let is_chitchat = word_count <= 3
            && matches!(
                lower.trim(),
                "oi" | "ola" | "olá" | "hi" | "hello" | "hey" | "bom dia" | "boa tarde"
                    | "boa noite" | "obrigado" | "obrigada" | "thanks" | "thank you" | "valeu"
            );
        let wants_audio = lower.contains("em audio")
            || lower.contains("em áudio")
            || lower.contains("por audio")
            || lower.contains("por áudio")
            || lower.contains("voice note")
            || lower.contains("speak this")
            || lower.contains("read aloud")
            || lower.contains("fala pra mim")
            || lower.contains("em voz");

        let intent = if is_chitchat {
            "chitchat"
        } else if looks_like_bug_or_feature_candidate(question) {
            "bug_report"
        } else {
            "how_to"
        };

        Self {
            intent: intent.to_string(),
            complexity: if is_chitchat { "simple" } else { "moderate" }.to_string(),
            needs_code_investigation: !is_chitchat,
            needs_web_search: false,
            wants_audio_reply: wants_audio,
            used_decision_api: false,
        }
    }

    /// Maps `auto` chat model config to `auto:fast` or `auto:smart` based on
    /// the Decision API classification. Explicit model pins (e.g. `qwen2.5-coder:14b`)
    /// are never overridden.
    pub fn recommended_model_override(&self, configured_chat_model: &str) -> Option<String> {
        if !configured_chat_model.trim().eq_ignore_ascii_case("auto") {
            return None;
        }
        if self.intent == "chitchat" || self.complexity == "simple" {
            Some("auto:fast".to_string())
        } else if matches!(
            self.intent.as_str(),
            "bug_report" | "feature_inquiry" | "feature_request"
        ) || self.complexity == "deep"
        {
            Some("auto:smart".to_string())
        } else {
            None
        }
    }

    pub fn recommended_task_type(&self) -> &'static str {
        if self.intent == "chitchat" {
            "chat"
        } else {
            "code"
        }
    }
}

#[derive(Debug, Clone)]
pub struct ContextCheck {
    pub sufficient: bool,
    pub confidence: f32,
}

#[derive(Debug, Clone)]
pub struct PostAnswerDecision {
    pub should_suggest_github: bool,
    pub github_kind: Option<ProposalKind>,
}

/// Decision Gate 1: Fast pre-routing classification using `POST /v1/decisions`.
pub async fn classify_support_turn(
    ai: &AiClient,
    question: &str,
    extra_context: Option<&str>,
) -> TurnClassification {
    if !ai.decisions_likely_available() {
        return TurnClassification::fallback(question);
    }

    let state = match extra_context {
        Some(extra) if !extra.trim().is_empty() => {
            let capped_extra: String = extra.chars().take(800).collect();
            format!("User message:\n{question}\n\nAttached/Reply context:\n{capped_extra}")
        }
        _ => format!("User message:\n{question}"),
    };

    let mut questions = HashMap::new();
    questions.insert(
        "intent".to_string(),
        DecisionQuestionSpec::choice(
            "Classify the primary intent of this KŌMA Studio support message.",
            &[
                ("chitchat", Some("Greeting, thanks, or casual remark with no technical question")),
                ("how_to", Some("Question about how to configure, use, or troubleshoot KŌMA Studio")),
                ("feature_inquiry", Some("Asks whether KŌMA Studio supports a specific feature or setting")),
                ("bug_report", Some("Reports a crash, error, regression, UI glitch, or broken behavior")),
                ("feature_request", Some("Proposes a new feature, enhancement, or missing capability")),
                ("external_help", Some("Asks about external tools, GPU drivers, HuggingFace, or OS setup")),
            ],
        ),
    );
    questions.insert(
        "complexity".to_string(),
        DecisionQuestionSpec::choice(
            "Estimate how deep the technical reasoning needs to be.",
            &[
                ("simple", Some("Quick greeting or straightforward single-fact question")),
                ("moderate", Some("Standard feature, settings, or workflow question")),
                ("deep", Some("Multi-component debugging, version diff, or architecture/GPU issue")),
            ],
        ),
    );
    questions.insert(
        "needs_code_investigation".to_string(),
        DecisionQuestionSpec::noul(
            "Does answering this accurately require checking KŌMA Studio source code, settings UI, or CHANGELOG?",
        ),
    );
    questions.insert(
        "needs_web_search".to_string(),
        DecisionQuestionSpec::noul(
            "Does this question ask about external websites, recent OS/driver updates, HuggingFace repos, or third-party docs outside the KŌMA codebase?",
        ),
    );
    questions.insert(
        "wants_audio_reply".to_string(),
        DecisionQuestionSpec::noul(
            "Did the user explicitly ask for a spoken/audio/voice reply?",
        ),
    );

    match ai.decide(&state, &questions).await {
        Ok(res) => {
            let intent = res
                .answers
                .get("intent")
                .and_then(|a| a.choice.clone())
                .unwrap_or_else(|| "how_to".to_string());
            let complexity = res
                .answers
                .get("complexity")
                .and_then(|a| a.choice.clone())
                .unwrap_or_else(|| "moderate".to_string());
            let needs_code = res
                .answers
                .get("needs_code_investigation")
                .and_then(|a| a.noul)
                .map(|p| p >= 0.45)
                .unwrap_or(true);
            let needs_web = res
                .answers
                .get("needs_web_search")
                .and_then(|a| a.noul)
                .map(|p| p >= 0.65)
                .unwrap_or(false);
            let wants_audio = res
                .answers
                .get("wants_audio_reply")
                .and_then(|a| a.noul)
                .map(|p| p >= 0.72)
                .unwrap_or(false);

            debug!(
                "Decision Gate 1 ({}/{}): intent={}, complexity={}, code={}, web={}, audio={}",
                res.provider, res.model, intent, complexity, needs_code, needs_web, wants_audio
            );

            TurnClassification {
                intent,
                complexity,
                needs_code_investigation: needs_code,
                needs_web_search: needs_web,
                wants_audio_reply: wants_audio,
                used_decision_api: true,
            }
        }
        Err(err) => {
            debug!("Decision Gate 1 unavailable, using fallback: {err:#}");
            TurnClassification::fallback(question)
        }
    }
}

/// Decision Gate 2: Evaluates whether initial RAG + CHANGELOG snippets already
/// contain direct definitive evidence, allowing the agent to skip redundant tool loops.
pub async fn evaluate_context_sufficiency(
    ai: &AiClient,
    question: &str,
    snippets_summary: &str,
) -> ContextCheck {
    if !ai.decisions_likely_available() || snippets_summary.trim().is_empty() {
        return ContextCheck {
            sufficient: false,
            confidence: 0.0,
        };
    }

    let capped: String = snippets_summary.chars().take(3000).collect();
    let state = format!("User question:\n{question}\n\nRetrieved repository snippets:\n{capped}");

    let mut questions = HashMap::new();
    questions.insert(
        "context_sufficient".to_string(),
        DecisionQuestionSpec::noul(
            "Do the retrieved repository snippets already provide direct, definitive evidence to answer the user's question accurately without running more code searches?",
        ),
    );

    match ai.decide(&state, &questions).await {
        Ok(res) => {
            let p = res
                .answers
                .get("context_sufficient")
                .and_then(|a| a.noul)
                .unwrap_or(0.0);
            debug!("Decision Gate 2 context_sufficient={p:.2}");
            ContextCheck {
                sufficient: p >= 0.78,
                confidence: p,
            }
        }
        Err(_) => ContextCheck {
            sufficient: false,
            confidence: 0.0,
        },
    }
}

/// Decision Gate 3: Post-answer quality & GitHub triage check.
/// Ensures we only attach a GitHub confirmation card when there is a genuine
/// unresolved bug or missing feature (not already shipped in `current_version`).
pub async fn evaluate_answer_and_triage(
    ai: &AiClient,
    question: &str,
    draft_answer: &str,
    current_version: &str,
) -> Option<PostAnswerDecision> {
    if !ai.decisions_likely_available() {
        return None;
    }

    let capped_answer: String = draft_answer.chars().take(2000).collect();
    let state = format!(
        "Latest KŌMA Studio version: v{current_version}\n\nUser question:\n{question}\n\nAssistant answer:\n{capped_answer}"
    );

    let mut questions = HashMap::new();
    questions.insert(
        "should_suggest_github".to_string(),
        DecisionQuestionSpec::noul(
            "Did this conversation reveal a genuine unresolved bug, regression, or missing feature NOT already fixed or added in the latest version, worth offering to open on GitHub?",
        ),
    );
    questions.insert(
        "github_kind".to_string(),
        DecisionQuestionSpec::choice(
            "If worth tracking on GitHub, which type fits best?",
            &[
                ("issue", Some("Bug report or feature request")),
                ("draft_pr", Some("Concrete, small documentation or code fix")),
                ("none", Some("Not needed; question was answered or feature already exists")),
            ],
        ),
    );

    match ai.decide(&state, &questions).await {
        Ok(res) => {
            let p_suggest = res
                .answers
                .get("should_suggest_github")
                .and_then(|a| a.noul)
                .unwrap_or(0.0);
            let kind_choice = res
                .answers
                .get("github_kind")
                .and_then(|a| a.choice.as_deref())
                .unwrap_or("none");

            let should_suggest = p_suggest >= 0.70 && kind_choice != "none";
            let github_kind = match kind_choice {
                "draft_pr" => Some(ProposalKind::DraftPr),
                "issue" => Some(ProposalKind::Issue),
                _ => None,
            };

            debug!(
                "Decision Gate 3: should_suggest={should_suggest} (p={p_suggest:.2}), kind={kind_choice}"
            );
            Some(PostAnswerDecision {
                should_suggest_github: should_suggest,
                github_kind,
            })
        }
        Err(_) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_auto_model_and_task_type_from_classification() {
        let chitchat = TurnClassification::fallback("oi");
        assert_eq!(chitchat.intent, "chitchat");
        assert_eq!(
            chitchat.recommended_model_override("auto").as_deref(),
            Some("auto:fast")
        );
        assert_eq!(chitchat.recommended_task_type(), "chat");
        assert_eq!(
            chitchat.recommended_model_override("qwen3-32b"),
            None
        );

        let bug = TurnClassification::fallback(
            "Quando abro o menu de exportar no tema noir o app da crash com erro",
        );
        assert_eq!(bug.intent, "bug_report");
        assert_eq!(
            bug.recommended_model_override("auto").as_deref(),
            Some("auto:smart")
        );
        assert_eq!(bug.recommended_task_type(), "code");
    }

    #[test]
    fn detects_audio_request_in_fallback() {
        let t = TurnClassification::fallback("Explica como usar o cleaner em áudio por favor");
        assert!(t.wants_audio_reply);
    }
}
