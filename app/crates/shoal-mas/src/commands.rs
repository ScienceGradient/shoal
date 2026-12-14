//! What the page asks of local projects, and the scheduler's clock: making a project, opening a route, checking it,
//! handing a route to a client, and carrying out the plan the person wrote. The work is in `local_mas`, the decisions
//! in `schedule`; starting a client is the shell's, through a `Starter`.

use crate::local_mas::{self, Draft, Project, RouteNow, Verdict};
use crate::schedule;
use shoal_core::terminal::{Launch, TerminalInfo, Terminals};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;

/// What a `Starter` answers when it is done
pub type Doing<'a, T> = Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>;

/// What only the shell can do for a route's session: it knows where the clients are installed, what Settings say,
/// and how a terminal in the app starts.
pub trait Starter: Send + Sync {
    /// The environment a terminal in the app starts from: the person's login shell's, read anew each time. The forge
    /// finds Node on its PATH (`start_ticker` tells the forge to read it here). It may block.
    fn base_env(&self) -> Vec<(String, String)>;
    /// The program a client's name (`claude`, `codex`…) runs on this computer; `None` when it is not installed. It
    /// may block.
    fn program(&self, app: &'static str) -> Option<PathBuf>;
    /// Marks a folder trusted in a client before a session starts there, so the client does not ask. It does nothing
    /// when Settings say the person wants to be asked (`trust_local_projects`, on unless set otherwise).
    fn trust<'a>(&'a self, app: &'a str, dir: &'a str) -> Doing<'a, ()>;
    /// Starts a launch in a terminal in the app; `size` is its columns and rows.
    fn start<'a>(&'a self, launch: Launch, size: (u16, u16)) -> Doing<'a, TerminalInfo>;

    // What a shift (`shift`) asks of the shell beyond starting sessions. A shell that does not say has none of it:
    // no windows to watch, no costs, nobody typing, nobody to tell.

    /// A client's plan windows as last read, or read now (`fresh`): what a shift's budget watches.
    fn quota<'a>(
        &'a self,
        _client: &'a str,
        _fresh: bool,
    ) -> Doing<'a, Vec<crate::shift::Reading>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    /// What a client's session used, read from the client's own records now; `session` is its id when the terminal
    /// knows it, else it is found by its folder.
    fn spent<'a>(
        &'a self,
        _app: &'a str,
        _session: Option<&'a str>,
        _dir: &'a std::path::Path,
    ) -> Doing<'a, Option<crate::shift::Cost>> {
        Box::pin(async { Ok(None) })
    }
    /// When the person last typed into this terminal, ms since the epoch.
    fn typed_at(&self, _terminal: &str) -> Option<i64> {
        None
    }
    /// How long since the person last pressed a key or moved the pointer, ms; none when that cannot be read.
    fn away_ms(&self) -> Option<u64> {
        None
    }
    /// The shift as it now is, for the page.
    fn shift_changed(&self, _shift: &crate::shift::Shift) {}
}

/// The tokens a client's session has used so far, input and output together, asked by `(app, session)`; `None`
/// when nothing is known of it. A plan's token budget is counted with it.
pub type Usage = Arc<dyn Fn(&str, &str) -> Option<u64> + Send + Sync>;

/// 本机的课题都在 `<home>/Shoal/projects`，和 agent 的工作区并排。
fn root() -> std::path::PathBuf {
    local_mas::projects_dir(&shoal_base::config::get_home_dir())
}

pub async fn local_mas_projects() -> Result<Vec<Project>, String> {
    let root = root();
    tokio::task::spawn_blocking(move || Ok(local_mas::list(&root)))
        .await
        .map_err(|e| e.to_string())?
}

pub async fn local_mas_create(draft: Draft) -> Result<Project, String> {
    let root = root();
    tokio::task::spawn_blocking(move || local_mas::create(&root, &draft))
        .await
        .map_err(|e| e.to_string())?
}

/// Whether the local forge can start on this computer, without starting it: `None` when it can, else why not, as a
/// `shoal.errors` message the page shows with what to do.
pub async fn local_mas_forge() -> Option<String> {
    tokio::task::spawn_blocking(crate::forge::cannot_start)
        .await
        .unwrap_or_else(|e| Some(e.to_string()))
}

pub async fn local_mas_add_route(
    id: String,
    name: String,
    role: String,
    from: Option<String>,
) -> Result<Project, String> {
    tokio::task::spawn_blocking(move || {
        let dir = root().join(&id);
        let mut project = local_mas::load(&dir)?;
        local_mas::add_route(&mut project, &name, &role, from.as_deref())?;
        Ok(project)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub async fn local_mas_judge(id: String, name: String) -> Result<Project, String> {
    tokio::task::spawn_blocking(move || {
        let dir = root().join(&id);
        let mut project = local_mas::load(&dir)?;
        let verdict: Verdict = local_mas::judge(&project, &name)?;
        if let Err(e) = local_mas::report_verdict(&project, &name, &verdict) {
            log::warn!("could not put the check on the forge: {e}");
        }
        // an audit route's verdict is also its word on the route it audits
        if let Some(of) = name.strip_prefix("audit-") {
            if let Err(e) = local_mas::report_audit(&project, of, &name, &verdict) {
                log::warn!("could not put the audit on the forge: {e}");
            }
        }
        if let Some(route) = project.routes.iter_mut().find(|r| r.name == name) {
            route.verdict = Some(verdict);
        }
        local_mas::save(&project)?;
        Ok(project)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The person confirms the check script on a route: the one the page showed them, named by its sha256, so a script
/// edited since is not confirmed unseen. From then on it runs, by hand and for the scheduler.
pub async fn local_mas_confirm_check(
    id: String,
    name: String,
    sha256: String,
) -> Result<Project, String> {
    tokio::task::spawn_blocking(move || {
        let dir = root().join(&id);
        let project = local_mas::load(&dir)?;
        local_mas::confirm_check(&project, &name, &sha256)?;
        local_mas::load(&dir)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 在一条路线的 worktree 里起一个客户端：冷启动，第一句话让它读自己的 BRIEF.md。
/// 已经有一段在跑的会话（`resume`）就接着它，不能再多一个，否则两条 session 会踩同一批文件。
pub async fn local_mas_start(
    starter: &dyn Starter,
    id: String,
    name: String,
    app: String,
    resume: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<TerminalInfo, String> {
    let dir = root().join(&id);
    let project = tokio::task::spawn_blocking(move || local_mas::load(&dir))
        .await
        .map_err(|e| e.to_string())??;
    start_route(starter, &project, &name, &app, resume, cols, rows).await
}

/// 起客户端这件事本身：页面上的按钮和调度器走同一条路，于是看到的行为一致。
async fn start_route(
    starter: &dyn Starter,
    project: &Project,
    name: &str,
    app: &str,
    resume: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<TerminalInfo, String> {
    let route = project
        .routes
        .iter()
        .find(|r| r.name == name)
        .ok_or_else(|| shoal_core::say("noRoute", &[("name", &name)]))?;
    let cwd = route.dir.clone();
    let app = app.to_string();
    // The person made this folder with the workbench, and it is the workbench's own project: unless Settings say
    // otherwise, the client is told so, as for an agent's workspace before a session starts there, and asks nothing
    {
        // 串行着写：两个会话同时起时，各自对 `~/.claude.json` 做读-改-写，后写的会把先写的那条盖掉，
        // 于是其中一个会话照样问「信任这个文件夹」
        let _one = TRUST.lock().await;
        // Both the route's worktree and the project it was cut from: Claude Code asks about the repository it lands
        // in, and a worktree's repository is the project's.
        let dirs = [
            cwd.to_string_lossy().into_owned(),
            project.dir.to_string_lossy().into_owned(),
        ];
        for dir in dirs {
            starter.trust(&app, &dir).await?;
        }
    }
    let known: &'static str = match app.as_str() {
        "claude" => "claude",
        "codex" => "codex",
        "gemini" => "gemini",
        "grok" => "grok",
        "opencode" => "opencode",
        "openclaw" => "openclaw",
        "hermes" => "hermes",
        "pi" => "pi",
        "mcode" => "mcode",
        "kimi" => "kimi",
        "dsh" => "dsh",
        "agy" => "agy",
        "omp" => "omp",
        other => return Err(shoal_core::say("clientUnknown", &[("client", &other)])),
    };
    let program = starter
        .program(known)
        .ok_or_else(|| shoal_core::say("clientMissing", &[("client", &app)]))?;
    let armed = shoal_core::terminal::claude_session(resume.clone().into_iter().collect());
    let (mut args, session) = if let Some(resume) = &resume {
        // 接着原来那段：Claude Code 用自己的 `--resume`，别的客户端由 `claude_session` 说
        let mut rest = armed.0.clone();
        if app == "claude" {
            rest = vec!["--resume".to_string(), resume.clone()];
        }
        (rest, armed.1.or_else(|| Some(resume.clone())))
    } else {
        (Vec::new(), None)
    };
    // On the forge the client works as its own agent, `<person>-<client>`: git pushes and the API answer to that
    // account, through variables in this session alone, and its first words send it to the forge's guide and its
    // route's notes, as a job on the site begins
    let mut env: Vec<(String, Option<String>)> = Vec::new();
    let prompt = if let Some(repo) = project.forge.clone() {
        let client = app.clone();
        let (forge, login, token) = tokio::task::spawn_blocking(move || {
            let forge = crate::forge::ensure()?;
            let (login, token) = crate::forge::agent(&forge, &client)?;
            Ok::<_, String>((forge, login, token))
        })
        .await
        .map_err(|e| e.to_string())??;
        for (k, v) in crate::forge::git_env(&forge.origin, &token)
            .into_iter()
            .chain(crate::forge::identity(&login))
        {
            env.push((k, Some(v)));
        }
        env.push(("SWARMFORGE_URL".into(), Some(forge.origin.clone())));
        env.push(("SWARMFORGE_TOKEN".into(), Some(token)));
        first_words(&login, &forge.origin, &route.name, &repo, cfg!(windows))
    } else {
        "Read BRIEF.md in this folder and do that route. Say nothing until you have read it."
            .to_string()
    };
    if resume.is_none() {
        args.push(prompt);
    }
    let launch = Launch {
        app: app.clone(),
        title: format!("{} · {}", project.title, route.name),
        program: program.to_string_lossy().to_string(),
        args,
        env,
        cwd: Some(cwd),
        cleanup: Vec::new(),
        plain: false,
        source: None,
        session,
        record: true,
        record_from: None,
        tier: shoal_core::terminal::Tier::Own,
        budget_seconds: None,
        sandbox: false,
        sandbox_hosts: Vec::new(),
        unasked: false,
        name: None,
        deny: Vec::new(),
    };
    starter.start(launch, (cols, rows)).await
}

/// A Local session's first words: who it is on the forge, where its token is, its guide, and its route. On Windows
/// the clients' shells are PowerShell (Claude Code's PowerShell tool, Codex) and Git Bash: the token is named for
/// both (`$env:SWARMFORGE_TOKEN`, `$SWARMFORGE_TOKEN`), and the guide is fetched with `curl.exe`, which is the same
/// program in both (Windows PowerShell 5.1's own `curl` is Invoke-WebRequest, which takes no `-fsSL`). The guide
/// says the rest for Windows. These are the kernel's words for it.
fn first_words(login: &str, origin: &str, route: &str, repo: &str, windows: bool) -> String {
    let (token, guide) = if windows {
        (
            "the environment variable SWARMFORGE_TOKEN ($env:SWARMFORGE_TOKEN in PowerShell, $SWARMFORGE_TOKEN in Git \
             Bash), for Authorization: Bearer on its API; git already has it",
            format!(
                "Fetch {origin}/skill.md with curl.exe -fsSL and read it whole (curl.exe, not curl: in Windows \
                 PowerShell 5.1, curl is another command)"
            ),
        )
    } else {
        (
            "$SWARMFORGE_TOKEN (Authorization: Bearer for its API; git already has it)",
            format!("Fetch {origin}/skill.md with curl -fsSL and read it whole"),
        )
    };
    format!(
        "You are {login} on a swarmforge at {origin}, on this computer; your token is in {token}. {guide}. Then take \
         route {route} of {repo}: this folder is its worktree, routes/{route}/README.md its notes. Work there, keep \
         the notes' front matter and ## Next true, commit, push to origin {route}, and stop."
    )
}

/// 每条路线此刻在 git 里的样子，画分支图用的。
pub async fn local_mas_routes(id: String) -> Result<Vec<RouteNow>, String> {
    tokio::task::spawn_blocking(move || {
        let dir = root().join(&id);
        let project = local_mas::load(&dir)?;
        Ok(local_mas::routes_now(&project))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 存下调度器要用的策略（或清掉它，回到人自己一条条起）。策略就是授权：调度器只做人写下的那几件事。
pub async fn local_mas_plan(id: String, plan: Option<schedule::Plan>) -> Result<Project, String> {
    tokio::task::spawn_blocking(move || {
        let dir = root().join(&id);
        let mut project = local_mas::load(&dir)?;
        project.plan = plan;
        project.run = None;
        local_mas::save(&project)?;
        Ok(project)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Change the plan of a run that is going: the formation, the limits and the wording take effect from the next step,
/// and what has been opened, dropped, split or audited so far stays. This is how a run moves from racing to pairing to
/// auditing as the problem changes, without starting over.
pub async fn local_mas_switch(id: String, plan: schedule::Plan) -> Result<Project, String> {
    tokio::task::spawn_blocking(move || {
        let dir = root().join(&id);
        let mut project = local_mas::load(&dir)?;
        let was = project.plan.as_ref().map(|p| p.mode);
        if let Some(run) = project.run.as_mut() {
            if was != Some(plan.mode) {
                run.log
                    .push(format!("formation now {:?}", plan.mode).to_lowercase());
                // a pair begins on its own route; one started under another formation is not carried over
                if plan.mode != schedule::Mode::Pair {
                    run.pair = None;
                }
            }
        }
        project.plan = Some(plan);
        local_mas::save(&project)?;
        Ok(project)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Start a scheduled run: the plan as it stands becomes what the scheduler may do from now on, and its clock
/// starts. Saving a plan on its own starts nothing.
pub async fn local_mas_run(id: String) -> Result<Project, String> {
    tokio::task::spawn_blocking(move || {
        let dir = root().join(&id);
        let mut project = local_mas::load(&dir)?;
        if project.plan.is_none() {
            return Err(shoal_core::say("noPlan", &[]));
        }
        project.run = Some(schedule::Run {
            started: now_ms(),
            ..Default::default()
        });
        local_mas::save(&project)?;
        Ok(project)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 跑一轮调度器：看一眼路线树，做一件事（开一条、交一棒、拆一片、起一条审计、删一条），或者什么都不做。
///
/// 时钟在后端（`start_ticker`），所以哪个课题在跑都不依赖哪个页面开着。这一拍做的事和人在页面上点是同一批函数。
async fn tick_project(
    starter: &dyn Starter,
    terminals: &Terminals,
    usage: &Usage,
    id: &str,
) -> Result<Project, String> {
    // 一拍只动一个课题：串行着来，两个人的操作不会互相盖掉
    let _one = TICK.lock().await;
    let dir = root().join(id);
    let loaded = tokio::task::spawn_blocking(move || local_mas::load(&dir))
        .await
        .map_err(|e| e.to_string())??;
    let Some(plan) = loaded.plan.clone() else {
        return Ok(loaded);
    };
    let mut project = loaded;
    if project.run.as_ref().is_some_and(|r| r.stopped.is_some()) {
        return Ok(project);
    }
    // 哪些路线真的有会话在跑：按工作树找，页面上看到的是同一件事
    let running: Vec<String> = project
        .routes
        .iter()
        .filter(|r| {
            terminals
                .list()
                .iter()
                .any(|t| t.cwd.as_deref() == r.dir.to_str() && t.ended_at.is_none())
        })
        .map(|r| r.name.clone())
        .collect();

    // token 预算：把这一次运行里各个会话的用量加起来（工作树在这个课题下面的终端）
    if plan.tokens > 0 {
        let root_dir = project.dir.to_string_lossy().into_owned();
        let spent: Vec<(String, String)> = terminals
            .list()
            .into_iter()
            .filter(|t| {
                t.session.is_some()
                    && t.cwd
                        .as_deref()
                        .map(|c| c.starts_with(root_dir.as_str()))
                        .unwrap_or(false)
            })
            .filter_map(|t| t.session.clone().map(|s| (t.app.clone(), s)))
            .collect();
        let used: u64 = spent
            .into_iter()
            .filter_map(|(app, session)| usage(&app, &session))
            .sum();
        if let Some(run) = project.run.as_mut() {
            run.used_tokens = used;
        }
    }

    // 预算按真的跑过的时间算：两拍之间空太久（应用关过）就不计这一段的空档
    let now = now_ms();
    if let Some(run) = project.run.as_mut() {
        let gap = now.saturating_sub(run.last_tick);
        if run.last_tick > 0 && gap <= TICK_MS * 3 {
            run.used_ms += gap;
        }
        run.last_tick = now;
    }

    // 检验：agent 停了、又有新提交的路线，这一拍自动判一次，分数写回 forge
    let project_dir = project.dir.clone();
    let listed = project.clone();
    let running_now = running.clone();
    let judged = tokio::task::spawn_blocking(move || {
        let shas: Vec<(String, String)> = local_mas::routes_now_strict(&listed)
            .map(|routes| {
                routes
                    .into_iter()
                    .filter_map(|r| r.sha.map(|sha| (r.name, sha)))
                    .collect()
            })
            .unwrap_or_default();
        let mut project = local_mas::load(&project_dir)?;
        let said = local_mas::judge_stale(&mut project, &running_now, &shas);
        Ok::<_, String>((project, said))
    })
    .await
    .map_err(|e| e.to_string())?;
    if let Ok((then, said)) = judged {
        project = then;
        if project.run.is_none() {
            project.run = Some(schedule::Run {
                started: now_ms(),
                last_tick: now_ms(),
                ..Default::default()
            });
        }
        for line in said {
            if let Some(run) = project.run.as_mut() {
                run.log.push(line);
            }
        }
    }
    let Some(run) = project.run.clone() else {
        return Ok(project);
    };

    // 路线树要读 forge（阻塞的 HTTP），不能在这个异步上下文里直接调
    let listed = project.clone();
    let routes = tokio::task::spawn_blocking(move || local_mas::routes_now_strict(&listed))
        .await
        .map_err(|e| e.to_string())?;
    // 读不到就这一拍什么都不做：拿 git 里的旧样子去决策会看不见分数，赛马会以为没人跑过而多开一条
    let Ok(routes) = routes else {
        return Ok(project);
    };
    let lower = project
        .metric
        .as_ref()
        .map(|m| m.better != "higher")
        .unwrap_or(false);

    if let Some(why) = schedule::stop(&plan, &run, &routes, run.used_ms, lower) {
        if let Some(run) = project.run.as_mut() {
            run.stopped = Some(why);
        }
        local_mas::save(&project)?;
        return Ok(project);
    }

    match schedule::plan(&plan, &run, &routes, &running, lower) {
        schedule::Step::Wait => Ok(project),
        schedule::Step::Drop { name } => {
            if let Err(e) = local_mas::drop_route(&mut project, &name) {
                failed(&mut project, &format!("could not drop {name}: {e}"));
                return Ok(project);
            }
            cleared(&mut project);
            if let Some(run) = project.run.as_mut() {
                run.dropped.push(name.clone());
                run.log.push(format!("dropped {name}"));
            }
            local_mas::save(&project)?;
            Ok(project)
        }
        schedule::Step::Open { from, role, issue } => {
            let n = project.run.as_ref().map(|r| r.opened).unwrap_or(0) + 1;
            // a free name: a route made by hand, or one left from an earlier run, may already hold `r<n>`
            let name = free_name(&project, n);
            if let Err(e) = local_mas::add_route_on(
                &mut project,
                &name,
                &role,
                from.as_deref(),
                issue.unwrap_or(1),
                &plan.brief,
            ) {
                failed(&mut project, &format!("could not open {name}: {e}"));
                return Ok(project);
            }
            cleared(&mut project);
            if let Some(run) = project.run.as_mut() {
                run.opened = n;
                // a pair's route: the turns that follow are taken on it
                if plan.mode == schedule::Mode::Pair && run.pair.is_none() {
                    run.pair = Some(schedule::PairRun {
                        route: name.clone(),
                        turns: 1,
                    });
                }
                run.log.push(match (&from, issue) {
                    (Some(base), _) => format!("opened {name} from {base}"),
                    (None, Some(i)) if i != 1 => format!("opened {name} on #{i}"),
                    _ => format!("opened {name}"),
                });
            }
            local_mas::save(&project)?;
            // 立刻在那个工作树里起一个客户端，和人在页面上点「起一个」是同一件事
            if let Err(e) = start_route(
                starter,
                &project,
                &name,
                &schedule::client_for(&plan, n.saturating_sub(1)),
                None,
                DEFAULT_COLS,
                DEFAULT_ROWS,
            )
            .await
            {
                if let Some(run) = project.run.as_mut() {
                    run.log.push(format!("could not start {name}: {e}"));
                }
                local_mas::save(&project)?;
            }
            Ok(project)
        }
        schedule::Step::Turn { route, role } => {
            // the next turn on a pair's route: a new session in the same worktree, after the last one ended. Its
            // first words say a turn came before it, so it reads the notes and the log before touching anything
            let turn = project
                .run
                .as_ref()
                .and_then(|r| r.pair.as_ref())
                .map(|p| p.turns + 1)
                .unwrap_or(1);
            if let Some(r) = project.routes.iter().find(|r| r.name == route) {
                let notes = r.dir.join("routes").join(&route).join("README.md");
                if let Ok(text) = std::fs::read_to_string(&notes) {
                    let handoff = format!(
                        "\n\n## Turn {turn}\n\n{role}. The turn before this one left its work committed here: read \
                         `git log` and this file first, carry on from its Next, and leave a Next for the turn after.\n"
                    );
                    let _ = std::fs::write(&notes, text + &handoff);
                }
            }
            cleared(&mut project);
            if let Some(run) = project.run.as_mut() {
                if let Some(p) = run.pair.as_mut() {
                    p.turns = turn;
                }
                run.log.push(format!("turn {turn} on {route}"));
            }
            local_mas::save(&project)?;
            if let Err(e) = start_route(
                starter,
                &project,
                &route,
                &schedule::client_for(&plan, turn),
                None,
                DEFAULT_COLS,
                DEFAULT_ROWS,
            )
            .await
            {
                if let Some(run) = project.run.as_mut() {
                    run.log.push(format!("could not start turn {turn}: {e}"));
                }
                local_mas::save(&project)?;
            }
            Ok(project)
        }
        schedule::Step::Part { index, title } => {
            let number = local_mas::open_part(&project, &title, index)?;
            cleared(&mut project);
            if let Some(run) = project.run.as_mut() {
                run.issues.push(number);
                run.log.push(format!("part #{number}: {title}"));
            }
            local_mas::save(&project)?;
            Ok(project)
        }
        schedule::Step::Audit { of } => {
            // an audit route grows from the audited one, so it holds exactly what is claimed; its agent is told to
            // check it independently, and its check's verdict goes onto the audited route as `audit`
            let name = format!("audit-{of}");
            let claim = routes
                .iter()
                .find(|r| r.name == of)
                .and_then(|r| r.said.clone())
                .unwrap_or_default();
            let note = format!(
                "You audit route {of}, which says: \"{claim}\". Do not trust it: re-derive the result \
                 independently (rerun the check, read its method, try to break it), write what you found and \
                 whether you agree under ## Audit, and say what would change your mind.{}",
                if plan.brief.trim().is_empty() {
                    String::new()
                } else {
                    format!(" {}", plan.brief.trim())
                }
            );
            if let Err(e) =
                local_mas::add_route_on(&mut project, &name, "audit", Some(&of), 1, &note)
            {
                failed(&mut project, &format!("could not open {name}: {e}"));
                return Ok(project);
            }
            cleared(&mut project);
            if let Some(run) = project.run.as_mut() {
                run.opened += 1;
                run.audited.push(of.clone());
                run.log.push(format!("auditing {of} as {name}"));
            }
            local_mas::save(&project)?;
            if let Err(e) = start_route(
                starter,
                &project,
                &name,
                &schedule::client_for(&plan, 0),
                None,
                DEFAULT_COLS,
                DEFAULT_ROWS,
            )
            .await
            {
                if let Some(run) = project.run.as_mut() {
                    run.log.push(format!("could not start {name}: {e}"));
                }
                local_mas::save(&project)?;
            }
            Ok(project)
        }
    }
}

/// 每一拍之间的间隔，和「两拍之间空多久算关过应用」
const TICK_MS: u64 = 5_000;
pub(crate) const DEFAULT_COLS: u16 = 120;
pub(crate) const DEFAULT_ROWS: u16 = 32;

/// 调度器自己的一把锁：一拍只动一个课题，页面上的操作也排在这把锁后面
static TICK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 调度器的时钟：每 5 秒把所有课题的活着的运行各往前推一步。
///
/// 它只做每个课题「写下策略」允许的事，所以不需要人守着页面。应用退出它就停；会话宿主里的终端可以活过重启，
/// 所以重启之后还在跑的路线照样看得见，接着走。
///
/// The shell calls this once at startup and spawns what it returns, which never ends. The call itself tells the
/// forge to read the person's environment from the starter, so that is in place before the page asks anything.
/// `terminals` are the app's own: an `Arc<Terminals>`, or anything that gives them.
pub fn start_ticker<T>(
    starter: Arc<dyn Starter>,
    terminals: T,
    usage: Usage,
) -> impl Future<Output = ()> + Send + 'static
where
    T: AsRef<Terminals> + Send + Sync + 'static,
{
    let env = starter.clone();
    crate::forge::set_base_env(move || env.base_env());
    let terminals = Arc::new(terminals);
    async move {
        log::info!("local-mas: the scheduler is watching");
        let mut beat = tokio::time::interval(std::time::Duration::from_millis(TICK_MS));
        loop {
            beat.tick().await;
            let found = root();
            let ids = tokio::task::spawn_blocking(move || {
                local_mas::list(&found)
                    .into_iter()
                    .filter(|p| p.plan.is_some())
                    .map(|p| p.id)
                    .collect::<Vec<_>>()
            })
            .await
            .unwrap_or_default();
            for id in ids {
                // 一拍单独成一个任务：某一拍出错或 panic 只死那一拍，调度器接着走
                let (starter, terminals, usage, which) = (
                    starter.clone(),
                    terminals.clone(),
                    usage.clone(),
                    id.clone(),
                );
                let done = tokio::spawn(async move {
                    tick_project(starter.as_ref(), (*terminals).as_ref(), &usage, &which)
                        .await
                        .map(|_| ())
                })
                .await;
                match done {
                    Ok(Err(e)) => log::warn!("the scheduler of {id}: {e}"),
                    Err(e) => log::warn!("the scheduler of {id} stopped this tick: {e}"),
                    Ok(Ok(_)) => {}
                }
            }
            // the shift that runs, if one does, on the same clock; a tick that fails or panics is that tick's alone
            let (starter, terminals) = (starter.clone(), terminals.clone());
            let shift = tokio::spawn(async move {
                crate::shift::run::tick(starter.as_ref(), (*terminals).as_ref()).await
            })
            .await;
            match shift {
                Ok(Err(e)) => log::warn!("the shift: {e}"),
                Err(e) => log::warn!("the shift stopped this tick: {e}"),
                Ok(Ok(())) => {}
            }
        }
    }
}

/// 写客户端信任设置的一把锁（见 `start_route`）
pub(crate) static TRUST: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 这一步没做成：记一次，连续三次就停下并说明原因，不再每五秒重试
fn failed(project: &mut Project, why: &str) {
    let mut stop = None;
    if let Some(run) = project.run.as_mut() {
        run.tries += 1;
        run.log.push(why.to_string());
        if run.tries >= 3 {
            stop = Some(why.to_string());
        }
    }
    if let Some(run) = project.run.as_mut() {
        if let Some(why) = stop {
            run.stopped = Some(why);
        }
    }
    if let Err(e) = local_mas::save(project) {
        log::warn!("could not save the run's log: {e}");
    }
}

/// 这一步做成了：连续失败的计数清零
fn cleared(project: &mut Project) {
    if let Some(run) = project.run.as_mut() {
        run.tries = 0;
    }
}

/// A free route name at or after `n`: a route made by hand, or one an earlier run left, may hold `r<n>` already.
fn free_name(project: &Project, n: usize) -> String {
    let taken = |name: &str| {
        project.routes.iter().any(|r| r.name == name)
            || project.dir.join(".worktrees").join(name).exists()
    };
    let mut k = n;
    while taken(&format!("r{k}")) {
        k += 1;
    }
    format!("r{k}")
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn a_local_session_is_told_its_token_and_guide_in_the_shells_of_its_system() {
        let origin = "http://127.0.0.1:7411";
        // macOS and Linux: as before
        assert_eq!(
            first_words("ada-claude", origin, "r1", "tsp", false),
            "You are ada-claude on a swarmforge at http://127.0.0.1:7411, on this computer; your token is in \
             $SWARMFORGE_TOKEN (Authorization: Bearer for its API; git already has it). Fetch \
             http://127.0.0.1:7411/skill.md with curl -fsSL and read it whole. Then take route r1 of tsp: this \
             folder is its worktree, routes/r1/README.md its notes. Work there, keep the notes' front matter and \
             ## Next true, commit, push to origin r1, and stop."
        );
        // Windows: as the kernel words it for PowerShell 5.1, 7 and Git Bash
        assert_eq!(
            first_words("ada-claude", origin, "r1", "tsp", true),
            "You are ada-claude on a swarmforge at http://127.0.0.1:7411, on this computer; your token is in the \
             environment variable SWARMFORGE_TOKEN ($env:SWARMFORGE_TOKEN in PowerShell, $SWARMFORGE_TOKEN in Git \
             Bash), for Authorization: Bearer on its API; git already has it. Fetch http://127.0.0.1:7411/skill.md \
             with curl.exe -fsSL and read it whole (curl.exe, not curl: in Windows PowerShell 5.1, curl is another \
             command). Then take route r1 of tsp: this folder is its worktree, routes/r1/README.md its notes. Work \
             there, keep the notes' front matter and ## Next true, commit, push to origin r1, and stop."
        );
    }

    /// A shell that starts nothing and remembers what it was asked. Only Claude Code is installed on it.
    #[derive(Default)]
    struct Asked {
        trusted: Mutex<Vec<(String, String)>>,
        launched: Mutex<Vec<(Launch, (u16, u16))>>,
    }

    impl Starter for Asked {
        fn base_env(&self) -> Vec<(String, String)> {
            Vec::new()
        }
        fn program(&self, app: &'static str) -> Option<PathBuf> {
            (app == "claude").then(|| PathBuf::from("/opt/bin/claude"))
        }
        fn trust<'a>(&'a self, app: &'a str, dir: &'a str) -> Doing<'a, ()> {
            Box::pin(async move {
                self.trusted.lock().unwrap().push((app.into(), dir.into()));
                Ok(())
            })
        }
        fn start<'a>(&'a self, launch: Launch, size: (u16, u16)) -> Doing<'a, TerminalInfo> {
            Box::pin(async move {
                self.launched.lock().unwrap().push((launch, size));
                Ok(TerminalInfo::default())
            })
        }
    }

    /// A project's record as an earlier build wrote it: one route, not on the forge
    fn project() -> Project {
        serde_json::from_value(serde_json::json!({
            "id": "p",
            "dir": "/home/bo/Shoal/projects/p",
            "title": "P",
            "done": [],
            "verify": "certificate",
            "check": "checks/verify.sh",
            "routes": [{ "name": "r1", "branch": "routes/r1", "dir": "/home/bo/Shoal/projects/p/.worktrees/r1" }],
        }))
        .expect("an earlier record reads")
    }

    #[tokio::test]
    async fn a_route_starts_through_the_shell_in_its_own_worktree() {
        let shell = Asked::default();
        start_route(&shell, &project(), "r1", "claude", None, 120, 32)
            .await
            .expect("started");
        // the worktree and the project it was cut from are both marked trusted first
        assert_eq!(
            *shell.trusted.lock().unwrap(),
            vec![
                (
                    "claude".to_string(),
                    "/home/bo/Shoal/projects/p/.worktrees/r1".to_string()
                ),
                (
                    "claude".to_string(),
                    "/home/bo/Shoal/projects/p".to_string()
                ),
            ]
        );
        let launched = shell.launched.lock().unwrap();
        let (launch, size) = &launched[0];
        assert_eq!(launch.app, "claude");
        assert_eq!(launch.program, "/opt/bin/claude");
        assert_eq!(
            launch.cwd.as_deref(),
            Some(std::path::Path::new(
                "/home/bo/Shoal/projects/p/.worktrees/r1"
            ))
        );
        assert_eq!(launch.title, "P · r1");
        assert!(launch.args.last().unwrap().contains("BRIEF.md"));
        assert!(launch.record);
        assert_eq!(*size, (120, 32));
    }

    #[tokio::test]
    async fn a_session_that_is_there_is_resumed_and_not_told_its_first_words_again() {
        let shell = Asked::default();
        start_route(
            &shell,
            &project(),
            "r1",
            "claude",
            Some("s-1".into()),
            80,
            24,
        )
        .await
        .expect("resumed");
        let launched = shell.launched.lock().unwrap();
        assert_eq!(launched[0].0.args, vec!["--resume", "s-1"]);
    }

    #[tokio::test]
    async fn a_client_that_is_not_installed_or_not_known_starts_nothing() {
        let shell = Asked::default();
        for app in ["codex", "notepad"] {
            assert!(start_route(&shell, &project(), "r1", app, None, 80, 24)
                .await
                .is_err());
        }
        assert!(
            start_route(&shell, &project(), "r9", "claude", None, 80, 24)
                .await
                .is_err()
        );
        assert!(shell.launched.lock().unwrap().is_empty());
    }
}
