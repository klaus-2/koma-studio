pub mod admin_commands;
pub mod commands;
pub mod formatting;
pub mod handler;
pub mod interactions;
pub mod prompts;
pub mod release_commands;
pub mod releases;

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::Mutex;

use crate::ai::{AiClient, ChatMessage};
use crate::config::AppConfig;
use crate::github::GitHubClient;
use crate::moderation::Moderator;
use crate::rag::RagStore;
use crate::ui_atlas::UiAtlas;

const MAX_MEMORY_CHANNELS: usize = 256;

pub struct BotState {
    pub config: AppConfig,
    pub ai: Arc<AiClient>,
    pub rag: Arc<RagStore>,
    pub github: Arc<GitHubClient>,
    pub moderator: Arc<Moderator>,
    pub ui_atlas: Arc<UiAtlas>,
    pub started_at: Instant,
    pub channel_memory: Mutex<HashMap<u64, VecDeque<ChatMessage>>>,
    pub user_cooldowns: Mutex<HashMap<u64, Instant>>,
    pub bot_user_id: AtomicU64,
    pub status_task_started: AtomicBool,
    pub rag_sync_task_started: AtomicBool,
    pub release_watcher_task_started: AtomicBool,
}

impl BotState {
    pub fn new(
        config: AppConfig,
        ai: Arc<AiClient>,
        rag: Arc<RagStore>,
        github: Arc<GitHubClient>,
        moderator: Arc<Moderator>,
        ui_atlas: Arc<UiAtlas>,
    ) -> Self {
        Self {
            config,
            ai,
            rag,
            github,
            moderator,
            ui_atlas,
            started_at: Instant::now(),
            channel_memory: Mutex::new(HashMap::new()),
            user_cooldowns: Mutex::new(HashMap::new()),
            bot_user_id: AtomicU64::new(0),
            status_task_started: AtomicBool::new(false),
            rag_sync_task_started: AtomicBool::new(false),
            release_watcher_task_started: AtomicBool::new(false),
        }
    }

    pub fn set_bot_user_id(&self, id: u64) {
        self.bot_user_id.store(id, Ordering::Release);
    }

    pub fn bot_user_id(&self) -> u64 {
        self.bot_user_id.load(Ordering::Acquire)
    }

    pub async fn check_and_record_cooldown(&self, user_id: u64, is_staff: bool) -> Option<u64> {
        let secs = self.config.user_cooldown_secs;
        if is_staff || secs == 0 {
            return None;
        }
        let window = Duration::from_secs(secs);
        let now = Instant::now();
        let mut guard = self.user_cooldowns.lock().await;
        if guard.len() > 1000 {
            guard.retain(|_, ts| now.duration_since(*ts) < window);
        }
        if let Some(&last) = guard.get(&user_id) {
            let elapsed = now.duration_since(last);
            if elapsed < window {
                let remaining = (window - elapsed).as_secs().max(1);
                return Some(remaining);
            }
        }
        guard.insert(user_id, now);
        None
    }

    pub async fn recent_history(&self, channel_id: u64) -> Vec<ChatMessage> {
        let guard = self.channel_memory.lock().await;
        guard
            .get(&channel_id)
            .map(|q| q.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub async fn push_history(&self, channel_id: u64, msg: ChatMessage) {
        let mut guard = self.channel_memory.lock().await;
        if !guard.contains_key(&channel_id) && guard.len() >= MAX_MEMORY_CHANNELS {
            if let Some(&evict_key) = guard.keys().next() {
                guard.remove(&evict_key);
            }
        }
        let q = guard.entry(channel_id).or_default();
        if q.len() >= 10 {
            q.pop_front();
        }
        q.push_back(msg);
    }
}
