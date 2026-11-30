//! How much of each plan is used, and what is left behind a key.
//!
//! `subscription` reads a client's plan usage the way the caller chooses: as the client itself reports it (its
//! own usage command, what it wrote on disk, or `stdio_rpc`, its own server asked on stdio), or (`direct`) by
//! asking the vendor with the client's sign-in. `coding_plan` and `balance` ask what is left behind
//! a card's key, and `provider` is the one query a card makes of them. `usage_cache` keeps the last answer of
//! each for the tray.
//!
//! `rule` is the one rule about a plan's windows (names, lengths, when one is low, what will go unused) that the
//! page, the tray and the notices share; `reader` decides when the shell reads plans in the background; `history`
//! keeps what each window came to on disk; `notices` says when a person is told.

pub mod agy;
pub mod balance;
pub mod coding_plan;
pub mod direct;
pub mod history;
pub mod notices;
pub mod provider;
pub mod reader;
pub mod rule;
pub mod stdio_rpc;
pub mod subscription;
pub mod usage_cache;

pub use history::History;
pub use notices::{Notice, Wants};
pub use provider::{query_provider_usage, UsageData, UsageQuery, UsageResult};
pub use reader::Reader;
pub use subscription::{
    get_subscription_quota, reading_due, Ask, CredentialStatus, QuotaTier, Source,
    SubscriptionQuota,
};
pub use usage_cache::UsageCache;
