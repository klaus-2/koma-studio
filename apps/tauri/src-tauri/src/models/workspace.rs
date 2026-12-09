//! Workspace package models.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceAssetManifestEntry {
    pub id: String,
    pub path: String,
    pub file_name: String,
    pub mime_type: String,
    pub byte_length: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageManifestV1 {
    pub package_version: u8,
    pub exported_at: String,
    pub app: String,
    pub document_version: u8,
    pub document: Value,
    pub assets: Vec<WorkspaceAssetManifestEntry>,
}

#[cfg(test)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBinaryAssetPayload {
    pub id: String,
    pub path: String,
    pub file_name: String,
    pub mime_type: String,
    pub buffer: Vec<u8>,
}

#[cfg(test)]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackagePayload {
    pub manifest: WorkspacePackageManifestV1,
    pub assets: Vec<WorkspaceBinaryAssetPayload>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceAutosaveSaveResult {
    pub saved: bool,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceAutosaveClearResult {
    pub cleared: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceExportResult {
    pub cancelled: bool,
    pub file_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(transparent)]
pub struct WorkspaceAssetId(pub String);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(transparent)]
pub struct WorkspaceAssetToken(pub String);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceAssetSource {
    pub id: WorkspaceAssetId,
    pub path: String,
    pub file_name: String,
    pub mime_type: String,
    pub byte_length: u64,
    pub source_token: WorkspaceAssetToken,
    pub source_path: String,
}
