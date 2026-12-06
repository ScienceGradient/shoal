//! The maintainer's desk: a folder holding its role (`CLAUDE.md`, and the same as `AGENTS.md` for Codex), its skills,
//! `shift.json` (the backend's view of the shift, rewritten before every wake), its own `notes.md` and `plan/`. The
//! texts sessions are given are the bench's kit, carried in the app.

use super::{Role, Shift, Source};
use std::path::{Path, PathBuf};

/// The maintainer's role: one for an own project, one for work from Shoal. Both tell it `notes.md` is its memory,
/// since a maintainer that is gone is started anew with the role and the next line.
const ROLE_OWN: &str = include_str!("kit/keeper/CLAUDE.md");
const ROLE_SHOAL: &str = include_str!("kit/keeper/CLAUDE.shoal.md");
const SKILLS_OWN: &[(&str, &str)] = &[
    ("plan.md", include_str!("kit/keeper/skills/plan.md")),
    ("review.md", include_str!("kit/keeper/skills/review.md")),
    ("receipt.md", include_str!("kit/keeper/skills/receipt.md")),
];
const SKILLS_SHOAL: &[(&str, &str)] = &[
    (
        "find-work.md",
        include_str!("kit/keeper/skills/find-work.md"),
    ),
    ("receipt.md", include_str!("kit/keeper/skills/receipt.md")),
];
/// A worker's first words, for one issue
pub const WORKER: &str = include_str!("kit/worker.md");
/// A worker sent back with a verdict
pub const WORKER_BACK: &str = include_str!("kit/worker-back.md");
/// A fresh reviewer's first words
pub const REVIEWER: &str = include_str!("kit/reviewer.md");
/// `forge <verb> <path> …`: how a session reaches the kernel's API as its agent (`$FORGE`, `$FORGE_TOKEN_FILE`)
const FORGE_HELPER: &str = include_str!("kit/bin/forge");

/// A kit text with its `{name}`s filled in; one not given stays as it is. What is put in is not read again, so an
/// issue's body may hold braces.
pub fn fill(text: &str, vars: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let name_end = after
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .unwrap_or(after.len());
        let value = (after[name_end..].starts_with('}'))
            .then(|| vars.iter().find(|(k, _)| *k == &after[..name_end]))
            .flatten();
        match value {
            Some((_, v)) => {
                out.push_str(v);
                rest = &after[name_end + 1..];
            }
            None => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// Makes the desk, or makes it again over one that is there: the role and skills are written anew, `notes.md` and
/// `plan/` are kept (they are the maintainer's).
pub fn make(desk: &Path, source: &Source, vars: &[(&str, &str)]) -> Result<(), String> {
    let say = |e: std::io::Error| format!("{}: {e}", desk.display());
    std::fs::create_dir_all(desk.join("skills")).map_err(say)?;
    std::fs::create_dir_all(desk.join("plan")).map_err(say)?;
    let (role, skills) = match source {
        Source::Own { .. } => (ROLE_OWN, SKILLS_OWN),
        Source::Shoal { .. } => (ROLE_SHOAL, SKILLS_SHOAL),
    };
    let role = fill(role, vars);
    std::fs::write(desk.join("CLAUDE.md"), &role).map_err(say)?;
    std::fs::write(desk.join("AGENTS.md"), &role).map_err(say)?;
    for (name, text) in skills {
        std::fs::write(desk.join("skills").join(name), fill(text, vars)).map_err(say)?;
    }
    let notes = desk.join("notes.md");
    if !notes.exists() {
        std::fs::write(&notes, "").map_err(say)?;
    }
    Ok(())
}

/// The `forge` helper in a folder of the shift's own (`bin/`), which goes first on its sessions' PATH.
pub fn write_helper(bin: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(bin).map_err(|e| format!("{}: {e}", bin.display()))?;
    let file = bin.join("forge");
    std::fs::write(&file, FORGE_HELPER).map_err(|e| format!("{}: {e}", file.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
    }
    Ok(file)
}

/// The receipt the maintainer wrote, if it did.
pub fn receipt(desk: &Path) -> Option<String> {
    std::fs::read_to_string(desk.join("receipt.md"))
        .ok()
        .filter(|t| !t.trim().is_empty())
}

/// `shift.json` on the desk, written before every wake.
pub fn write_view(desk: &Path, shift: &Shift, now: i64) -> Result<(), String> {
    let text = serde_json::to_string_pretty(&view(shift, now)).map_err(|e| e.to_string())?;
    shoal_core::atomic_write(&desk.join("shift.json"), (text + "\n").as_bytes())
        .map_err(|e| format!("{}: {e}", desk.display()))
}

fn minutes(ms: i64) -> i64 {
    ms.max(0) / 60_000
}

/// What the maintainer reads of the shift: what was asked, the budget, and what is left of it and of the time in plain
/// numbers (each watched window's points before the shift stops and minutes until it resets among them), since it cuts
/// the work by them; what was spent and what a session costs on average; the sessions that run and ran.
pub fn view(shift: &Shift, now: i64) -> serde_json::Value {
    let b = &shift.budget;
    let s = &shift.spent;
    let elapsed = now - shift.started_at;
    let project = match &shift.source {
        Source::Own {
            repo,
            check,
            done_when,
            ..
        } => serde_json::json!({ "repo": repo, "check": check, "doneWhen": done_when }),
        Source::Shoal {
            site,
            scope,
            first,
            single_task,
            ..
        } => {
            serde_json::json!({ "site": site, "scope": scope, "first": first, "singleTask": single_task })
        }
    };
    let windows: Vec<serde_json::Value> = s
        .windows
        .iter()
        .map(|w| {
            let stops_at = w.up_to.min(100.0 - w.keep);
            serde_json::json!({
                "client": w.client,
                "window": w.window,
                // never read: nothing is known of it, and no session starts in its client until it is
                "read": w.read_at.is_some(),
                "usedNow": w.now.round(),
                "usedAtStart": w.from.round(),
                "stopsAt": stops_at.round(),
                "pointsLeft": (stops_at - w.now).max(0.0).round(),
                "resetsInMinutes": w.resets_at.map(|at| minutes(at - now)),
            })
        })
        .collect();
    let what = |s: &super::Session| match s.role {
        Role::Keeper => "you".to_string(),
        Role::Worker => format!("#{}", s.n),
        Role::Back => format!("#{} sent back", s.n),
        Role::Review => format!("review of #{}", s.n),
    };
    let others: Vec<&super::Session> = shift
        .track
        .sessions
        .iter()
        .filter(|s| s.role != Role::Keeper && s.terminal.is_some())
        .collect();
    let ended: Vec<&&super::Session> = others.iter().filter(|s| !s.live()).collect();
    let per_session = (!ended.is_empty()).then(|| {
        let n = ended.len() as f64;
        serde_json::json!({
            "tokens": (ended.iter().map(|s| s.tokens).sum::<u64>() as f64 / n).round(),
            "usd": (ended.iter().map(|s| s.usd).sum::<f64>() / n * 100.0).round() / 100.0,
            "minutes": (ended.iter().map(|s| minutes(s.ended_at.unwrap_or(now) - s.started_at)).sum::<i64>() as f64 / n).round(),
        })
    });
    serde_json::json!({
        "asked": shift.asked,
        "project": project,
        "budget": {
            "minutes": (b.minutes > 0).then_some(b.minutes),
            "tokens": (b.tokens > 0).then_some(b.tokens),
            "parallel": b.parallel,
            "windows": b.windows,
            "review": b.review,
        },
        "left": {
            "minutes": (b.minutes > 0).then(|| (b.minutes as i64 - minutes(elapsed)).max(0)),
            "tokens": (b.tokens > 0).then(|| b.tokens.saturating_sub(s.tokens)),
            "windows": windows,
        },
        "spent": {
            "minutes": minutes(elapsed),
            "tokens": s.tokens,
            "usd": (s.usd * 100.0).round() / 100.0,
            "yours": { "tokens": s.keeper.tokens, "usd": (s.keeper.usd * 100.0).round() / 100.0 },
            "sessions": others.len(),
        },
        "perSession": per_session,
        "running": others.iter().filter(|s| s.live()).map(|s| serde_json::json!({
            "what": what(s), "client": s.client, "minutes": minutes(now - s.started_at),
        })).collect::<Vec<_>>(),
        "ran": ended.iter().map(|s| serde_json::json!({
            "what": what(s), "client": s.client, "tokens": s.tokens, "usd": (s.usd * 100.0).round() / 100.0,
            "minutes": minutes(s.ended_at.unwrap_or(now) - s.started_at),
        })).collect::<Vec<_>>(),
        "stopping": shift.track.stop,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shift::{Budget, Keeper, Review, Session, Spent, State, Track, Watch, WindowNow};

    const T0: i64 = 1_800_000_000_000;

    fn shift() -> Shift {
        Shift {
            id: "s".into(),
            asked: "Fix the README's known issues".into(),
            source: Source::Own {
                folder: "/home/ada/tidy".into(),
                repo: "ada/tidy".into(),
                check: Some("make test".into()),
                done_when: None,
            },
            budget: Budget {
                windows: vec![Watch {
                    expires_at: None,
                    client: "claude".into(),
                    window: "five_hour".into(),
                    up_to: 70.0,
                }],
                minutes: 40,
                tokens: 2_000_000,
                parallel: 3,
                clients: vec!["claude".into()],
                keeper: "claude".into(),
                confirm: false,
                wake: true,
                review: Review::Keeper,
                when: Default::default(),
            },
            state: State::Running,
            why: None,
            why_code: None,
            why_args: Default::default(),
            stops_at: None,
            minutes_left: None,
            started_at: T0,
            ended_at: None,
            spent: Spent {
                tokens: 500_000,
                usd: 1.234,
                windows: vec![WindowNow {
                    client: "claude".into(),
                    window: "five_hour".into(),
                    from: 20.0,
                    now: 35.4,
                    up_to: 70.0,
                    keep: 40.0,
                    resets_at: Some(T0 + 150 * 60_000),
                    read_at: Some(T0),
                    reset: false,
                }],
                ..Spent::default()
            },
            keeper: Keeper::default(),
            board: Vec::new(),
            log: Vec::new(),
            receipt: None,
            batch: Default::default(),
            rules: Vec::new(),
            track: Track::default(),
        }
    }

    #[test]
    fn a_kit_text_is_filled_once_and_unknown_names_stay() {
        let text = "You are {agent} on #{n}: {body} {unknown} {not a name}";
        let filled = fill(
            text,
            &[("agent", "ada-claude"), ("n", "3"), ("body", "use {agent}")],
        );
        assert_eq!(
            filled,
            "You are ada-claude on #3: use {agent} {unknown} {not a name}"
        );
    }

    #[test]
    fn shift_json_says_what_is_left_of_the_budget_and_the_time_in_plain_numbers() {
        let mut s = shift();
        s.track.sessions = vec![
            Session {
                role: Role::Worker,
                n: 1,
                client: "claude".into(),
                terminal: Some("t1".into()),
                started_at: T0,
                ended_at: Some(T0 + 6 * 60_000),
                tokens: 300_000,
                usd: 0.8,
                ..Session::default()
            },
            Session {
                role: Role::Worker,
                n: 2,
                client: "claude".into(),
                terminal: Some("t2".into()),
                started_at: T0 + 6 * 60_000,
                ..Session::default()
            },
        ];
        let v = view(&s, T0 + 10 * 60_000);
        assert_eq!(v["left"]["minutes"], 30);
        assert_eq!(v["left"]["tokens"], 1_500_000);
        let w = &v["left"]["windows"][0];
        // the person keeps 40: it stops at 60, not 70
        assert_eq!(w["stopsAt"], 60.0);
        assert_eq!(w["usedNow"], 35.0);
        assert_eq!(w["pointsLeft"], 25.0);
        assert_eq!(w["resetsInMinutes"], 140);
        assert_eq!(v["perSession"]["tokens"], 300_000.0);
        assert_eq!(v["perSession"]["minutes"], 6.0);
        assert_eq!(v["running"][0]["what"], "#2");
        assert_eq!(v["spent"]["minutes"], 10);
        assert_eq!(v["spent"]["usd"], 1.23);

        // no limits: none to speak of
        s.budget.minutes = 0;
        s.budget.tokens = 0;
        let v = view(&s, T0);
        assert!(v["left"]["minutes"].is_null() && v["left"]["tokens"].is_null());
    }

    #[test]
    fn a_desk_is_made_again_without_losing_the_maintainer_s_notes() {
        let dir = tempfile::tempdir().unwrap();
        let desk = dir.path().join("desk");
        let s = shift();
        let vars = [
            ("keeper", "ada-keeper"),
            ("person", "ada"),
            ("repo", "ada/tidy"),
        ];
        make(&desk, &s.source, &vars).unwrap();
        let role = std::fs::read_to_string(desk.join("CLAUDE.md")).unwrap();
        assert!(role.starts_with("# You keep this shift\n\nYou are ada-keeper"));
        assert!(role.contains("notes.md` in this folder is your memory"));
        assert_eq!(
            role,
            std::fs::read_to_string(desk.join("AGENTS.md")).unwrap()
        );
        assert!(std::fs::read_to_string(desk.join("skills/plan.md"))
            .unwrap()
            .contains("forge get repos/ada/tidy/issues"));
        std::fs::write(desk.join("notes.md"), "planned #1, #2").unwrap();
        make(&desk, &s.source, &vars).unwrap();
        assert_eq!(
            std::fs::read_to_string(desk.join("notes.md")).unwrap(),
            "planned #1, #2"
        );

        // from Shoal: its own role and skills
        let shoal = Source::Shoal {
            site: "https://shoal.club".into(),
            first: None,
            report_as: None,
            single_task: None,
            scope: Vec::new(),
        };
        let other = dir.path().join("desk2");
        make(&other, &shoal, &[("site", "https://shoal.club")]).unwrap();
        assert!(other.join("skills/find-work.md").exists());
        assert!(!other.join("skills/plan.md").exists());
        assert!(std::fs::read_to_string(other.join("CLAUDE.md"))
            .unwrap()
            .contains("Shoal (https://shoal.club)"));
    }
}
