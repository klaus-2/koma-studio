use std::collections::HashSet;

use crate::ai::agent::{extract_github_opportunity_marker, SourceCitation};
use crate::ai::client::{strip_think_tags, strip_tool_call_tags};
use crate::ui_atlas::{extract_ui_shots_marker, format_visual_guide_subtext, AttachedUiShot};

pub fn format_sources_subtext(
    citations: &[SourceCitation],
    web_sources: &[(String, String)],
) -> Option<String> {
    if citations.is_empty() && web_sources.is_empty() {
        return None;
    }
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    for c in citations {
        if !seen.insert(c.file_path.clone()) {
            continue;
        }
        let formatted = if c.start_line > 0 && c.end_line >= c.start_line {
            if c.start_line == c.end_line {
                format!("`{}:{}`", c.file_path, c.start_line)
            } else {
                format!("`{}:{}-{}`", c.file_path, c.start_line, c.end_line)
            }
        } else {
            format!("`{}`", c.file_path)
        };
        items.push(formatted);
        if items.len() >= 4 {
            break;
        }
    }
    for (title, url) in web_sources {
        if items.len() >= 4 {
            break;
        }
        if !seen.insert(url.clone()) {
            continue;
        }
        let clean_title: String = title.replace(['[', ']'], "").chars().take(40).collect();
        items.push(format!("[{clean_title}](<{url}>)"));
    }
    if items.is_empty() {
        None
    } else {
        Some(format!("-# Sources: {}", items.join(" · ")))
    }
}

pub fn normalize_discord_markdown(raw: &str) -> String {
    let no_think = strip_think_tags(raw);
    let no_tools = strip_tool_call_tags(&no_think);
    let (no_gh_marker, _) = extract_github_opportunity_marker(&no_tools);
    let (no_marker, _) = extract_ui_shots_marker(&no_gh_marker);

    let lines: Vec<&str> = no_marker.lines().collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut in_fence = false;
    let mut i = 0usize;

    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();

        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            out.push(line.to_string());
            i += 1;
            continue;
        }

        if in_fence {
            out.push(line.to_string());
            i += 1;
            continue;
        }

        let lower_trimmed = trimmed.to_ascii_lowercase();
        if lower_trimmed.starts_with("**sources:**")
            || lower_trimmed.starts_with("**fontes:**")
            || lower_trimmed.starts_with("-# sources:")
            || lower_trimmed.starts_with("-# fontes:")
            || lower_trimmed.starts_with("sources:")
            || lower_trimmed.starts_with("fontes:")
        {
            i += 1;
            continue;
        }

        if trimmed.starts_with("####") {
            let content = trimmed.trim_start_matches('#').trim();
            if !content.is_empty() {
                out.push(format!("### {content}"));
            }
            i += 1;
            continue;
        }

        if is_horizontal_rule(trimmed) {
            if !out.last().is_some_and(|l| l.is_empty()) {
                out.push(String::new());
            }
            i += 1;
            continue;
        }

        if trimmed.starts_with('|')
            && i + 1 < lines.len()
            && is_markdown_table_separator(lines[i + 1].trim())
        {
            let headers = parse_table_cells(trimmed);
            i += 2; // skip header and separator
            while i < lines.len() && lines[i].trim().starts_with('|') {
                let row_cells = parse_table_cells(lines[i].trim());
                if !row_cells.is_empty() {
                    let paired: Vec<String> = row_cells
                        .iter()
                        .enumerate()
                        .map(|(col_idx, val)| {
                            if let Some(h) = headers.get(col_idx).filter(|h| !h.is_empty()) {
                                format!("**{h}:** {val}")
                            } else {
                                val.clone()
                            }
                        })
                        .collect();
                    out.push(format!("- {}", paired.join(" · ")));
                }
                i += 1;
            }
            continue;
        }

        let converted = convert_markdown_images(line);
        out.push(converted);
        i += 1;
    }

    if in_fence {
        out.push("```".to_string());
    }

    let mut collapsed: Vec<String> = Vec::with_capacity(out.len());
    let mut empty_run = 0usize;
    for l in out {
        if l.trim().is_empty() {
            empty_run += 1;
            if empty_run <= 1 {
                collapsed.push(String::new());
            }
        } else {
            empty_run = 0;
            collapsed.push(l);
        }
    }

    collapsed.join("\n").trim().to_string()
}

fn is_horizontal_rule(trimmed: &str) -> bool {
    if trimmed.len() < 3 {
        return false;
    }
    let chars: Vec<char> = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    chars.len() >= 3
        && (chars.iter().all(|&c| c == '-')
            || chars.iter().all(|&c| c == '*')
            || chars.iter().all(|&c| c == '_'))
}

fn is_markdown_table_separator(trimmed: &str) -> bool {
    trimmed.starts_with('|')
        && trimmed.contains('-')
        && trimmed
            .chars()
            .all(|c| matches!(c, '|' | '-' | ':' | ' '))
}

fn parse_table_cells(row: &str) -> Vec<String> {
    let inner = row.trim().trim_start_matches('|').trim_end_matches('|');
    inner
        .split('|')
        .map(|cell| cell.trim().to_string())
        .collect()
}

fn convert_markdown_images(line: &str) -> String {
    let mut result = line.to_string();
    while let Some(idx) = result.find("![") {
        let rest = &result[idx + 2..];
        let Some(alt_end) = rest.find("](") else {
            break;
        };
        let alt = &rest[..alt_end];
        let after_paren = &rest[alt_end + 2..];
        let Some(url_end) = after_paren.find(')') else {
            break;
        };
        let url = after_paren[..url_end].trim();
        let label = if alt.trim().is_empty() { "image" } else { alt.trim() };
        let replacement = format!("[{label}](<{url}>)");
        let total_end = idx + 2 + alt_end + 2 + url_end + 1;
        result.replace_range(idx..total_end, &replacement);
    }
    result
}

pub fn compose_discord_reply(
    answer: &str,
    citations: &[SourceCitation],
    web_sources: &[(String, String)],
    ui_screenshots: &[AttachedUiShot],
) -> Vec<String> {
    let mut full = normalize_discord_markdown(answer);
    let mut footer_lines = Vec::new();
    if let Some(visual) = format_visual_guide_subtext(ui_screenshots) {
        footer_lines.push(visual);
    }
    if let Some(subtext) = format_sources_subtext(citations, web_sources) {
        footer_lines.push(subtext);
    }
    if !footer_lines.is_empty() {
        if !full.is_empty() {
            full.push_str("\n\n");
        }
        full.push_str(&footer_lines.join("\n"));
    }
    split_discord_message(&full, 1950)
}

/// Prepares Markdown text for `/v1/audio/speech` by stripping code blocks,
/// `-# Sources:` lines, and Markdown punctuation while preserving readable prose.
pub fn prepare_text_for_tts(markdown: &str, max_chars: usize) -> String {
    let mut lines_out = Vec::new();
    let mut in_fence = false;
    for line in markdown.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || trimmed.starts_with("-# ") {
            continue;
        }
        let cleaned = trimmed
            .trim_start_matches('#')
            .trim_start_matches('>')
            .trim_start_matches("- ")
            .replace("**", "")
            .replace("__", "")
            .replace("~~", "")
            .replace("||", "")
            .replace('`', "");
        let without_links = strip_markdown_links(&cleaned);
        if !without_links.trim().is_empty() {
            lines_out.push(without_links.trim().to_string());
        }
    }
    lines_out
        .join(" ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars.max(100))
        .collect()
}

fn strip_markdown_links(line: &str) -> String {
    let mut out = line.to_string();
    while let Some(open_b) = out.find('[') {
        let Some(rel_mid) = out[open_b..].find("](") else {
            break;
        };
        let mid = open_b + rel_mid;
        let Some(rel_close) = out[mid + 2..].find(')') else {
            break;
        };
        let close = mid + 2 + rel_close;
        let label = out[open_b + 1..mid].to_string();
        out.replace_range(open_b..=close, &label);
    }
    out
}

pub fn split_discord_message(text: &str, max_chars: usize) -> Vec<String> {
    let limit = max_chars.max(200);
    if text.chars().count() <= limit {
        return vec![text.to_string()];
    }

    let mut chunks: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut active_fence: Option<String> = None;

    for line in text.lines() {
        let trimmed = line.trim();
        let is_fence_toggle = trimmed.starts_with("```");

        let reserve = if active_fence.is_some() { 5 } else { 0 };
        let line_len = line.chars().count() + 1;

        if !current.is_empty() && current.chars().count() + line_len + reserve > limit {
            if active_fence.is_some() {
                current.push_str("\n```");
            }
            chunks.push(current.trim_end().to_string());
            current = String::new();
            if let Some(ref lang) = active_fence {
                current.push_str("```");
                current.push_str(lang);
                current.push('\n');
            }
        }

        if line.chars().count() > limit {
            let mut slice_buf = String::new();
            for ch in line.chars() {
                slice_buf.push(ch);
                if slice_buf.chars().count() >= limit - 20 {
                    if !current.is_empty() {
                        current.push('\n');
                    }
                    current.push_str(&slice_buf);
                    chunks.push(current.trim_end().to_string());
                    current.clear();
                    slice_buf.clear();
                }
            }
            if !slice_buf.is_empty() {
                current.push_str(&slice_buf);
            }
        } else {
            if !current.is_empty() && !current.ends_with('\n') {
                current.push('\n');
            }
            current.push_str(line);
        }

        if is_fence_toggle {
            if active_fence.is_some() {
                active_fence = None;
            } else {
                let lang = trimmed.trim_start_matches('`').trim().to_string();
                active_fence = Some(lang);
            }
        }
    }

    if !current.trim().is_empty() {
        if active_fence.is_some() {
            current.push_str("\n```");
        }
        chunks.push(current.trim_end().to_string());
    }

    if chunks.is_empty() {
        vec![text.chars().take(limit).collect()]
    } else {
        chunks
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_discord_markdown_and_tables() {
        let raw = "#### Heading 4\n---\n| Feature | Version |\n| --- | --- |\n| Model Vault Path | v1.4.8 |\n![img](https://example.com/a.png)\n\n**Sources:** `CHANGELOG.md:1-10`";
        let norm = normalize_discord_markdown(raw);
        assert!(norm.contains("### Heading 4"));
        assert!(!norm.contains("####"));
        assert!(!norm.contains("\n---\n"));
        assert!(norm.contains("- **Feature:** Model Vault Path · **Version:** v1.4.8"));
        assert!(norm.contains("[img](<https://example.com/a.png>)"));
        assert!(!norm.contains("**Sources:**"));
    }

    #[test]
    fn formats_sources_with_discord_subtext() {
        let citations = vec![
            SourceCitation {
                file_path: "CHANGELOG.md".into(),
                start_line: 10,
                end_line: 22,
            },
            SourceCitation {
                file_path: "CHANGELOG.md".into(),
                start_line: 30,
                end_line: 40,
            },
            SourceCitation {
                file_path: "packages/mini-backend/core/models_store.py".into(),
                start_line: 9,
                end_line: 25,
            },
        ];
        let subtext = format_sources_subtext(&citations, &[]).unwrap();
        assert_eq!(
            subtext,
            "-# Sources: `CHANGELOG.md:10-22` · `packages/mini-backend/core/models_store.py:9-25`"
        );
    }

    #[test]
    fn strips_leaked_tool_calls_and_prepares_tts() {
        let leaked = "Answer text.\n<tool_call>\n<function=grep_repo>\n</function>\n</tool_call>";
        assert_eq!(normalize_discord_markdown(leaked), "Answer text.");

        let md = "### Title\nUse **Model Vault** in [Settings](<https://example.com>).\n```rust\nlet x = 1;\n```\n-# Sources: `a.rs`";
        let tts = prepare_text_for_tts(md, 500);
        assert_eq!(tts, "Title Use Model Vault in Settings.");
    }

    #[test]
    fn splits_long_messages_preserving_code_fences() {
        let mut body = String::from("```rust\n");
        for i in 0..45 {
            body.push_str(&format!("let line_number_{i} = {i};\n"));
        }
        body.push_str("```");

        let parts = split_discord_message(&body, 300);
        assert!(parts.len() > 1);
        for part in &parts {
            assert!(part.chars().count() <= 300);
            let fence_count = part.matches("```").count();
            assert_eq!(fence_count % 2, 0, "unbalanced code fence in chunk:\n{part}");
        }
    }
}
