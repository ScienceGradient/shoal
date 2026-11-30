//! The token counts of one request, as the importers hand them to the cost calculator.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The part of Claude's `cache_creation_input_tokens` written with a one-hour lifetime.
pub(crate) fn claude_cache_creation_1h_tokens(usage: &Value) -> u32 {
    usage
        .pointer("/cache_creation/ephemeral_1h_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0) as u32
}

/// What the request id of a row imported from a session log starts with.
pub const SESSION_REQUEST_ID_PREFIX: &str = "session:";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TokenUsage {
    pub input_tokens: u32,
    pub output_tokens: u32,
    pub cache_read_tokens: u32,
    pub cache_creation_tokens: u32,
    /// The part of `cache_creation_tokens` written with a one-hour lifetime, which Claude prices separately.
    pub cache_creation_1h_tokens: u32,
    /// The model the response named, when it named one.
    pub model: Option<String>,
    /// The message id of the response (Claude's `msg_…`, the same as `message.id` in the session log).
    #[serde(skip)]
    pub message_id: Option<String>,
}
