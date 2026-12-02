use anyhow::{Context, Result};
use serde::{de::DeserializeOwned, Deserialize};

use super::types::{ToolCall, ToolFunctionCall};

pub fn strip_think_tags(raw: &str) -> String {
    let mut out = raw.to_string();
    while let Some(start) = out.find("<think>") {
        if let Some(rel_end) = out[start..].find("</think>") {
            let end = start + rel_end + "</think>".len();
            out.replace_range(start..end, "");
        } else {
            out.truncate(start);
            break;
        }
    }
    out.trim().to_string()
}

/// Strips any residual `<tool_call>...</tool_call>` or `<function=...>...</function>`
/// XML blocks so raw model tool syntax can never leak into Discord messages.
pub fn strip_tool_call_tags(raw: &str) -> String {
    let mut out = raw.to_string();
    for (open_tag, close_tag) in [
        ("<tool_call>", "</tool_call>"),
        ("<function=", "</function>"),
    ] {
        while let Some(start) = out.find(open_tag) {
            if let Some(rel_end) = out[start..].find(close_tag) {
                let end = start + rel_end + close_tag.len();
                out.replace_range(start..end, "");
            } else {
                out.truncate(start);
                break;
            }
        }
    }
    out.trim().to_string()
}

/// Rescues inline Qwen3 XML (`<tool_call><function=name><parameter=k>v</parameter></function></tool_call>`)
/// and Hermes JSON (`<tool_call>{"name":"...","arguments":{...}}</tool_call>`) tool calls
/// when an upstream model/proxy leaves them inside `message.content`.
pub fn rescue_inline_tool_calls(raw: &str) -> (Option<String>, Vec<ToolCall>) {
    let mut calls = Vec::new();
    let mut cleaned = raw.to_string();
    let mut idx = 0usize;

    while let Some(start) = cleaned.find("<tool_call>") {
        let block_end = cleaned[start..]
            .find("</tool_call>")
            .map(|rel| start + rel + "</tool_call>".len())
            .unwrap_or(cleaned.len());
        let inner = cleaned[start + "<tool_call>".len()..block_end]
            .trim_end_matches("</tool_call>")
            .trim();

        if let Some(parsed) = parse_tool_call_block(inner, &mut idx) {
            calls.extend(parsed);
        }
        cleaned.replace_range(start..block_end, "");
    }

    // Also rescue bare <function=NAME>...</function> blocks emitted without <tool_call>.
    while let Some(start) = cleaned.find("<function=") {
        let block_end = cleaned[start..]
            .find("</function>")
            .map(|rel| start + rel + "</function>".len())
            .unwrap_or(cleaned.len());
        let block = &cleaned[start..block_end];
        if let Some(call) = parse_qwen_xml_function(block, &mut idx) {
            calls.push(call);
        }
        cleaned.replace_range(start..block_end, "");
    }

    let remaining = cleaned.trim().to_string();
    let remaining_opt = if remaining.is_empty() {
        None
    } else {
        Some(remaining)
    };
    (remaining_opt, calls)
}

fn parse_tool_call_block(inner: &str, idx: &mut usize) -> Option<Vec<ToolCall>> {
    if inner.contains("<function=") {
        let mut out = Vec::new();
        let mut cursor = inner;
        while let Some(pos) = cursor.find("<function=") {
            let sub = &cursor[pos..];
            let end = sub
                .find("</function>")
                .map(|r| r + "</function>".len())
                .unwrap_or(sub.len());
            if let Some(c) = parse_qwen_xml_function(&sub[..end], idx) {
                out.push(c);
            }
            cursor = &sub[end..];
        }
        return if out.is_empty() { None } else { Some(out) };
    }

    #[derive(Deserialize)]
    struct JsonToolPayload {
        name: String,
        #[serde(default)]
        arguments: serde_json::Value,
    }

    if let Ok(payload) = serde_json::from_str::<JsonToolPayload>(inner) {
        *idx += 1;
        let args_str = match payload.arguments {
            serde_json::Value::String(s) => s,
            other => other.to_string(),
        };
        return Some(vec![ToolCall {
            id: format!("rescued_{}", *idx),
            kind: "function".to_string(),
            function: ToolFunctionCall {
                name: payload.name.trim().to_string(),
                arguments: args_str,
            },
        }]);
    }

    None
}

fn parse_qwen_xml_function(block: &str, idx: &mut usize) -> Option<ToolCall> {
    let after_prefix = block.strip_prefix("<function=")?;
    let name_end = after_prefix.find('>')?;
    let fn_name = after_prefix[..name_end].trim();
    if fn_name.is_empty() {
        return None;
    }

    let mut body = &after_prefix[name_end + 1..];
    if let Some(end_tag) = body.rfind("</function>") {
        body = &body[..end_tag];
    }

    let mut args = serde_json::Map::new();
    let mut cursor = body;
    while let Some(p_start) = cursor.find("<parameter=") {
        let after_p = &cursor[p_start + "<parameter=".len()..];
        let Some(p_name_end) = after_p.find('>') else {
            break;
        };
        let param_name = after_p[..p_name_end].trim();
        let after_gt = &after_p[p_name_end + 1..];
        let (raw_val, rest) = if let Some(close_pos) = after_gt.find("</parameter>") {
            (
                &after_gt[..close_pos],
                &after_gt[close_pos + "</parameter>".len()..],
            )
        } else {
            (after_gt, "")
        };
        if !param_name.is_empty() {
            args.insert(param_name.to_string(), parse_xml_param_value(raw_val));
        }
        cursor = rest;
    }

    *idx += 1;
    Some(ToolCall {
        id: format!("rescued_{}", *idx),
        kind: "function".to_string(),
        function: ToolFunctionCall {
            name: fn_name.to_string(),
            arguments: serde_json::Value::Object(args).to_string(),
        },
    })
}

fn parse_xml_param_value(raw: &str) -> serde_json::Value {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("true") {
        return serde_json::Value::Bool(true);
    }
    if trimmed.eq_ignore_ascii_case("false") {
        return serde_json::Value::Bool(false);
    }
    if trimmed.eq_ignore_ascii_case("null") {
        return serde_json::Value::Null;
    }
    if let Ok(i) = trimmed.parse::<i64>() {
        return serde_json::Value::Number(i.into());
    }
    if let Ok(f) = trimmed.parse::<f64>() {
        if let Some(num) = serde_json::Number::from_f64(f) {
            return serde_json::Value::Number(num);
        }
    }
    if (trimmed.starts_with('{') && trimmed.ends_with('}'))
        || (trimmed.starts_with('[') && trimmed.ends_with(']'))
    {
        if let Ok(json_val) = serde_json::from_str::<serde_json::Value>(trimmed) {
            return json_val;
        }
    }
    serde_json::Value::String(trimmed.to_string())
}

pub fn parse_json_fenced<T: DeserializeOwned>(raw: &str) -> Result<T> {
    let cleaned = strip_think_tags(raw);
    let trimmed = cleaned.trim();
    let stripped = if let Some(after_start) = trimmed.strip_prefix("```") {
        let body = after_start
            .strip_prefix("json")
            .or_else(|| after_start.strip_prefix("JSON"))
            .unwrap_or(after_start);
        body.trim().trim_end_matches("```").trim()
    } else {
        trimmed
    };

    if let Ok(parsed) = serde_json::from_str::<T>(stripped) {
        return Ok(parsed);
    }

    if let (Some(start), Some(end)) = (stripped.find('{'), stripped.rfind('}')) {
        if start < end {
            let slice = &stripped[start..=end];
            return serde_json::from_str::<T>(slice)
                .with_context(|| format!("failed parsing extracted JSON object: {slice}"));
        }
    }

    anyhow::bail!("could not parse JSON from model output: {trimmed}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::types::{DecisionResult, WebSearchResponse};
    use serde::Deserialize;

    #[derive(Debug, Deserialize, PartialEq)]
    struct Sample {
        ok: bool,
        count: u32,
    }

    #[test]
    fn parses_fenced_and_prose_wrapped_json() {
        let fenced = "Here is the evaluation:\n```json\n{\"ok\": true, \"count\": 3}\n```";
        assert_eq!(
            parse_json_fenced::<Sample>(fenced).unwrap(),
            Sample { ok: true, count: 3 }
        );

        let plain = "<think>reasoning here</think>\n{\"ok\": false, \"count\": 0}";
        assert_eq!(
            parse_json_fenced::<Sample>(plain).unwrap(),
            Sample {
                ok: false,
                count: 0
            }
        );
    }

    #[test]
    fn strips_think_and_tool_call_blocks_cleanly() {
        assert_eq!(
            strip_think_tags("<think>\nstep 1\nstep 2\n</think>\n\nFinal answer."),
            "Final answer."
        );
        assert_eq!(
            strip_tool_call_tags(
                "Hello <tool_call>\n<function=grep_repo>\n</function>\n</tool_call>"
            ),
            "Hello"
        );
        assert_eq!(
            strip_tool_call_tags("<tool_call><function=broken>unclosed"),
            ""
        );
    }

    #[test]
    fn rescues_qwen3_xml_tool_call_from_screenshot_case() {
        let raw = r#"<tool_call>
<function=grep_repo>
<parameter=max_results>
10.0
</parameter>
<parameter=path_prefix>
packages/interface/src
</parameter>
<parameter=pattern>
Model Vault
</parameter>
</function>
</tool_call>"#;

        let (prose, calls) = rescue_inline_tool_calls(raw);
        assert!(prose.is_none());
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].function.name, "grep_repo");
        let args: serde_json::Value = serde_json::from_str(&calls[0].function.arguments).unwrap();
        assert_eq!(args["max_results"], 10.0);
        assert_eq!(args["path_prefix"], "packages/interface/src");
        assert_eq!(args["pattern"], "Model Vault");
    }

    #[test]
    fn rescues_hermes_json_tool_call() {
        let raw = "Let me check.\n<tool_call>\n{\"name\": \"read_file_lines\", \"arguments\": {\"file_path\": \"CHANGELOG.md\", \"start_line\": 1, \"end_line\": 30}}\n</tool_call>";
        let (prose, calls) = rescue_inline_tool_calls(raw);
        assert_eq!(prose.as_deref(), Some("Let me check."));
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].function.name, "read_file_lines");
    }

    #[test]
    fn deserializes_decision_and_search_responses() {
        let dec_raw = r#"{
            "object": "decision",
            "model": "@cf/cloudflare/clef",
            "provider": "cloudflare",
            "answers": {
                "intent": { "type": "choice", "choice": "feature_inquiry", "confidence": 0.92 },
                "needs_code_investigation": { "type": "noul", "noul": 0.87, "confidence": 0.87 }
            }
        }"#;
        let dec: DecisionResult = serde_json::from_str(dec_raw).unwrap();
        assert_eq!(
            dec.answers["intent"].choice.as_deref(),
            Some("feature_inquiry")
        );
        assert!(dec.answers["needs_code_investigation"].noul.unwrap() > 0.85);

        let search_raw = r#"{
            "query": "tauri v2 macos notarization",
            "results": [
                { "title": "Tauri Docs", "url": "https://v2.tauri.app", "content": "Guide", "score": 0.9 }
            ],
            "provider": "tavily",
            "engine": "tavily"
        }"#;
        let sr: WebSearchResponse = serde_json::from_str(search_raw).unwrap();
        assert_eq!(sr.results.len(), 1);
        assert_eq!(sr.engine, "tavily");
    }
}
