//! What the page may call, one file per area. Each area adds its own `pub mod` line under its mark.

// mod: settings
pub mod settings;
// mod: terminals
pub mod terminals;
// mod: clients
pub mod clients;
// mod: sources
pub mod launch;
pub mod sources;
// mod: sessions
pub mod sessions;
// mod: usage
pub mod usage;
// mod: quota
pub mod quota;
// mod: link
pub mod link;
// mod: story
pub mod story;
// mod: features
pub mod setup;
// mod: mas
pub mod mas;
pub mod shift;
// the person signed in through the app, and their team spaces
pub mod team;
// mod: tray
pub mod tray;
