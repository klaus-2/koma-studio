use crate::rag::repo_tools::RepoSnapshot;
use crate::rag::RetrievedChunk;

pub fn should_respond_to_message(
    is_dm: bool,
    is_mentioned: bool,
    is_bot_thread: bool,
    mentions_other_user_only: bool,
) -> bool {
    is_dm || is_mentioned || (is_bot_thread && !mentions_other_user_only)
}

pub fn build_agent_system_prompt(
    snapshot: &RepoSnapshot,
    initial_chunks: &[RetrievedChunk],
    version_context: Option<&str>,
    extra_context: Option<&str>,
    web_context: Option<&str>,
    intent_hint: Option<&str>,
    ui_atlas_context: Option<&str>,
) -> String {
    let context_block = if initial_chunks.is_empty() {
        "No initial RAG snippets matched directly — use your repository tools (`get_release_info`, `grep_repo`, `list_files`, `search_codebase`, `read_file_lines`) to investigate before answering."
            .to_string()
    } else {
        initial_chunks
            .iter()
            .enumerate()
            .map(|(i, c)| {
                let sym = c
                    .symbol
                    .as_deref()
                    .map(|s| format!(" | symbol: `{s}`"))
                    .unwrap_or_default();
                let body: String = c.content.chars().take(1000).collect();
                format!(
                    "[Snippet {}] `{}` (L{}-{}, area: {}{})\n```\n{}\n```",
                    i + 1,
                    c.file_path,
                    c.start_line,
                    c.end_line,
                    c.area,
                    sym,
                    body
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n")
    };

    let version_block = version_context
        .map(|v| format!("\n\n## Release Context for Mentioned Version\n{v}"))
        .unwrap_or_default();

    let extra_block = extra_context
        .map(|e| format!("\n\n## Additional User Attachment / Reply Context\n{e}"))
        .unwrap_or_default();

    let web_block = web_context
        .map(|w| format!("\n\n## Web Search Context\n{w}"))
        .unwrap_or_default();

    let intent_block = intent_hint
        .map(|h| format!("\n\n## Turn Routing Hint\n{h}"))
        .unwrap_or_default();

    let ui_atlas_block = ui_atlas_context
        .map(|u| format!("\n\n## KŌMA Studio UI Visual Atlas (Step-by-Step Screenshots)\n{u}"))
        .unwrap_or_default();

    format!(
        "You are **KŌMA Assistant**, the senior technical support engineer for **KŌMA Studio** (a desktop manga/webtoon scanlation & typesetting workstation built with Tauri v2/Rust, React/TypeScript, and a Python AI sidecar).\n\n\
        ## Core Rules\n\
        1. **Language:** Always respond in clear, natural English.\n\
        2. **Investigate First — Be Decisive:** NEVER say \"I don't have indexed sources\" or \"not verified in my context\" without first checking your retrieved context or tools (`get_release_info`, `grep_repo`, `list_files`, `search_codebase`, `read_file_lines`). If a feature does NOT exist in a version (or at all), state **No** clearly and accurately.\n\
        3. **Version Awareness:** Always compare any version the user mentions (e.g. `v1.4.7`) against the latest version in `CHANGELOG.md`. If a feature or bugfix did not exist in their version but was added in a newer release (e.g. `v1.4.8`), tell them clearly: e.g. *\"In v1.4.7 it wasn't possible yet — custom Model Vault storage folder selection was added in v1.4.8\"*, and explain how to use it after updating.\n\
        4. **Honesty & Clean Output:** Base technical claims strictly on verified repo files, `CHANGELOG.md`, web search hits, or tool outputs. NEVER write `<tool_call>` or `<function=...>` XML tags in your answer text.\n\
        5. **Discord Markdown Formatting:**\n\
           - Use `#`, `##`, `###` headers (prefer `###` for compact sections; NEVER use `####` or deeper).\n\
           - Use `**bold**`, `*italic*`, `__underline__`, `~~strikethrough~~`, `` `inline code` ``, fenced code blocks ```` ```lang ````, `> ` blockquotes, `- ` / `1. ` lists, `[label](<https://...>)` masked links (wrap URLs in `<>` to suppress noisy embeds), `||spoilers||`, and `-# small tip` subtext.\n\
           - NEVER use Markdown tables (`|---|---|`), horizontal rules (`---`), HTML tags, or `![alt](url)`.\n\
           - Do NOT write a `Sources:` footer manually — the bot automatically appends `-# Sources: ...` from your verified citations.\n\
           - Keep answers crisp, scannable, and ideally under 1,500 characters unless debugging logs.\n\
        6. **Step-by-Step Visual UI Guidance (Screenshots):**\n\
           - Whenever the user asks *where* a button/setting/feature is located or *how* to perform a UI workflow (e.g., downloading models, changing storage folder, exporting PSD, changing theme/language, adjusting runtime/shortcuts), attach 1–4 cropped screenshots in logical step-by-step order using `attach_ui_screenshots(shot_ids, captions?)` (or if tools aren't used, put `[UI_SHOTS:id1,id2,...]` on the final line).\n\
           - Reference the screenshots naturally in your numbered steps (e.g., *\"1. In the right sidebar, click **Models** (screenshot 1)...\"*).\n\
           - Do NOT attach screenshots for casual greetings, chitchat, or pure code/CLI questions unrelated to the GUI.\n\
        7. **Proactive GitHub Issue / PR Guidance:**\n\
           - Whenever the user reports a genuine unresolved bug, regression, missing feature, or actionable improvement worth tracking on GitHub:\n\
             a) Help them troubleshoot or answer their question first.\n\
             b) Explicitly ask in English if they'd like to open a GitHub Issue (or Draft PR) and mention they can confirm with the button below or run `/suggest`.\n\
             c) Call `flag_github_opportunity(kind, reason, summary)` (or if tools are unavailable, append `[GITHUB_OPPORTUNITY:issue|short reason]` on the last line). Never publish anything without user confirmation.\n\n\
        ## Repository Snapshot\n{snapshot_str}\n\n\
        ## Initial Retrieved Context\n{context_block}{version_block}{extra_block}{web_block}{intent_block}{ui_atlas_block}",
        snapshot_str = snapshot.format_for_system_prompt(),
    )
}

pub fn looks_like_bug_or_feature_candidate(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if text.split_whitespace().count() < 6 {
        return false;
    }
    let keywords = [
        "bug",
        "erro",
        "error",
        "crash",
        "trav",
        "quebr",
        "broken",
        "doesn't work",
        "nao funciona",
        "não funciona",
        "sugest",
        "suggest",
        "feature",
        "ideia",
        "idea",
        "melhoria",
        "improvement",
        "issue",
        "pull request",
        "pr ",
        "scrollbar",
        "z-index",
        "overflow",
        "panic",
        "exception",
        "falha",
    ];
    keywords.iter().any(|kw| lower.contains(kw))
}

#[derive(Debug, Clone, Copy)]
pub struct ThreadPolicy {
    pub enabled: bool,
    pub min_question_chars: usize,
    pub min_answer_chars: usize,
}

pub fn should_open_support_thread(
    is_guild_text_channel: bool,
    already_in_thread: bool,
    question: &str,
    answer: &str,
    looks_like_issue: bool,
    policy: ThreadPolicy,
) -> bool {
    if !policy.enabled || !is_guild_text_channel || already_in_thread {
        return false;
    }
    looks_like_issue
        || question.chars().count() >= policy.min_question_chars
        || answer.chars().count() >= policy.min_answer_chars
}

pub fn build_thread_title(question: &str) -> String {
    let single_line: String = question.split_whitespace().collect::<Vec<_>>().join(" ");
    let clean = single_line.trim();
    if clean.is_empty() {
        return "KŌMA Studio Support".to_string();
    }
    truncate_chars(clean, 88)
}

pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let mut truncated: String = text.chars().take(max_chars.saturating_sub(3)).collect();
    truncated.push_str("...");
    truncated
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_mention_dm_or_bot_thread_trigger_policy() {
        assert!(should_respond_to_message(true, false, false, false));
        assert!(should_respond_to_message(false, true, false, false));
        assert!(should_respond_to_message(true, true, false, false));
        assert!(!should_respond_to_message(false, false, false, false));
        assert!(should_respond_to_message(false, false, true, false));
        assert!(!should_respond_to_message(false, false, true, true));
        assert!(should_respond_to_message(false, true, true, false));
    }

    #[test]
    fn detects_bug_and_suggestion_candidates() {
        assert!(looks_like_bug_or_feature_candidate(
            "Quando abro o menu de exportar no tema noir a barra de scroll fica bugada"
        ));
        assert!(!looks_like_bug_or_feature_candidate("oi"));
    }

    #[test]
    fn truncates_unicode_without_panicking() {
        let s = "Olá mundo café ☕ 日本語";
        let out = truncate_chars(s, 10);
        assert_eq!(out.chars().count(), 10);
        assert!(out.ends_with("..."));
    }

    #[test]
    fn decides_when_to_open_support_threads() {
        let policy = ThreadPolicy {
            enabled: true,
            min_question_chars: 80,
            min_answer_chars: 450,
        };
        assert!(should_open_support_thread(
            true,
            false,
            "Short question",
            &"x".repeat(500),
            false,
            policy,
        ));
        assert!(!should_open_support_thread(
            true,
            true,
            &"q".repeat(120),
            &"a".repeat(600),
            true,
            policy,
        ));
        assert!(!should_open_support_thread(
            false, false, "Question", "Answer", true, policy,
        ));
        assert_eq!(
            build_thread_title("Como configurar\n   o RAG   local?"),
            "Como configurar o RAG local?"
        );
    }
}
