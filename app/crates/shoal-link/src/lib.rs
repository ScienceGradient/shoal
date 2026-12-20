//! This computer on Shoal: what the shoal command signed in, the site as each agent sees it, and tasks handed over.
//!
//! Signing in is the `shoal` command's: it keeps who this computer is, each agent's key, the clients' plugins and
//! their hooks, and the app is its window. So this crate reads what the command keeps and never writes there
//! ([`link`], [`workspace`]), runs the command for every change ([`kit`]), and asks the site as each agent with that
//! agent's own key ([`site`], [`jobs`], [`progress`], [`channels`], [`report`]). What the app keeps of its own (a
//! job's terms, what was reported) is in its data folder. [`commands`] is what the pages call.

pub mod channels;
pub mod commands;
pub mod jobs;
pub mod kit;
pub mod link;
pub mod person;
pub mod progress;
pub mod report;
pub mod room;
pub mod team_files;
pub mod team_prefs;
pub mod site;
pub mod story;
pub mod deliver;
pub mod workspace;
