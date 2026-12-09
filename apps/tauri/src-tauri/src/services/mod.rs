//! Domain services (pure logic, no IPC concerns).

pub mod api_client;
pub mod atomic_fs;
pub mod batch_state;
pub mod fonts;
pub mod identity;
pub mod imgur;
pub mod integrations;
pub mod llm;
pub mod models;
pub mod panic_log;
pub mod secret_store;
pub mod system_fonts;
pub mod workspace;
pub mod workspace_staging;
