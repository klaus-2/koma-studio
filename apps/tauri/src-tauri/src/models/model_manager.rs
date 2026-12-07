use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopModelDownloadPayload {
    pub id: String,
    pub name: String,
    pub version: String,
    pub download_url: String,
    #[serde(rename = "checksumSHA256", alias = "checksumSha256")]
    pub checksum_sha256: String,
    pub expected_download_bytes: u64,
    pub required_disk_bytes: u64,
    pub source_language: Option<String>,
    pub install_strategy: Option<String>,
    pub runtime_family: Option<String>,
    pub backend_install_endpoint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopModelImportOnnxPayload {
    pub id: String,
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopDiskSpaceInfo {
    pub free_bytes: u64,
    pub total_bytes: u64,
    pub path: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ModelInstallStatus {
    Installed,
    Incomplete,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopModelManifest {
    #[serde(rename = "modelId")]
    pub model_id: String,
    pub version: String,
    #[serde(rename = "installedAt")]
    pub installed_at: String,
    #[serde(rename = "checksumSHA256", alias = "checksumSha256")]
    pub checksum_sha256: String,
    pub status: ModelInstallStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default)]
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInstalledModelRecord {
    pub model_id: String,
    pub version: String,
    pub installed_at: String,
    #[serde(rename = "checksumSHA256", alias = "checksumSha256")]
    pub checksum_sha256: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_languages: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    pub model_dir: String,
    pub manifest_path: String,
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub present_files: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_files: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRemoteModelUpdateCheckResult {
    pub model_id: String,
    #[serde(rename = "installedChecksumSHA256", alias = "installedChecksumSha256")]
    pub installed_checksum_sha256: Option<String>,
    #[serde(rename = "remoteChecksumSHA256", alias = "remoteChecksumSha256")]
    pub remote_checksum_sha256: Option<String>,
    pub registry_version: String,
    pub checked: bool,
    pub update_available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelQueueResult {
    pub queued: bool,
    pub queue_length: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "type"
)]
pub enum ModelManagerEvent {
    Queued {
        model_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        queue_length: Option<usize>,
    },
    Started {
        model_id: String,
        attempt: u32,
    },
    Progress {
        model_id: String,
        bytes_downloaded: u64,
        #[serde(default)]
        total_bytes: Option<u64>,
        speed_bytes_per_second: u64,
        #[serde(default)]
        percent: Option<f64>,
        attempt: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        current_file: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        files_completed: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        files_total: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        eta_seconds: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        phase: Option<String>,
    },
    Verifying {
        model_id: String,
    },
    Completed {
        model_id: String,
        version: String,
        installed_at: String,
    },
    Failed {
        model_id: String,
        message: String,
        attempt: u32,
        will_retry: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<String>,
    },
    Cancelled {
        model_id: String,
    },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ModelTransferPhase {
    Validating,
    Copying,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelTransferProgress {
    pub phase: ModelTransferPhase,
    pub transferred: u64,
    pub total: u64,
    pub percent: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopModelStorageConfig {
    pub path: String,
    pub default_path: String,
    pub is_custom: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopModelStorageChangeResult {
    pub cancelled: bool,
    pub changed: bool,
    pub config: DesktopModelStorageConfig,
    pub sidecar_restarted: bool,
}
