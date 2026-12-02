use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use reqwest::{Client, StatusCode};
use serde::{de::DeserializeOwned, Deserialize, Serialize};

use crate::config::AppConfig;

pub use crate::ai::inline_tools::{
    parse_json_fenced, rescue_inline_tool_calls, strip_think_tags, strip_tool_call_tags,
};
pub use crate::ai::types::*;

const CAPABILITY_COOLDOWN_SECS: u64 = 300;

#[derive(Debug, Clone)]
struct CooldownGate {
    enabled: bool,
    disabled_until: Arc<Mutex<Option<Instant>>>,
}

impl CooldownGate {
    fn new(enabled: bool) -> Self {
        Self {
            enabled,
            disabled_until: Arc::new(Mutex::new(None)),
        }
    }

    fn is_available(&self) -> bool {
        if !self.enabled {
            return false;
        }
        let guard = self.disabled_until.lock().expect("cooldown mutex poisoned");
        match *guard {
            Some(until) => Instant::now() >= until,
            None => true,
        }
    }

    fn trip(&self) {
        let mut guard = self.disabled_until.lock().expect("cooldown mutex poisoned");
        *guard = Some(Instant::now() + Duration::from_secs(CAPABILITY_COOLDOWN_SECS));
    }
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
pub struct AiClient {
    http: Client,
    base_url: String,
    api_key: Option<String>,
    chat_model: String,
    embed_model: String,
    decision_model: String,
    search_engine: Option<String>,
    tts_model: String,
    tts_voice: String,
    embed_gate: CooldownGate,
    decision_gate: CooldownGate,
    search_gate: CooldownGate,
    tts_gate: CooldownGate,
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
    #[serde(default)]
    model: Option<String>,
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

#[derive(Serialize)]
struct DecisionApiRequest<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<&'a str>,
    state: &'a str,
    questions: &'a HashMap<String, DecisionQuestionSpec>,
}

#[derive(Deserialize)]
struct DecisionModelsListResponse {
    #[serde(default)]
    data: Vec<DecisionModelInfo>,
}

#[derive(Serialize)]
struct SearchApiRequest<'a> {
    query: &'a str,
    max_results: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    topic: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    engine: Option<&'a str>,
}

#[derive(Deserialize)]
struct SearchEngineEntry {
    #[serde(default)]
    engine: Option<String>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    usable: Option<bool>,
    #[serde(default)]
    enabled: Option<bool>,
}

#[derive(Serialize)]
struct SpeechApiRequest<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<&'a str>,
    input: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    voice: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_format: Option<&'a str>,
}

impl AiClient {
    pub fn from_config(cfg: &AppConfig) -> Result<Self> {
        let http = Client::builder()
            .timeout(Duration::from_secs(cfg.ai_timeout_secs))
            .build()
            .context("failed to build reqwest client for local AI")?;

        let trimmed_embed = cfg.ai_embed_model.trim().to_string();
        let embed_enabled = !trimmed_embed.is_empty()
            && !trimmed_embed.eq_ignore_ascii_case("none")
            && !trimmed_embed.eq_ignore_ascii_case("disabled");

        Ok(Self {
            http,
            base_url: cfg.ai_api_base_url.trim_end_matches('/').to_string(),
            api_key: cfg.ai_api_key.clone(),
            chat_model: cfg.ai_chat_model.clone(),
            embed_model: trimmed_embed,
            decision_model: cfg.ai_decision_model.clone(),
            search_engine: cfg.ai_search_engine.clone(),
            tts_model: cfg.ai_tts_model.clone(),
            tts_voice: cfg.ai_tts_voice.clone(),
            embed_gate: CooldownGate::new(embed_enabled),
            decision_gate: CooldownGate::new(cfg.ai_decisions_enabled),
            search_gate: CooldownGate::new(cfg.ai_search_enabled),
            tts_gate: CooldownGate::new(cfg.ai_tts_enabled),
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn chat_model(&self) -> &str {
        &self.chat_model
    }

    pub fn embed_model(&self) -> &str {
        if self.embed_gate.enabled {
            &self.embed_model
        } else {
            "disabled"
        }
    }

    pub fn tts_voice(&self) -> &str {
        &self.tts_voice
    }

    pub fn embeddings_likely_available(&self) -> bool {
        self.embed_gate.is_available()
    }

    pub fn decisions_likely_available(&self) -> bool {
        self.decision_gate.is_available()
    }

    pub fn search_likely_available(&self) -> bool {
        self.search_gate.is_available()
    }

    pub fn tts_likely_available(&self) -> bool {
        self.tts_gate.is_available()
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
        task_type: Option<&str>,
    ) -> Result<(StatusCode, String)> {
        let endpoint = format!("{}/chat/completions", self.base_url);
        let backoffs_ms = [1000_u64, 2500_u64];

        let mut attempt = 0usize;
        loop {
            let mut req = self.apply_auth(self.http.post(&endpoint).json(body));
            if let Some(tt) = task_type {
                req = req.header("X-FreeLLM-Task-Type", tt);
            }

            match req.send().await {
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
                    return Err(err)
                        .with_context(|| format!("failed to contact chat endpoint {endpoint}"));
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
        self.chat_with_options(messages, None, None, temperature, max_tokens)
            .await
    }

    pub async fn chat_with_options(
        &self,
        messages: &[ChatMessage],
        model_override: Option<&str>,
        task_type: Option<&str>,
        temperature: f32,
        max_tokens: u32,
    ) -> Result<String> {
        let model = model_override.unwrap_or(&self.chat_model);
        let body = ChatCompletionRequest {
            model,
            messages,
            temperature,
            max_tokens,
            tools: None,
            tool_choice: None,
        };

        let (status, text) = self.post_chat_raw(&body, task_type).await?;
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

        let content = strip_tool_call_tags(&strip_think_tags(&raw_content));
        if content.is_empty() {
            anyhow::bail!("AI chat model returned empty content");
        }

        Ok(content)
    }

    pub async fn chat_with_tools(
        &self,
        messages: &[ChatMessage],
        tools: &[ToolDefinition],
        model_override: Option<&str>,
        task_type: Option<&str>,
        temperature: f32,
        max_tokens: u32,
    ) -> Result<ChatTurnResponse> {
        let (tools_opt, choice_opt) = if tools.is_empty() {
            (None, None)
        } else {
            (Some(tools), Some("auto"))
        };

        let model = model_override.unwrap_or(&self.chat_model);
        let body = ChatCompletionRequest {
            model,
            messages,
            temperature,
            max_tokens,
            tools: tools_opt,
            tool_choice: choice_opt,
        };

        let (status, text) = self.post_chat_raw(&body, task_type).await?;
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

        let raw_text = choice
            .message
            .content
            .map(|c| strip_think_tags(&c))
            .filter(|c| !c.is_empty());

        let native_tool_calls = choice.message.tool_calls.unwrap_or_default();
        if !native_tool_calls.is_empty() {
            let cleaned_content = raw_text
                .map(|t| strip_tool_call_tags(&t))
                .filter(|t| !t.is_empty());
            return Ok(ChatTurnResponse {
                content: cleaned_content,
                tool_calls: native_tool_calls,
                inline_rescued: false,
            });
        }

        // Rescue Qwen3 XML / Hermes inline <tool_call> blocks emitted inside content.
        if let Some(ref text_body) = raw_text {
            let (remaining, rescued) = rescue_inline_tool_calls(text_body);
            if !rescued.is_empty() {
                return Ok(ChatTurnResponse {
                    content: remaining,
                    tool_calls: rescued,
                    inline_rescued: true,
                });
            }
        }

        let cleaned_content = raw_text
            .map(|t| strip_tool_call_tags(&t))
            .filter(|t| !t.is_empty());

        if cleaned_content.is_none() {
            anyhow::bail!("AI chat model returned empty content and no tool_calls");
        }

        Ok(ChatTurnResponse {
            content: cleaned_content,
            tool_calls: Vec::new(),
            inline_rescued: false,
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
        Ok(self.embed_batch_with_meta(inputs).await?.vectors)
    }

    pub async fn embed_batch_with_meta(&self, inputs: &[String]) -> Result<EmbeddingBatchOutput> {
        if inputs.is_empty() {
            return Ok(EmbeddingBatchOutput {
                vectors: Vec::new(),
                model: None,
            });
        }
        if !self.embed_gate.is_available() {
            anyhow::bail!("embeddings disabled or in cooldown");
        }

        let endpoint = format!("{}/embeddings", self.base_url);
        let body = EmbeddingRequest {
            model: &self.embed_model,
            input: inputs,
        };

        let mut retried_429 = false;
        let resp = loop {
            match self
                .apply_auth(self.http.post(&endpoint).json(&body))
                .send()
                .await
            {
                Ok(r) if r.status() == StatusCode::TOO_MANY_REQUESTS && !retried_429 => {
                    retried_429 = true;
                    let wait_secs = parse_retry_after_secs(r.headers()).unwrap_or(2).min(8);
                    tokio::time::sleep(Duration::from_secs(wait_secs)).await;
                }
                Ok(r) => break r,
                Err(err) => {
                    self.embed_gate.trip();
                    return Err(err).with_context(|| {
                        format!("failed to contact embedding endpoint {endpoint}")
                    });
                }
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
                    | StatusCode::SERVICE_UNAVAILABLE
            ) {
                self.embed_gate.trip();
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

        Ok(EmbeddingBatchOutput {
            vectors: items.into_iter().map(|i| i.embedding).collect(),
            model: parsed.model,
        })
    }

    pub async fn decide(
        &self,
        state_text: &str,
        questions: &HashMap<String, DecisionQuestionSpec>,
    ) -> Result<DecisionResult> {
        if !self.decision_gate.is_available() {
            anyhow::bail!("decisions endpoint disabled or in cooldown");
        }
        let endpoint = format!("{}/decisions", self.base_url);
        let model_opt = Some(self.decision_model.as_str()).filter(|m| !m.is_empty());
        let body = DecisionApiRequest {
            model: model_opt,
            state: state_text,
            questions,
        };

        let resp = match self
            .apply_auth(self.http.post(&endpoint).json(&body))
            .timeout(Duration::from_secs(20))
            .send()
            .await
        {
            Ok(r) => r,
            Err(err) => {
                self.decision_gate.trip();
                return Err(err)
                    .with_context(|| format!("failed contacting decisions endpoint {endpoint}"));
            }
        };

        let status = resp.status();
        let text = resp.text().await.context("failed reading decision response")?;
        if !status.is_success() {
            if matches!(
                status,
                StatusCode::NOT_FOUND
                    | StatusCode::METHOD_NOT_ALLOWED
                    | StatusCode::NOT_IMPLEMENTED
                    | StatusCode::SERVICE_UNAVAILABLE
            ) {
                self.decision_gate.trip();
            }
            anyhow::bail!("decisions error HTTP {status}: {text}");
        }

        serde_json::from_str::<DecisionResult>(&text)
            .with_context(|| format!("invalid decision JSON: {text}"))
    }

    pub async fn list_decision_models(&self) -> Result<Vec<DecisionModelInfo>> {
        let endpoint = format!("{}/decisions/models", self.base_url);
        let resp = self
            .apply_auth(self.http.get(&endpoint))
            .timeout(Duration::from_secs(5))
            .send()
            .await?;
        if !resp.status().is_success() {
            anyhow::bail!("GET /decisions/models HTTP {}", resp.status());
        }
        let parsed: DecisionModelsListResponse = resp.json().await?;
        Ok(parsed.data)
    }

    pub async fn web_search(
        &self,
        query: &str,
        max_results: usize,
        topic: Option<&str>,
    ) -> Result<WebSearchResponse> {
        if !self.search_gate.is_available() {
            anyhow::bail!("search endpoint disabled or in cooldown");
        }
        let endpoint = format!("{}/search", self.base_url);
        let body = SearchApiRequest {
            query,
            max_results: max_results.clamp(1, 8),
            topic,
            engine: self.search_engine.as_deref(),
        };

        let resp = match self
            .apply_auth(self.http.post(&endpoint).json(&body))
            .timeout(Duration::from_secs(20))
            .send()
            .await
        {
            Ok(r) => r,
            Err(err) => {
                self.search_gate.trip();
                return Err(err)
                    .with_context(|| format!("failed contacting search endpoint {endpoint}"));
            }
        };

        let status = resp.status();
        let text = resp.text().await.context("failed reading search response")?;
        if !status.is_success() {
            if matches!(
                status,
                StatusCode::NOT_FOUND
                    | StatusCode::METHOD_NOT_ALLOWED
                    | StatusCode::NOT_IMPLEMENTED
                    | StatusCode::SERVICE_UNAVAILABLE
            ) {
                self.search_gate.trip();
            }
            anyhow::bail!("search error HTTP {status}: {text}");
        }

        serde_json::from_str::<WebSearchResponse>(&text)
            .with_context(|| format!("invalid search JSON: {text}"))
    }

    pub async fn list_search_engines(&self) -> Result<Vec<String>> {
        let endpoint = format!("{}/search/engines", self.base_url);
        let resp = self
            .apply_auth(self.http.get(&endpoint))
            .timeout(Duration::from_secs(5))
            .send()
            .await?;
        if !resp.status().is_success() {
            anyhow::bail!("GET /search/engines HTTP {}", resp.status());
        }
        let entries: Vec<SearchEngineEntry> = resp.json().await?;
        Ok(entries
            .into_iter()
            .filter(|e| e.usable.unwrap_or(true) && e.enabled.unwrap_or(true))
            .filter_map(|e| e.engine.or(e.id).or(e.name))
            .collect())
    }

    pub async fn text_to_speech(
        &self,
        input: &str,
        voice_override: Option<&str>,
        response_format: Option<&str>,
    ) -> Result<SpeechAudio> {
        if !self.tts_gate.is_available() {
            anyhow::bail!("audio speech endpoint disabled or in cooldown");
        }
        let endpoint = format!("{}/audio/speech", self.base_url);
        let model_opt = Some(self.tts_model.as_str()).filter(|m| !m.is_empty());
        let voice = voice_override.unwrap_or(&self.tts_voice);
        let voice_opt = Some(voice).filter(|v| !v.is_empty());
        let format = response_format.unwrap_or("mp3");

        let body = SpeechApiRequest {
            model: model_opt,
            input,
            voice: voice_opt,
            response_format: Some(format),
        };

        let resp = match self
            .apply_auth(self.http.post(&endpoint).json(&body))
            .timeout(Duration::from_secs(45))
            .send()
            .await
        {
            Ok(r) => r,
            Err(err) => {
                self.tts_gate.trip();
                return Err(err)
                    .with_context(|| format!("failed contacting audio/speech endpoint {endpoint}"));
            }
        };

        let status = resp.status();
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("audio/mpeg")
            .to_string();

        if !status.is_success() {
            let err_text = resp.text().await.unwrap_or_default();
            if matches!(
                status,
                StatusCode::NOT_FOUND
                    | StatusCode::METHOD_NOT_ALLOWED
                    | StatusCode::NOT_IMPLEMENTED
                    | StatusCode::SERVICE_UNAVAILABLE
            ) {
                self.tts_gate.trip();
            }
            anyhow::bail!("audio/speech error HTTP {status}: {err_text}");
        }

        let bytes = resp.bytes().await?.to_vec();
        if bytes.is_empty() {
            anyhow::bail!("audio/speech returned empty audio body");
        }

        let file_ext = if content_type.contains("wav") {
            "wav"
        } else if content_type.contains("ogg") || content_type.contains("opus") {
            "ogg"
        } else {
            "mp3"
        }
        .to_string();

        Ok(SpeechAudio {
            bytes,
            content_type,
            file_ext,
        })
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

fn parse_retry_after_secs(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
}
