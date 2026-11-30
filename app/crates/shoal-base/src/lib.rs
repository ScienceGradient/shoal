//! What every part of the app stands on: where files live, the settings, the client list, the database, and the way out to the network

pub mod app_config;
pub mod config;
pub mod database;
pub mod env;
pub mod error;
pub mod http_client;
pub mod panic_hook;
pub mod settings;

pub use shoal_core::{atomic_write, say};

/// How a library tells the page something happened: the event's name and its payload, as the shell emits them.
pub type Emit = std::sync::Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;
