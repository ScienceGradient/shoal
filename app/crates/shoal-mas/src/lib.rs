//! A problem on this computer that several agents work on at once, a route each
//!
//! A project is a git repository on the local forge (`forge`), a route one of its branches with a worktree of its own
//! (`local_mas`), and a scheduler carries out the plan the person wrote: `schedule` decides the next step, `commands`
//! takes it. Starting a client in a terminal is the shell's, handed in as a `Starter`.

mod commands;
pub mod forge;
pub mod local_mas;
pub mod schedule;
pub mod shift;

pub use commands::*;
