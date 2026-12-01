use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use reqwest::{Client, StatusCode};
use serde::{de::DeserializeOwned, Deserialize, Serialize};

const EMBED_COOLDOWN_SECS: u64 = 300;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolFunctionCall {
    pub name: String,
    #[serde(default)]
    pub arguments: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    #[serde(rename = "type", default = "default_tool_type")]
    pub kind: String,
    pub function: ToolFunctionCall,
}

fn default_tool_type() -> String {
    "function".to_string()
}

#[derive(Debug, Clone, Serialize)]
pub struct ToolFunctionDef {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

#[derive(Debug, Clone, Serialize)]
pub struct ToolDefinition {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub function: ToolFunctionDef,
}

impl ToolDefinition {
    pub fn function(
        name: impl Into<String>,
        description: impl Into<String>,
        parameters: serde_json::Value,
    ) -> Self {
        Self {
            kind: "function",
            function: ToolFunctionDef {
                name: name.into(),
                description: description.into(),
                parameters,
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

impl ChatMessage {
    pub fn system(content: impl Into<String>) -> Self {
        Self {
            role: "system".to_string(),
            content: Some(content.into()),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        }
    }

    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: "user".to_string(),
            content: Some(content.into()),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        }
    }

    pub fn assistant(content: impl Into<String>) -> Self {
        Self {
            role: "assistant".to_string(),
            content: Some(content.into()),
            tool_calls: None,
            tool_call_id: None,
            name: None,
        }
    }

    pub fn assistant_with_tool_calls(
        content: Option<String>,
        tool_calls: Vec<ToolCall>,
    ) -> Self {
        Self {
            role: "assistant".to_string(),
            content,
            tool_calls: Some(tool_calls),
            tool_call_id: None,
            name: None,
        }
    }

    pub fn tool_result(
        tool_call_id: impl Into<String>,
        name: impl Into<String>,
        content: impl Into<String>,
    ) -> Self {
        Self {
            role: "tool".to_string(),
            content: Some(content.into()),
            tool_calls: None,
            tool_call_id: Some(tool_call_id.into()),
            name: Some(name.into()),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ChatTurnResponse {
    pub content: Option<String>,
    pub tool_calls: Vec<ToolCall>,
}

#[derive(Debug)]
struct ToolsUnsupportedError(String);

impl std::fmt::Display for ToolsUnsupportedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "tools unsupported by upstream AI endpoint: {}", self.0)
    }
}

impl std::error::Error for ToolsUnsupportedError {}

pub fn is_tools_unsupported_error(err: &anyhow::Error) -> bool {
    err.downcast_ref::<ToolsUnsupportedError>().is_some()
}

#[derive(Debug, Clone)]
pub struct AiHealthStatus {
    pub reachable: bool,
    pub models_count: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AiClient {
    http: Client,
    base_url: String,
    api_key: Option<String>,
    chat_model: String,
    embed_model: String,
    embed_enabled: bool,
    embed_disabled_until: Arc<Mutex<Option<Instant>>>,
}

#[derive(Serialize)]
struct ChatCompletionRequest<'a> {
    model: &'a str,
    messages: &'a [ChatMessage],
    temperature: f32,
    max_tokens: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    tools: Option<&'a [ToolDefinition]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_choice: Option<&'a str>,
}

#[derive(Deserialize)]
struct ChatCompletionResponse {
    choices: Vec<ChatChoice>,
}

#[derive(Deserialize)]
struct ChatChoice {
    message: ChatChoiceMessage,
}

#[derive(Deserialize)]
struct ChatChoiceMessage {
    content: Option<String>,
    #[serde(default)]
    tool_calls: Option<Vec<ToolCall>>,
}

#[derive(Serialize)]
struct EmbeddingRequest<'a> {
    model: &'a str,
    input: &'a [String],
}

#[derive(Deserialize)]
struct EmbeddingResponse {
    data: Vec<EmbeddingItem>,
}

#[derive(Deserialize)]
struct EmbeddingItem {
    index: usize,
    embedding: Vec<f32>,
}

#[derive(Deserialize)]
struct ModelsListResponse {
    data: Option<Vec<serde_json::Value>>,
}

impl AiClient {
    pub fn new(
        base_url: String,
        api_key: Option<String>,
        chat_model: String,
        embed_model: String,
        timeout_secs: u64,
    ) -> Result<Self> {
        let http = Client::builder()
            .timeout(Duration::from_secs(timeout_secs))
            .build()
            .context("failed to build reqwest client for local AI")?;

        let trimmed_embed = embed_model.trim().to_string();
        let embed_enabled = !trimmed_embed.is_empty()
            && !trimmed_embed.eq_ignore_ascii_case("none")
            && !trimmed_embed.eq_ignore_ascii_case("disabled");

        Ok(Self {
            http,
            base_url: base_url.trim_end_matches('/').to_string(),
            api_key,
            chat_model,
            embed_model: trimmed_embed,
            embed_enabled,
            embed_disabled_until: Arc::new(Mutex::new(None)),
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn chat_model(&self) -> &str {
        &self.chat_model
    }

    pub fn embed_model(&self) -> &str {
        if self.embed_enabled {
            &self.embed_model
        } else {
            "disabled"
        }
    }

    pub fn embeddings_likely_available(&self) -> bool {
        if !self.embed_enabled {
            return false;
        }
        let guard = self
            .embed_disabled_until
            .lock()
            .expect("embed cooldown mutex poisoned");
        match *guard {
            Some(until) => Instant::now() >= until,
            None => true,
        }
    }

    fn trip_embed_cooldown(&self) {
        let mut guard = self
            .embed_disabled_until
            .lock()
            .expect("embed cooldown mutex poisoned");
        *guard = Some(Instant::now() + Duration::from_secs(EMBED_COOLDOWN_SECS));
    }

    fn apply_auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match &self.api_key {
            Some(key) if !key.is_empty() => req.bearer_auth(key),
            _ => req,
        }
    }

    async fn post_chat_raw(
        &self,
        body: &ChatCompletionRequest<'_>,
    ) -> Result<(StatusCode, String)> {
        let endpoint = format!("{}/chat/completions", self.base_url);
        let backoffs_ms = [1000_u64, 2500_u64];

        let mut attempt = 0usize;
        loop {
            let send_res = self
                .apply_auth(self.http.post(&endpoint).json(body))
                .send()
                .await;

            match send_res {
                Ok(resp) => {
                    let status = resp.status();
                    let text = resp
                        .text()
                        .await
                        .context("failed reading chat completion body")?;

                    if matches!(
                        status,
                        StatusCode::TOO_MANY_REQUESTS
                            | StatusCode::BAD_GATEWAY
                            | StatusCode::SERVICE_UNAVAILABLE
                            | StatusCode::GATEWAY_TIMEOUT
                    ) && attempt < backoffs_ms.len()
                    {
                        tokio::time::sleep(Duration::from_millis(backoffs_ms[attempt])).await;
                        attempt += 1;
                        continue;
                    }
                    return Ok((status, text));
                }
                Err(err) => {
                    if attempt < backoffs_ms.len() {
                        tokio::time::sleep(Duration::from_millis(backoffs_ms[attempt])).await;
                        attempt += 1;
                        continue;
                    }
                    return Err(err).with_context(|| format!("failed to contact chat endpoint {endpoint}"));
                }
            }
        }
    }

    pub async fn chat(
        &self,
        messages: &[ChatMessage],
        temperature: f32,
        max_tokens: u32,
    ) -> Result<String> {
        let body = ChatCompletionRequest {
            model: &self.chat_model,
            messages,
            temperature,
            max_tokens,
            tools: None,
            tool_choice: None,
        };

        let (status, text) = self.post_chat_raw(&body).await?;
        if !status.is_success() {
            anyhow::bail!("chat completion error HTTP {status}: {text}");
        }

        let parsed: ChatCompletionResponse = serde_json::from_str(&text)
            .with_context(|| format!("invalid chat completion JSON: {text}"))?;

        let raw_content = parsed
            .choices
            .into_iter()
            .next()
            .and_then(|c| c.message.content)
            .unwrap_or_default();

        let content = strip_think_tags(&raw_content);
        if content.is_empty() {
            anyhow::bail!("AI chat model returned empty content");
        }

        Ok(content)
    }

    pub async fn chat_with_tools(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolDefinition],
        temperature: f32,
        max_tokens: u32,
    ) -> Result<ChatTurnResponse> {
        let (tools_opt, choice_opt) = if tools.is_empty() {
            (None, None)
        } else {
            (Some(tools), Some("auto"))
        };

        let body = ChatCompletionRequest {
            model: &self.chat_model,
            messages,
            temperature,
            max_tokens,
            tools: tools_opt,
            tool_choice: choice_opt,
        };

        let (status, text) = self.post_chat_raw(&body).await?;
        if !status.is_success() {
            let lower = text.to_ascii_lowercase();
            let looks_unsupported = matches!(
                status,
                StatusCode::BAD_REQUEST
                    | StatusCode::UNPROCESSABLE_ENTITY
                    | StatusCode::NOT_IMPLEMENTED
            ) && (lower.contains("tool")
                || lower.contains("function")
                || lower.contains("unsupported")
                || lower.contains("not support"));

            if looks_unsupported {
                return Err(anyhow::Error::new(ToolsUnsupportedError(text)));
            }
            anyhow::bail!("chat completion error HTTP {status}: {text}");
        }

        let parsed: ChatCompletionResponse = serde_json::from_str(&text)
            .with_context(|| format!("invalid chat completion JSON: {text}"))?;

        let choice = parsed
            .choices
            .into_iter()
            .next()
            .context("AI chat model returned zero choices")?;

        let content = choice
            .message
            .content
            .map(|c| strip_think_tags(&c))
            .filter(|c| !c.is_empty());
        let tool_calls = choice.message.tool_calls.unwrap_or_default();

        if content.is_none() && tool_calls.is_empty() {
            anyhow::bail!("AI chat model returned empty content and no tool_calls");
        }

        Ok(ChatTurnResponse {
            content,
            tool_calls,
        })
    }

    pub async fn chat_json<T: DeserializeOwned>(
        &self,
        messages: &[ChatMessage],
        temperature: f32,
        max_tokens: u32,
    ) -> Result<T> {
        let raw = self.chat(messages, temperature, max_tokens).await?;
        parse_json_fenced(&raw)
    }

    pub async fn embed_batch(&self, inputs: &[String]) -> Result<Vec<Vec<f32>>> {
        if inputs.is_empty() {
            return Ok(Vec::new());
        }
        if !self.embeddings_likely_available() {
            anyhow::bail!("embeddings disabled or in cooldown");
        }

        let endpoint = format!("{}/embeddings", self.base_url);
        let body = EmbeddingRequest {
            model: &self.embed_model,
            input: inputs,
        };

        let resp = match self
            .apply_auth(self.http.post(&endpoint).json(&body))
            .send()
            .await
        {
            Ok(r) => r,
            Err(err) => {
                self.trip_embed_cooldown();
                return Err(err)
                    .with_context(|| format!("failed to contact embedding endpoint {endpoint}"));
            }
        };

        let status = resp.status();
        let text = resp.text().await.context("failed reading embedding body")?;

        if !status.is_success() {
            if matches!(
                status,
                StatusCode::BAD_REQUEST
                    | StatusCode::NOT_FOUND
                    | StatusCode::METHOD_NOT_ALLOWED
                    | StatusCode::NOT_IMPLEMENTED
            ) {
                self.trip_embed_cooldown();
            }
            anyhow::bail!("embedding error HTTP {status}: {text}");
        }

        let parsed: EmbeddingResponse = serde_json::from_str(&text)
            .with_context(|| format!("invalid embedding response JSON: {text}"))?;

        let mut items = parsed.data;
        items.sort_by_key(|item| item.index);
        if items.len() != inputs.len() {
            anyhow::bail!(
                "embedding response count mismatch: expected {}, got {}",
                inputs.len(),
                items.len()
            );
        }

        Ok(items.into_iter().map(|i| i.embedding).collect())
    }

    pub async fn health_check(&self) -> AiHealthStatus {
        let endpoint = format!("{}/models", self.base_url);
        let req = self
            .apply_auth(self.http.get(&endpoint))
            .timeout(Duration::from_secs(5));

        match req.send().await {
            Ok(resp) if resp.status().is_success() => {
                let count = resp
                    .json::<ModelsListResponse>()
                    .await
                    .ok()
                    .and_then(|m| m.data)
                    .map(|d| d.len())
                    .unwrap_or(0);
                AiHealthStatus {
                    reachable: true,
                    models_count: count,
                    error: None,
                }
            }
            Ok(resp) => AiHealthStatus {
                reachable: false,
                models_count: 0,
                error: Some(format!("HTTP {}", resp.status())),
            },
            Err(err) => AiHealthStatus {
                reachable: false,
                models_count: 0,
                error: Some(err.to_string()),
            },
        }
    }
}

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
    use super::{parse_json_fenced, strip_think_tags, ToolCall};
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
    fn strips_think_blocks_cleanly() {
        assert_eq!(
            strip_think_tags("<think>\nstep 1\nstep 2\n</think>\n\nFinal answer."),
            "Final answer."
        );
        assert_eq!(
            strip_think_tags("Before <think>a</think> middle <think>b</think> after"),
            "Before  middle  after"
        );
        assert_eq!(strip_think_tags("Plain response"), "Plain response");
    }

    #[test]
    fn deserializes_openai_tool_call_json() {
        let raw = r#"{
            "id": "call_123",
            "type": "function",
            "function": {
                "name": "read_file_lines",
                "arguments": "{\"file_path\":\"CHANGELOG.md\",\"start_line\":1,\"end_line\":40}"
            }
        }"#;
        let call: ToolCall = serde_json::from_str(raw).unwrap();
        assert_eq!(call.id, "call_123");
        assert_eq!(call.function.name, "read_file_lines");
        assert!(call.function.arguments.contains("CHANGELOG.md"));
    }
}
