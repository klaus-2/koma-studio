use std::collections::HashMap;

use serde::{Deserialize, Serialize};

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
    pub inline_rescued: bool,
}

#[derive(Debug, Clone)]
pub struct AiHealthStatus {
    pub reachable: bool,
    pub models_count: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct EmbeddingBatchOutput {
    pub vectors: Vec<Vec<f32>>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DecisionQuestionSpec {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub instructions: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub criteria: Option<serde_json::Value>,
}

impl DecisionQuestionSpec {
    pub fn choice(instructions: impl Into<String>, options: &[(&str, Option<&str>)]) -> Self {
        let mut map = serde_json::Map::new();
        for &(key, desc) in options {
            let val = match desc {
                Some(d) => serde_json::Value::String(d.to_string()),
                None => serde_json::Value::Null,
            };
            map.insert(key.to_string(), val);
        }
        Self {
            kind: "choice",
            instructions: instructions.into(),
            criteria: Some(serde_json::Value::Object(map)),
        }
    }

    pub fn noul(instructions: impl Into<String>) -> Self {
        Self {
            kind: "noul",
            instructions: instructions.into(),
            criteria: None,
        }
    }

    #[allow(dead_code)]
    pub fn score(instructions: impl Into<String>, criteria: Option<serde_json::Value>) -> Self {
        Self {
            kind: "score",
            instructions: instructions.into(),
            criteria,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct DecisionAnswer {
    #[serde(rename = "type")]
    #[allow(dead_code)]
    pub kind: String,
    #[serde(default)]
    pub choice: Option<String>,
    #[serde(default)]
    pub noul: Option<f32>,
    #[serde(default)]
    #[allow(dead_code)]
    pub score: Option<f32>,
    #[serde(default)]
    #[allow(dead_code)]
    pub confidence: Option<f32>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DecisionResult {
    pub model: String,
    pub provider: String,
    pub answers: HashMap<String, DecisionAnswer>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DecisionModelInfo {
    #[allow(dead_code)]
    pub id: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub provider: String,
    #[serde(default)]
    pub available: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WebSearchHit {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub score: Option<f32>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WebSearchResponse {
    #[serde(default)]
    #[allow(dead_code)]
    pub query: String,
    #[serde(default)]
    pub answer: Option<String>,
    #[serde(default)]
    pub results: Vec<WebSearchHit>,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub engine: String,
}

#[derive(Debug, Clone)]
pub struct SpeechAudio {
    pub bytes: Vec<u8>,
    #[allow(dead_code)]
    pub content_type: String,
    pub file_ext: String,
}
