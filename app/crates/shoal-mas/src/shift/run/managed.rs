//! A website handoff runs the exact operator-approved instructions in one paired terminal.
//! It never enters the shift planner that finds and dispatches unrelated work.
use super::*;
use crate::shift::reviews::{endpoint, Snapshot};
use crate::shift::ManagedTask;
use shoal_link::site::SiteError;
use std::fs;

pub(super) fn settings(s: &Shift) -> Option<&ManagedTask> {
    match &s.source {
        Source::Shoal { managed, .. } => managed.as_ref(),
        _ => None,
    }
}

fn paired(s: &Shift) -> Result<(shoal_link::site::Client, String, String), String> {
    let Source::Shoal {
        site,
        managed: Some(task),
        ..
    } = &s.source
    else {
        return Err("No managed task".into());
    };
    let link = shoal_link::link::load(&home(), std::env::var("SHOAL_SITE").ok().as_deref());
    let a = link
        .agents
        .iter()
        .find(|a| a.login == task.login && a.app == s.budget.keeper);
    let a = a
        .filter(|_| site == &link.site && link.operator.as_ref() == Some(&task.operator))
        .ok_or("Paired site or account changed")?;
    let key =
        shoal_link::link::read_token(&home(), site, &a.login).ok_or("Agent is disconnected")?;
    Ok((
        shoal_link::site::Client::new(shoal_base::http_client::get_for_url(site), site, Some(key)),
        site.clone(),
        a.kit.clone(),
    ))
}

pub(super) async fn report(s: &Shift) -> Result<(bool, Option<i64>), String> {
    let (client, _, _) = paired(s)?;
    let state = if s.state != State::Ended && s.track.stop.is_some() {
        serde_json::json!("stopping")
    } else if s.state == State::Running && s.keeper.state == KeeperState::Waiting {
        serde_json::json!("waiting")
    } else {
        serde_json::json!(s.state)
    };
    let reviews = &s.track.reviews;
    let follow = settings(s).filter(|task|task.repeat).map(|_| serde_json::json!({
        "open":reviews.count(), "pr":reviews.repair,
        "phase": if reviews.repair.is_some() {"repair"} else if s.keeper.state==KeeperState::Idle {"watch"} else {"working"}
    }));
    let body = serde_json::json!({"id":s.id,"state":state,"used":s.spent.tokens,"cap":0,"operator":settings(s).unwrap().operator,"follow":follow});
    let reply = tokio::time::timeout(
        Duration::from_secs(3),
        client.post_json("/api/delegation/report", Some(&body)),
    )
    .await
    .map_err(|_| "Workbench status request timed out")?
    .map_err(|e| e.to_string())?;
    reply["stop"]
        .as_bool()
        .map(|stop| (stop, reply["server_time"].as_i64()))
        .ok_or_else(|| "Site does not support managed tasks".into())
}

pub(super) fn stop(terminals: &Terminals, s: &mut Shift, reason: &str) -> Result<(), String> {
    if s.state == State::Ended {
        return Ok(());
    }
    if s.track.stop.is_none() {
        super::stop(
            s,
            Why::new("error", serde_json::json!({"message":reason}), reason),
        );
    }
    // If the process was interrupted between spawning the PTY and saving its id,
    // find just the terminal belonging to this order's unique working directory.
    if s.track.sessions.is_empty() {
        let desk = places(&s.id).desk;
        for terminal in terminals.list().into_iter().filter(|terminal| {
            terminal.ended_at.is_none()
                && terminal.cwd.as_deref().map(std::path::Path::new) == Some(desk.as_path())
                && terminal.title == format!("Shoal · {} · {}", settings(s).unwrap().login, s.id)
        }) {
            terminals.close(&terminal.id)?;
            return Ok(());
        }
    }
    let mut terminating = false;
    for session in s.track.sessions.iter_mut().filter(|x| x.live()) {
        if let Some(id) = &session.terminal {
            if terminals.info(id).is_some_and(|i| i.ended_at.is_none()) {
                terminals.close(id)?;
                terminating = true;
                continue;
            }
        }
        session.ended_at = Some(now_ms());
    }
    if !terminating {
        finish(s, now_ms());
    }
    Ok(())
}

pub(super) async fn start(
    starter: &dyn Starter,
    terminals: &Terminals,
    mut s: Shift,
) -> Result<Shift, String> {
    if s.asked.trim().is_empty()
        || s.asked.len() > 96000
        || !(1..=120).contains(&s.budget.minutes)
        || !s.budget.when.now
        || !["claude", "codex"].contains(&s.budget.keeper.as_str())
    {
        return Err("Invalid managed task".into());
    }
    let (_, site, kit) = paired(&s)?;
    let task = settings(&s).unwrap().clone();
    let program = program(starter, &s.budget.keeper)?;
    s.id = format!("{}-{}", s.id, uuid::Uuid::new_v4().simple());
    let p = places(&s.id);
    fs::create_dir_all(&p.desk).map_err(|e| e.to_string())?;
    fs::write(p.dir.join("report-pending"), []).map_err(|e| e.to_string())?;
    s.track.trigger = Some(Trigger::Now);
    save(&s)?;
    let result = async {
        let (stop, since) = report(&s).await?;
        if task.repeat && since.is_none() {
            return Err("This Shoal site needs an update to follow PR reviews.".into());
        }
        s.track.reviews.since = since;
        if stop {
            return Err("Task stopped on the website".into());
        }
        let mut prompt = format!("Use the Shoal identity {} already paired on this computer at {}.\n\n{}", task.login, site, s.asked);
        if task.repeat {
            prompt.push_str("\n\nWorkbench coordinates continuation. Carry out one unit of the requested work per turn. After a successful delivery, record its issue/PR URL in notes.md, write the exact owner/repo#number of your newly opened PR to .shoal-next in the original working directory (leave the file empty for review-only deliveries), and end the turn. When no suitable work remains, end without creating that file. If approval is needed, wait for the operator.");
        }
        let title = format!("Shoal · {} · {}", task.login, s.id);
        let mut args = Vec::new();
        if s.budget.keeper == "codex" {
            args.extend(["--sandbox", "workspace-write", "--ask-for-approval", "on-request"].map(String::from));
        }
        args.extend(["--".into(), prompt]);
        let launch = Launch {
            app: s.budget.keeper.clone(),
            program: program.to_string_lossy().into_owned(),
            title: title.clone(),
            name: Some(title),
            args,
            cwd: Some(p.desk.clone()),
            record: true,
            sandbox: s.budget.keeper == "claude",
            sandbox_hosts: hosts(&s),
            env: vec![("SHOAL_SITE".into(),Some(site)), ("SHOAL_CLIENT".into(), Some(kit))],
            budget_seconds: Some(s.budget.minutes * 60),
            ..Launch::default()
        };
        // An own terminal stops on application quit. The OS timeout also bounds an orphaned host.
        let info = starter.start(launch, (DEFAULT_COLS, DEFAULT_ROWS)).await?;
        s.track.sessions.push(Session {
            role: Role::Keeper,
            client: s.budget.keeper.clone(),
            login: task.login,
            terminal: Some(info.id.clone()),
            session: info.session,
            dir: p.desk,
            started_at: now_ms(),
            ..Session::default()
        });
        s.keeper.terminal = Some(info.id);
        s.keeper.state = KeeperState::Working;
        s.state = State::Running;
        s.stops_at = Some(s.started_at + s.budget.minutes as i64 * 60_000);
        settle(&mut s, now_ms());
        save(&s)
    }.await;
    if let Err(e) = result {
        stop(terminals, &mut s, &e)?;
        save(&s)?;
        starter.shift_changed(&s);
        return Err(e);
    }
    starter.shift_changed(&s);
    Ok(s)
}

pub(super) async fn tick(
    starter: &dyn Starter,
    terminals: &Terminals,
    s: &mut Shift,
) -> Result<(), String> {
    let remote = report(s).await.map(|(stop, _)| stop);
    let now = now_ms();
    let id = s.keeper.terminal.clone();
    let info = id.as_ref().and_then(|id| terminals.info(id));
    let state = keeper_state(info.as_ref(), s.track.typed_at);
    if let Some(reason) = s.track.stop.clone() {
        stop(terminals, s, &reason)?;
    } else if remote != Ok(false) {
        stop(
            terminals,
            s,
            if remote.is_err() {
                "Connection to Shoal lost"
            } else {
                "Stopped on the website"
            },
        )?;
    } else if now >= s.started_at + s.budget.minutes as i64 * 60_000 || state == KeeperState::Off {
        stop(terminals, s, "Session ended or reached its time limit")?;
    } else if settings(s).is_some_and(|task| task.repeat) && state != KeeperState::Off {
        let done = state == KeeperState::Idle
            && info
                .as_ref()
                .is_some_and(|i| i.activity == Some(Activity::Done));
        if state == KeeperState::Idle && !done {
            stop(terminals, s, "Session failed")?;
        } else if let Err(reason) = follow_turn(terminals, s, done, now).await {
            stop(terminals, s, &reason)?;
        }
    } else if state == KeeperState::Idle {
        stop(terminals, s, "Session finished")?;
    }
    if s.state != State::Ended {
        s.keeper.state = state;
    }
    if let Some(session) = s.track.sessions.last_mut() {
        let _ = tokio::time::timeout(
            Duration::from_secs(1),
            read_cost(starter, session, Cost::default()),
        )
        .await;
    }
    sum_spent(s, now);
    save(s)?;
    starter.shift_changed(s);
    Ok(())
}

// Verify one due PR per heartbeat. Bounded work keeps local and website stop responsive.
async fn refresh_pull(s: &mut Shift, key: &str, now: i64) -> Result<(), String> {
    let (client, _, _) = paired(s)?;
    let path = endpoint(key).ok_or("Invalid stored PR reference")?;
    let result = tokio::time::timeout(Duration::from_secs(2), client.get_json(&path, &[])).await;
    let reviews = &mut s.track.reviews;
    let pull = reviews.pulls.get_mut(key).ok_or("Missing PR")?;
    pull.checked = now;
    let value = match result {
        Ok(Ok(value)) => value,
        Ok(Err(SiteError::Retryable { .. })) | Err(_) => {
            pull.pending.clear();
            return Ok(());
        }
        _ => return Err(format!("Cannot verify {key} on Shoal")),
    };
    let snapshot: Snapshot = serde_json::from_value(value).map_err(|_| "Invalid PR response")?;
    match snapshot.state.as_str() {
        "open"
            if snapshot.head.as_deref().is_some_and(|h| {
                matches!(h.len(), 40 | 64) && h.bytes().all(|b| b.is_ascii_hexdigit())
            }) && snapshot
                .created
                .is_some_and(|at| at >= reviews.since.unwrap_or(s.started_at)) =>
        {
            pull.refresh(snapshot)
        }
        "closed" | "merged" => {
            reviews.pulls.remove(key);
            reviews.completed.insert(key.to_owned());
        }
        _ => return Err(format!("PR {key} does not belong to this run")),
    }
    Ok(())
}

async fn follow_turn(
    terminals: &Terminals,
    s: &mut Shift,
    done: bool,
    now: i64,
) -> Result<(), String> {
    let marker = places(&s.id).desk.join(".shoal-next");
    if done {
        if marker.exists() {
            let meta = fs::symlink_metadata(&marker).map_err(|e| e.to_string())?;
            if !meta.is_file() || meta.len() > 256 {
                return Err("Invalid delivery marker".into());
            }
            let key = fs::read_to_string(&marker).map_err(|e| e.to_string())?;
            s.track.reviews.add(key.trim())?;
            s.track.reviews.more = true;
            save(s)?;
            fs::remove_file(&marker).map_err(|e| e.to_string())?;
        }
        s.track.reviews.repair = None;
    }
    let due = s
        .track
        .reviews
        .pulls
        .iter()
        .filter(|(_, p)| now - p.checked >= 15_000)
        .min_by_key(|(_, p)| p.checked)
        .map(|(key, _)| key.clone());
    if let Some(key) = due {
        refresh_pull(s, &key, now).await?;
    }
    let r = &mut s.track.reviews;

    if done {
        let ready = r
            .pulls
            .iter()
            .find(|(_, p)| !p.pending.is_empty())
            .map(|(k, _)| k.clone());
        // Re-read the chosen PR at the checkpoint before dispatch, even when its prior
        // snapshot was taken while the terminal was busy doing another issue.
        if let Some(key) = &ready {
            if r.pulls[key].checked != now {
                refresh_pull(s, key, now).await?;
            }
        }
        let r = &mut s.track.reviews;
        let next = if let Some(key) = ready.filter(|key| {
            r.pulls
                .get(key)
                .is_some_and(|p| !p.pending.is_empty() && p.checked == now)
        }) {
            let p = r.pulls.get_mut(&key).unwrap();
            p.handled.append(&mut p.pending);
            r.repair = Some(key.clone());
            Some(format!("Follow up on {key} on the paired Shoal site. Read its current reviews and checks, verify the head is still {}, fix actionable feedback on the existing branch and push. Return at the next safe checkpoint without starting another issue.",p.head.as_deref().unwrap_or("")))
        } else if r.more && r.pulls.values().all(|p| p.head.is_some()) {
            r.more = false;
            Some("Read notes.md and do the next matching task under the original instructions. Record each PR in .shoal-next as instructed. If no task fits, finish without the file.".to_owned())
        } else if r.pulls.is_empty() {
            stop(terminals, s, "Session finished")?;
            return Ok(());
        } else {
            None
        };
        if let Some(line) = next {
            if now_ms() >= s.started_at + s.budget.minutes as i64 * 60_000 {
                return Err("Time limit reached".into());
            }
            s.track.typed_at = Some(now_ms());
            save(s)?;
            type_line(
                terminals,
                s.keeper.terminal.as_deref().ok_or("Missing terminal")?,
                &line,
            )
            .await?;
        }
    }
    let r = &s.track.reviews;
    let count = r.count();
    let watch = done && !s.track.typed_at.is_some_and(|at| at >= now);
    s.keeper.doing = Some(match (&r.repair, chinese()) {
        (Some(key), true) => format!("正在处理 {key} 的反馈 · 跟进 {count} 个 PR"),
        (Some(key), false) => format!("Following up on {key} · {count} open PR(s)"),
        (None, true) if watch => format!("等待审核 · 跟进 {count} 个 PR"),
        (None, false) if watch => format!("Waiting for reviews · {count} open PR(s)"),
        (None, true) => format!("正在做题 · 跟进 {count} 个 PR"),
        (None, false) => format!("Working · {count} open PR(s)"),
    });
    Ok(())
}
