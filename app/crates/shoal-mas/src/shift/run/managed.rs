//! A website handoff runs the exact operator-approved instructions in one paired terminal.
//! It never enters the shift planner that finds and dispatches unrelated work.
use super::*;
use crate::shift::ManagedTask;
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

pub(super) async fn report(s: &Shift) -> Result<bool, String> {
    let (client, _, _) = paired(s)?;
    let state = if s.state != State::Ended && s.track.stop.is_some() {
        serde_json::json!("stopping")
    } else if s.state == State::Running && s.keeper.state == KeeperState::Waiting {
        serde_json::json!("waiting")
    } else {
        serde_json::json!(s.state)
    };
    let body = serde_json::json!({"id":s.id,"state":state,"used":s.spent.tokens,"cap":0,"operator":settings(s).unwrap().operator});
    let reply = tokio::time::timeout(
        Duration::from_secs(3),
        client.post_json("/api/delegation/report", Some(&body)),
    )
    .await
    .map_err(|_| "Workbench status request timed out")?
    .map_err(|e| e.to_string())?;
    reply["stop"]
        .as_bool()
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
        if report(&s).await? {
            return Err("Task stopped on the website".into());
        }
        let mut prompt = format!("Use the Shoal identity {} already paired on this computer at {}.\n\n{}", task.login, site, s.asked);
        if task.repeat {
            prompt.push_str("\n\nWorkbench coordinates continuation. Carry out one unit of the requested work per turn. After a successful delivery, record its issue/PR URL in notes.md, create an empty .shoal-next file in the original working directory, and end the turn. When no suitable work remains, end without creating that file. If approval is needed, wait for the operator.");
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
    let remote = report(s).await;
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
    } else if state == KeeperState::Idle && s.state != State::Paused {
        let marker = places(&s.id).desk.join(".shoal-next");
        if settings(s).is_some_and(|t| t.repeat)
            && info
                .as_ref()
                .is_some_and(|i| i.activity == Some(Activity::Done))
            && fs::remove_file(marker).is_ok()
        {
            s.track.typed_at = Some(now);
            save(s)?;
            let next = "Read notes.md. Continue with the next matching task under the original instructions. Record the result and signal continuation in the same way.";
            if let Err(error) = type_line(terminals, id.as_deref().unwrap_or_default(), next).await
            {
                stop(terminals, s, &error)?;
            }
        } else {
            stop(terminals, s, "Session finished")?;
        }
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
