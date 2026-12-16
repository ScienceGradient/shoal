//! Several agents on this computer (Local MAS): one project, a few routes at once, judged here.
//!
//! Only what the backend can do by itself is here: making a project on disk (a git repository, a
//! `scienceslack.json`, a check script), a `git worktree` for each route, and running the check. Starting a client
//! is the shell's, on top of this (`commands::mas`): a terminal in the app, one press from a cold start.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

/// 一个课题：本地的一个仓库，几个 session 在它的几条路线上并行。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    /// 目录名，也是它在列表里的标识
    pub id: String,
    pub dir: PathBuf,
    /// 面板上填的标题，也是 `README.md` 的标题
    pub title: String,
    /// 问题陈述：`README.md` 的 What I need 一节，列表上的简介
    #[serde(default)]
    pub need: String,
    /// 完成条件，一条一行
    pub done: Vec<String>,
    /// 检验方式：`formal` / `certificate` / `numerical` / `performance`
    pub verify: String,
    /// 指标名与方向；没有分数时为空
    pub metric: Option<Metric>,
    /// 检验脚本，相对课题目录
    pub check: String,
    /// 路线：每条一个 worktree
    pub routes: Vec<Route>,
    /// Its repository on the local forge (`forge`), `<person>/<id>`; none for a project made before the forge
    #[serde(default)]
    pub forge: Option<String>,
    /// 走不带调度器：人一条条点起来，什么都不自动开。有 `plan` 才由调度器按它起停。
    #[serde(default)]
    pub plan: Option<super::schedule::Plan>,
    /// 这一次调度器运行的状态，没有就是没在跑
    #[serde(default)]
    pub run: Option<super::schedule::Run>,
    /// The check scripts on its routes that the person has not confirmed, which nothing runs until they do. Worked
    /// out each time the project is read (`unconfirmed`), never taken from the file.
    #[serde(skip_deserializing)]
    pub unconfirmed: Vec<Check>,
}

/// A route's check script as it is on disk: what the person is shown before they confirm it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    /// The route whose worktree holds it
    pub route: String,
    pub path: PathBuf,
    pub sha256: String,
    /// Its first lines
    pub head: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Metric {
    pub name: String,
    /// `higher` 或 `lower`
    pub better: String,
}

/// 一条路线：一个分支、一个 worktree、一个 session。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    /// 分支名的最后一段，也是 worktree 的目录名
    pub name: String,
    pub branch: String,
    pub dir: PathBuf,
    /// 这条路线被要求做什么（写进 BRIEF.md 的那句话）
    #[serde(default)]
    pub role: String,
    /// 它从哪条分支分出来（`main` 或另一条路线的分支），建的时候记下
    #[serde(default)]
    pub from: Option<String>,
    /// 最近一次判定的结果
    pub verdict: Option<Verdict>,
    /// 被调度器删掉（竞争里最差的那条）；记录留着，树上不画
    #[serde(default)]
    pub dropped: bool,
    /// 上一次判定跑在哪个提交上：同一个提交不重复判
    #[serde(default)]
    pub judged: Option<String>,
}

/// 一条路线此刻在 git 里的样子，画分支图用的：它从哪分出来、走到第几个提交。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteNow {
    pub name: String,
    pub branch: String,
    /// 分支在这个课题仓库里的提交数（不含 main 的基线）
    pub commits: usize,
    /// 这条路线从哪条路线分出来：`None` 表示从 main 分出来。画树用，和站上的 `branchTree` 同一个意思
    pub from: Option<String>,
    /// 树里第几层，main 是 0
    pub depth: usize,
    /// 工作树里还有没提交的改动
    pub dirty: bool,
    /// 最后一个提交的说明和时刻
    pub last: Option<String>,
    pub last_at: Option<i64>,
    /// Commits behind what it grew from (the forge's `behind_by`)
    #[serde(default)]
    pub behind: usize,
    /// Who made it: an agent's login, or the person's
    #[serde(default)]
    pub by: Option<String>,
    /// Its checks' combined state on its head (`success`, `failure`, `pending`), as the forge has it
    #[serde(default)]
    pub status: Option<String>,
    /// What its last check said
    #[serde(default)]
    pub said: Option<String>,
    /// The issue it works on
    #[serde(default)]
    pub issue: Option<u64>,
    /// Its head commit, when the forge says: what a check was run against
    #[serde(default)]
    pub sha: Option<String>,
    /// Dropped by the scheduler (the worst in a competition); kept in the tree's memory, out of the way
    #[serde(default)]
    pub dropped: bool,
    /// What an audit route found when it checked this one again
    #[serde(default)]
    pub audit: Option<Audit>,
}

/// Another route's independent check of a route (an audit), as its `audit` status on the forge says
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Audit {
    pub ok: bool,
    pub said: String,
}

/// 检验脚本对一条路线的判定：exit 0 的最后一行是分数，exit 1 的第一行是哪里错了。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Verdict {
    pub ok: bool,
    /// exit 0 时脚本说的结论，exit 1 时它说的第一个错误
    pub said: String,
    /// 从结论里读出的数，读不出就为空
    pub score: Option<f64>,
    /// 判定时刻，ms since the epoch
    pub at: u64,
}

/// 建题目面板上填的东西。必填的只有三样：标题、完成条件、检验脚本。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub title: String,
    /// 问题陈述
    pub need: String,
    pub example: Option<String>,
    pub done: Vec<String>,
    pub verify: String,
    pub metric: Option<Metric>,
    /// 检验脚本放在 `checks/` 下的文件名
    pub check: String,
    /// 检验脚本的内容，原样写入
    pub script: String,
}

/// A commit the app makes for the person, under their name on the forge: the forge takes a push only when every
/// commit in it is authored by one of its accounts.
fn commit_as_person(dir: &Path, message: &str) -> Result<String, String> {
    let person = super::forge::person_name();
    let name = format!("user.name={person}");
    let email = format!("user.email={person}@users.noreply");
    run(
        dir,
        "git",
        &["-c", &name, "-c", &email, "commit", "-q", "-m", message],
    )
}

fn run(dir: &Path, program: &str, args: &[&str]) -> Result<String, String> {
    let mut command = Command::new(program);
    command.args(args).current_dir(dir);
    let out = shoal_core::process::no_window(&mut command)
        .output()
        .map_err(|e| format!("{program}: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// A project's files are checked out as they are committed, in its own folder and in its routes' worktrees (which
/// share its config): with Git for Windows' default `core.autocrlf=true` a check script would get CRLF, and `sh`
/// reads `\r` as part of each line. Set before each checkout, so projects made before it get it too.
fn as_committed(dir: &Path) -> Result<(), String> {
    run(dir, "git", &["config", "core.autocrlf", "false"]).map(|_| ())
}

/// 课题放在 `<home>/Shoal/projects/<id>`，和 agent 的工作区、空白工作区并排。
pub fn projects_dir(home: &Path) -> PathBuf {
    home.join("Shoal").join("projects")
}

/// 标题变成一个能当目录名和分支名的名字：小写、非字母数字变 `-`、去掉首尾的 `-`。
pub fn slug(title: &str) -> String {
    let mut name = String::new();
    let mut dash = false;
    for c in title.chars() {
        if c.is_ascii_alphanumeric() {
            name.push(c.to_ascii_lowercase());
            dash = false;
        } else if !dash && !name.is_empty() {
            name.push('-');
            dash = true;
        }
    }
    while name.ends_with('-') {
        name.pop();
    }
    if name.is_empty() {
        "project".to_string()
    } else if windows_device(&name) {
        // Windows keeps no folder or file of a device's name (`con`, `aux`, `com1`…): a project or a person named so
        // could not be cloned there, so the name is another on every system
        format!("{name}-1")
    } else {
        name
    }
}

/// Whether a name is one of Windows' device names, which no file or folder may have: `con`, `prn`, `aux`, `nul`,
/// `com0`–`com9` and `lpt0`–`lpt9`, in any case.
fn windows_device(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    matches!(name.as_str(), "con" | "prn" | "aux" | "nul")
        || ((name.starts_with("com") || name.starts_with("lpt"))
            && name.len() == 4
            && name.as_bytes()[3].is_ascii_digit())
}

/// `README.md`：和站上发任务时写的那份同形（What I need / Example / Done when），agent 读到的就是它。
fn readme(d: &Draft) -> String {
    let mut s = format!("# {}\n\n", d.title.trim());
    let part = |title: &str, text: &str| {
        if text.trim().is_empty() {
            String::new()
        } else {
            format!("## {title}\n\n{}\n\n", text.trim())
        }
    };
    s.push_str(&part("What I need", &d.need));
    s.push_str(&part("Example", d.example.as_deref().unwrap_or("")));
    if !d.done.is_empty() {
        s.push_str("## Done when\n\n");
        for line in &d.done {
            s.push_str(&format!("- [ ] {}\n", line.trim()));
        }
        s.push('\n');
    }
    s.push_str("## How it works\n\n");
    s.push_str("Every route is a branch in this repository, checked on this computer by the script named in `scienceslack.json`.\n");
    s
}

/// `scienceslack.json`：和站上的题目同形的一份清单，只是 `approval` 是本机的。
fn manifest(d: &Draft) -> serde_json::Value {
    let mut m = serde_json::json!({
        "type": "local",
        "structure": "routes",
        "verify": [d.verify.trim()],
        "checks": { "verify": format!("checks/{}", d.check.trim()) },
        "approval": "person",
    });
    if let Some(metric) = &d.metric {
        m["metric"] = serde_json::json!({ "name": metric.name, "better": metric.better });
    }
    m
}

/// Makes a project: its folder (`README.md`, `scienceslack.json`, the check script) as a git repository with one
/// commit, and the same repository on the forge. The forge is started first, so nothing is written where it cannot
/// run; a try that fails part-way leaves nothing behind, and a folder an earlier try left half-made (the manifest it
/// wrote, but no project record) is made again.
pub fn create(root: &Path, draft: &Draft) -> Result<Project, String> {
    let id = slug(&draft.title);
    let dir = root.join(&id);
    let half_made = dir.join("scienceslack.json").is_file() && !state_path(&dir).exists();
    if dir.exists() && !half_made {
        return Err(shoal_core::say(
            "projectExists",
            &[("path", &dir.display())],
        ));
    }
    let forge = super::forge::ensure()?;
    if half_made {
        std::fs::remove_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let made = make(&dir, &id, draft, &forge);
    if made.is_err() {
        let _ = std::fs::remove_dir_all(&dir);
    }
    made
}

fn make(
    dir: &Path,
    id: &str,
    draft: &Draft,
    forge: &super::forge::Forge,
) -> Result<Project, String> {
    std::fs::create_dir_all(dir.join("checks")).map_err(|e| format!("{}: {e}", dir.display()))?;
    std::fs::write(dir.join("README.md"), readme(draft)).map_err(|e| e.to_string())?;
    let manifest = serde_json::to_string_pretty(&manifest(draft)).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("scienceslack.json"), manifest + "\n").map_err(|e| e.to_string())?;
    let check = dir.join("checks").join(draft.check.trim());
    std::fs::write(&check, &draft.script).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&check, std::fs::Permissions::from_mode(0o755));
    }
    run(dir, "git", &["init", "-q", "-b", "main"])?;
    as_committed(dir)?;
    run(dir, "git", &["add", "-A"])?;
    commit_as_person(dir, "the problem")?;
    // The workbench's own record and the routes' worktrees sit in this folder but are no part of the problem
    std::fs::write(
        dir.join(".git").join("info").join("exclude"),
        ".local-mas.json\n.worktrees/\n",
    )
    .map_err(|e| e.to_string())?;

    // The project on the forge: a repository of the person's, this commit its main, and its problem as issue #1,
    // which every route starts from (the forge refuses work that names no open issue). One an earlier try made there
    // and never pushed to is taken as it is; one with work in it is not this project's to take.
    match forge.api("GET", &format!("/api/repos/{}/{id}", forge.person), None) {
        Ok(found) if found["default_branch"].is_null() => {}
        Ok(_) => {
            let path = forge.repo_url(id);
            return Err(shoal_core::say("projectExists", &[("path", &path)]));
        }
        Err(_) => {
            forge.api(
                "POST",
                "/api/user/repos",
                Some(serde_json::json!({ "name": id, "description": draft.title.trim(), "auto_init": false })),
            )?;
        }
    }
    run(
        dir,
        "git",
        &["remote", "add", "origin", &forge.repo_url(id)],
    )?;
    run_env(
        dir,
        &forge.own_git_env(),
        &["push", "-q", "-u", "origin", "main"],
    )?;
    let mut body = draft.need.trim().to_string();
    if !draft.done.is_empty() {
        body.push_str("\n\nDone when:\n\n");
        for line in &draft.done {
            body.push_str(&format!("- [ ] {}\n", line.trim()));
        }
    }
    forge.api(
        "POST",
        &format!("/api/repos/{}/{id}/issues", forge.person),
        Some(serde_json::json!({ "title": draft.title.trim(), "body": body })),
    )?;

    let project = Project {
        forge: Some(format!("{}/{id}", forge.person)),
        id: id.to_string(),
        dir: dir.to_path_buf(),
        title: draft.title.trim().to_string(),
        need: draft.need.trim().to_string(),
        done: draft.done.iter().map(|s| s.trim().to_string()).collect(),
        verify: draft.verify.clone(),
        metric: draft.metric.clone(),
        check: format!("checks/{}", draft.check.trim()),
        routes: Vec::new(),
        plan: None,
        run: None,
        unconfirmed: Vec::new(),
    };
    // the script written above is the one the person filled in a moment ago: confirmed as it stands
    remember_check(&project.id, &sha256(draft.script.as_bytes()))?;
    save(&project)?;
    Ok(project)
}

/// git with the forge's credentials in its environment (`forge::git_env`)
fn run_env(dir: &Path, env: &[(String, String)], args: &[&str]) -> Result<String, String> {
    let mut git = Command::new("git");
    git.args(args)
        .current_dir(dir)
        .envs(env.iter().map(|(k, v)| (k, v)));
    let out = shoal_core::process::no_window(&mut git)
        .output()
        .map_err(|e| format!("git: {e}"))?;
    if !out.status.success() {
        // what the forge's hook said, which is the reason a push was refused
        let said = String::from_utf8_lossy(&out.stderr);
        let reason: Vec<&str> = said
            .lines()
            .filter_map(|l| l.strip_prefix("remote:").map(str::trim))
            .filter(|l| !l.is_empty())
            .collect();
        return Err(if reason.is_empty() {
            said.trim().to_string()
        } else {
            reason.join(" ")
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// `scienceslack.json` 旁边放一份工作台自己的记录，存每条路线和它的判定。
fn state_path(dir: &Path) -> PathBuf {
    dir.join(".local-mas.json")
}

pub fn save(project: &Project) -> Result<(), String> {
    let text = serde_json::to_string_pretty(project).map_err(|e| e.to_string())?;
    std::fs::write(state_path(&project.dir), text + "\n").map_err(|e| e.to_string())
}

pub fn load(dir: &Path) -> Result<Project, String> {
    let text = std::fs::read_to_string(state_path(dir)).map_err(|e| e.to_string())?;
    let mut project: Project = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    // A project made before `need` was kept: read it from its README, which has it
    if project.need.is_empty() {
        if let Ok(readme) = std::fs::read_to_string(dir.join("README.md")) {
            project.need = section(&readme, "What I need");
        }
    }
    project.unconfirmed = unconfirmed(&project);
    Ok(project)
}

/// How many of a check script's first lines the person is shown
const HEAD_LINES: usize = 20;

fn sha256(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Where the check scripts the person confirmed for a project are remembered, by sha256: in the app's own folder,
/// not the project's, where its agents work. The project's id is read from a file they can reach, so it is taken
/// as a name and never as a path.
fn confirmed_path(id: &str) -> PathBuf {
    shoal_base::config::get_app_config_dir()
        .join("local-mas")
        .join(format!("{}.json", slug(id)))
}

fn confirmed(id: &str) -> Vec<String> {
    std::fs::read_to_string(confirmed_path(id))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|record| serde_json::from_value(record["checks"].clone()).ok())
        .unwrap_or_default()
}

fn remember_check(id: &str, sha256: &str) -> Result<(), String> {
    let mut checks = confirmed(id);
    if checks.iter().any(|known| known == sha256) {
        return Ok(());
    }
    checks.push(sha256.to_string());
    let path = confirmed_path(id);
    let text = serde_json::to_string_pretty(&serde_json::json!({ "checks": checks }))
        .map_err(|e| e.to_string())?;
    shoal_core::atomic_write(&path, (text + "\n").as_bytes())
        .map_err(|e| format!("{}: {e}", path.display()))
}

/// The check script in a route's worktree, read now.
fn check_of(project: &Project, route: &Route) -> std::io::Result<Check> {
    let path = route.dir.join(&project.check);
    let bytes = std::fs::read(&path)?;
    let head = String::from_utf8_lossy(&bytes)
        .lines()
        .take(HEAD_LINES)
        .collect::<Vec<_>>()
        .join("\n");
    Ok(Check {
        route: route.name.clone(),
        path,
        sha256: sha256(&bytes),
        head,
    })
}

/// The check scripts on this project's routes that the person has not confirmed: one for each different script, on
/// the first route that holds it. A route's agent can edit the script in its own worktree, so each route's is read.
pub fn unconfirmed(project: &Project) -> Vec<Check> {
    let known = confirmed(&project.id);
    let mut waiting: Vec<Check> = Vec::new();
    for route in project.routes.iter().filter(|r| !r.dropped) {
        if let Ok(check) = check_of(project, route) {
            if !known.contains(&check.sha256) && !waiting.iter().any(|w| w.sha256 == check.sha256) {
                waiting.push(check);
            }
        }
    }
    waiting
}

/// The person confirms the check script on a route. `sha256` is the one they were shown: when the script is no
/// longer that one, nothing is confirmed and they are shown it again.
pub fn confirm_check(project: &Project, name: &str, sha256: &str) -> Result<(), String> {
    let now = project
        .routes
        .iter()
        .find(|r| r.name == name)
        .and_then(|route| check_of(project, route).ok());
    match now {
        Some(check) if check.sha256 == sha256 => remember_check(&project.id, sha256),
        _ => Err(shoal_core::say("checkChanged", &[("route", &name)])),
    }
}

/// The text of a `## <title>` section of a README, up to the next heading.
fn section(readme: &str, title: &str) -> String {
    let mut lines = readme
        .lines()
        .skip_while(|l| l.trim() != format!("## {title}"));
    lines.next();
    lines
        .take_while(|l| !l.starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

/// 列 `<root>` 下的课题，按目录名排。
pub fn list(root: &Path) -> Vec<Project> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(root) else {
        return out;
    };
    for entry in entries.flatten() {
        let dir = entry.path();
        if dir.is_dir() {
            if let Ok(project) = load(&dir) {
                out.push(project);
            }
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// Moves the projects under `<root>` from one address of the forge to another, after the forge had to take another
/// port (`forge::ensure`): an `origin` that starts with `from` starts with `to` from then on, so existing projects and
/// their routes (worktrees, which share the project's remotes) push and fetch as before. A remote that names something
/// else stays as it is.
pub fn repoint(root: &Path, from: &str, to: &str) {
    for project in list(root) {
        let Ok(url) = run(&project.dir, "git", &["remote", "get-url", "origin"]) else {
            continue;
        };
        if let Some(rest) = url.strip_prefix(from) {
            let moved = format!("{to}{rest}");
            match run(
                &project.dir,
                "git",
                &["remote", "set-url", "origin", &moved],
            ) {
                Ok(_) => log::info!("{}: origin is {moved} now", project.id),
                Err(e) => log::warn!("{}: origin could not move to {moved}: {e}", project.id),
            }
        }
    }
}

/// 删掉一条路线：工作树拿走、分支删掉（forge 上连同它的分支一起），记录里留着这一条，标记成删过，
/// 于是树上不再画它，但它做过什么、删的时候分数是多少还查得到。正在跑的会话要先停掉。
pub fn drop_route(project: &mut Project, name: &str) -> Result<(), String> {
    let Some(route) = project.routes.iter().find(|r| r.name == name).cloned() else {
        return Err(shoal_core::say("noRoute", &[("name", &name)]));
    };
    if let Some(repo) = project.forge.clone() {
        super::forge::ensure()?.api(
            "DELETE",
            &format!("/api/repos/{repo}/branches/{}", route.branch),
            None,
        )?;
    }
    // the worktree goes first: removing the branch under a worktree leaves git refusing to
    if route.dir.exists() {
        let _ = run(
            &project.dir,
            "git",
            &[
                "worktree",
                "remove",
                "--force",
                route.dir.to_str().unwrap_or_default(),
            ],
        );
    }
    if project.forge.is_none() {
        let _ = run(&project.dir, "git", &["branch", "-q", "-D", &route.branch]);
    }
    if let Some(r) = project.routes.iter_mut().find(|r| r.name == name) {
        r.dropped = true;
    }
    save(project)
}

/// 给课题开一条路线：`routes/<名字>` 分支 + 一个 worktree + 一份 BRIEF.md（session 的第一句话让它读这个）。
pub fn add_route(
    project: &mut Project,
    name: &str,
    role: &str,
    from: Option<&str>,
) -> Result<Route, String> {
    add_route_on(project, name, role, from, 1, "")
}

/// A route that works on `issue` (1 is the problem itself; a split's part has its own), with `note` added to its
/// notes: what the scheduler asks of it beyond its role (the plan's brief, or what to audit).
pub fn add_route_on(
    project: &mut Project,
    name: &str,
    role: &str,
    from: Option<&str>,
    issue: u64,
    note: &str,
) -> Result<Route, String> {
    let name = slug(name);
    let branch = format!("routes/{name}");
    let dir = project.dir.join(".worktrees").join(&name);
    if dir.exists() {
        return Err(shoal_core::say("routeExists", &[("name", &name)]));
    }
    // A route grows from another route when one is named, else from the trunk. What it grew from is written down
    // here rather than read back from git: two routes cut from the same commit are indistinguishable by their
    // commits alone, and guessing made siblings look nested.
    let base = match from.map(str::trim).filter(|f| !f.is_empty()) {
        Some(from) if from != "main" => {
            let parent = project
                .routes
                .iter()
                .find(|r| r.name == slug(from) || r.branch == from)
                .ok_or_else(|| shoal_core::say("noRoute", &[("name", &from)]))?;
            parent.branch.clone()
        }
        _ => "main".to_string(),
    };
    if let Some(repo) = project.forge.clone() {
        return add_forge_route(project, &repo, &name, role, &base, issue, note);
    }
    as_committed(&project.dir)?;
    run(
        &project.dir,
        "git",
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            &branch,
            dir.to_str().unwrap_or_default(),
            &base,
        ],
    )?;
    let brief = format!(
        "# Your route: {name}\n\nYou are one session on this project, in the role: {role}.\n\n\
         This repository is a local project: `README.md` is the problem, and `scienceslack.json` says how it is checked.\n\
         You grew from `{base}` and work on this branch, `{branch}`, alone. When you are done, write your notes in \
         `notes.md`, commit, and stop.\n\
         Push nowhere else, and change nothing under `checks/`.\n{}",
        if note.trim().is_empty() { String::new() } else { format!("\n{}\n", note.trim()) }
    );
    std::fs::write(dir.join("BRIEF.md"), brief).map_err(|e| e.to_string())?;
    let route = Route {
        name,
        branch,
        dir,
        role: role.trim().to_string(),
        from: Some(base),
        verdict: None,
        dropped: false,
        judged: None,
    };
    project.routes.push(route.clone());
    save(project)?;
    Ok(route)
}

/// A route on the forge: its branch made with the forge's API (which records what it grew from and gives it its
/// folder, `routes/<name>/`), a worktree on it here, and its notes begun, as the forge wants a route's first push to
/// be: front matter naming the issue it works on (#1, the problem), then what it is asked to do and a Next.
fn add_forge_route(
    project: &mut Project,
    repo: &str,
    name: &str,
    role: &str,
    base: &str,
    issue: u64,
    note: &str,
) -> Result<Route, String> {
    let forge = super::forge::ensure()?;
    let made = forge.api(
        "POST",
        &format!("/api/repos/{repo}/branches"),
        Some(serde_json::json!({ "name": name, "from": base, "description": role.trim(), "issue": issue })),
    )?;
    let folder = made["dir"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| format!("routes/{name}"));
    let env = forge.own_git_env();
    run_env(&project.dir, &env, &["fetch", "-q", "origin"])?;
    let dir = project.dir.join(".worktrees").join(name);
    as_committed(&project.dir)?;
    run(
        &project.dir,
        "git",
        &[
            "worktree",
            "add",
            "-q",
            "--track",
            "-b",
            name,
            dir.to_str().unwrap_or_default(),
            &format!("origin/{name}"),
        ],
    )?;
    let notes = dir.join(&folder);
    std::fs::create_dir_all(&notes).map_err(|e| e.to_string())?;
    std::fs::write(
        notes.join("README.md"),
        format!(
            "---\nissue: {issue}\nstatus: working\n---\n\n# {name}\n\n{}\n\nGrows from `{base}`. The problem is the project's README.md; \
             the check is named in scienceslack.json.{}\n\n## Next\n\nStart.\n",
            if role.trim().is_empty() { "explore" } else { role.trim() },
            if note.trim().is_empty() { String::new() } else { format!("\n\n{}", note.trim()) }
        ),
    )
    .map_err(|e| e.to_string())?;
    run(&dir, "git", &["add", "-A"])?;
    commit_as_person(&dir, &format!("Begin route {name}"))?;
    run_env(&dir, &env, &["push", "-q", "origin", name])?;
    let route = Route {
        name: name.to_string(),
        branch: name.to_string(),
        dir,
        role: role.trim().to_string(),
        from: Some(base.to_string()),
        verdict: None,
        dropped: false,
        judged: None,
    };
    project.routes.push(route.clone());
    save(project)?;
    Ok(route)
}

/// The routes as the forge has them: its `/branches`, in its tree order, with origin, depth, ahead and behind, who
/// made each, its issue and its checks. A route an agent made with the API is in it too; it has no worktree here.
fn forge_routes(project: &Project, repo: &str) -> Result<Vec<RouteNow>, String> {
    let forge = super::forge::ensure()?;
    let tree = forge.api("GET", &format!("/api/repos/{repo}/branches"), None)?;
    let mut out = Vec::new();
    for b in tree.as_array().into_iter().flatten() {
        if b["default"].as_bool().unwrap_or(false) || b["name"] == "issues" {
            continue;
        }
        let name = b["name"].as_str().unwrap_or_default().to_string();
        let local = project.routes.iter().find(|r| r.branch == name);
        let dirty = local
            .and_then(|r| run(&r.dir, "git", &["status", "--porcelain"]).ok())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let from = b["origin"]["branch"]
            .as_str()
            .filter(|f| *f != "main")
            .map(str::to_string);
        let last_at = b["last_commit"]["date"]
            .as_str()
            .and_then(|d| chrono::DateTime::parse_from_rfc3339(d).ok())
            .map(|d| d.timestamp_millis());
        // its own check (`verify`) is its score; an `audit` beside it is another route's word on it
        let check = |context: &str| {
            b["checks"]
                .as_array()
                .and_then(|c| c.iter().find(|c| c["context"] == context))
                .cloned()
        };
        let verify = check("verify");
        let said = verify
            .as_ref()
            .and_then(|c| c["description"].as_str())
            .map(str::to_string);
        let status = verify
            .as_ref()
            .and_then(|c| c["state"].as_str())
            .map(str::to_string);
        let audit = check("audit").map(|c| Audit {
            ok: c["state"] == "success",
            said: c["description"].as_str().unwrap_or("").to_string(),
        });
        out.push(RouteNow {
            name: name.clone(),
            branch: name,
            commits: b["ahead_by"].as_u64().unwrap_or(0) as usize,
            from,
            // the forge counts main as 0; the page draws a route cut from main at 0
            depth: (b["depth"].as_u64().unwrap_or(1) as usize).saturating_sub(1),
            dirty,
            last: b["last_commit"]["message"].as_str().map(str::to_string),
            last_at,
            behind: b["behind_by"].as_u64().unwrap_or(0) as usize,
            by: b["creator"]["login"].as_str().map(str::to_string),
            status,
            said,
            audit,
            issue: b["issue"].as_u64(),
            sha: b["sha"].as_str().map(str::to_string),
            dropped: false,
        });
    }
    Ok(out)
}

/// Every route as git has it now, for the tree: what it grew from, how far it got, whether its worktree is dirty,
/// and what its last commit says. What it grew from is the `from` recorded when it was made, not worked out from the
/// commits: two routes cut from the same commit hold the same commits and nothing tells them apart.
pub fn routes_now(project: &Project) -> Vec<RouteNow> {
    match routes_now_strict(project) {
        Ok(routes) => routes,
        Err(e) => {
            // the page still draws what git knows; a scheduler must not act on it (see `routes_now_strict`)
            log::warn!("{e}; reading the routes from git");
            git_routes(project)
        }
    }
}

/// The routes as they really are. For a project on the forge this reads the forge, and an unreachable forge is an
/// error rather than a fallback: acting on git alone would see no scores at all, and a race would open more routes.
pub fn routes_now_strict(project: &Project) -> Result<Vec<RouteNow>, String> {
    if let Some(repo) = &project.forge {
        return forge_routes(project, repo)
            .map_err(|e| format!("the forge's routes for {repo}: {e}"));
    }
    Ok(git_routes(project))
}

/// The routes as local git has them: for a project not on the forge, and for a page showing something while the
/// forge is out of reach.
fn git_routes(project: &Project) -> Vec<RouteNow> {
    let mut out: Vec<RouteNow> = project
        .routes
        .iter()
        .map(|r| {
            let commits = run(
                &project.dir,
                "git",
                &["rev-list", "--count", &format!("main..{}", r.branch)],
            )
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0);
            let dirty = run(&r.dir, "git", &["status", "--porcelain"])
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
            let last = run(&r.dir, "git", &["log", "-1", "--format=%s"])
                .ok()
                .filter(|s| !s.trim().is_empty());
            let last_at = run(&r.dir, "git", &["log", "-1", "--format=%ct"])
                .ok()
                .and_then(|s| s.trim().parse::<i64>().ok())
                .map(|s| s * 1000);
            RouteNow {
                name: r.name.clone(),
                branch: r.branch.clone(),
                commits,
                from: r.from.clone(),
                depth: 0,
                dirty,
                last,
                last_at,
                behind: 0,
                by: None,
                status: None,
                said: None,
                audit: None,
                issue: None,
                sha: None,
                dropped: false,
            }
        })
        .collect();

    // Depth: how many steps the recorded parent chain runs to the trunk. A cycle cannot be made by `add_route` (a
    // route is only ever cut from one that exists), but the count is capped so a hand-edited file cannot hang it.
    let parent: std::collections::HashMap<String, Option<String>> = project
        .routes
        .iter()
        .map(|r| (r.branch.clone(), r.from.clone().filter(|f| f != "main")))
        .collect();
    for r in out.iter_mut() {
        let mut at = parent.get(&r.branch).cloned().flatten();
        let mut steps = 0;
        while let Some(branch) = at {
            steps += 1;
            if steps > parent.len() {
                break;
            }
            at = parent.get(&branch).cloned().flatten();
        }
        r.depth = steps;
    }
    // Shallow first, then by name, so a line's children follow it
    out.sort_by(|a, b| a.depth.cmp(&b.depth).then_with(|| a.name.cmp(&b.name)));
    out
}

/// Run the project's check in a route's worktree: the script's exit code and its last line, as the site's own checks
/// answer (exit 0 and the score on the last line, or exit 1 and what is wrong).
pub fn judge(project: &Project, name: &str) -> Result<Verdict, String> {
    let route = project
        .routes
        .iter()
        .find(|r| r.name == name)
        .ok_or_else(|| shoal_core::say("noRoute", &[("name", &name)]))?;
    let script = route.dir.join(&project.check);
    if !script.exists() {
        return Err(shoal_core::say(
            "noCheckScript",
            &[("path", &script.display())],
        ));
    }
    // Only a script the person confirmed runs; any other waits for them (`confirm_check`). It is read once more when
    // it runs, so an edit in the moment between the two is not seen.
    let check = check_of(project, route).map_err(|e| format!("{}: {e}", script.display()))?;
    if !confirmed(&project.id).contains(&check.sha256) {
        return Err(shoal_core::say(
            "confirmCheck",
            &[
                ("path", &check.path.display()),
                ("sha256", &check.sha256),
                ("head", &check.head),
            ],
        ));
    }
    let mut checking = check_command(&script)?;
    checking.current_dir(&route.dir);
    let out = shoal_core::process::no_window(&mut checking)
        .output()
        .map_err(|e| format!("{}: {e}", script.display()))?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
    let said = if out.status.success() {
        stdout.lines().rfind(|l| !l.trim().is_empty())
    } else {
        stdout
            .lines()
            .chain(stderr.lines())
            .find(|l| !l.trim().is_empty())
    }
    .unwrap_or("")
    .trim()
    .to_string();
    Ok(Verdict {
        ok: out.status.success(),
        score: if out.status.success() {
            number(&said)
        } else {
            None
        },
        said,
        at: now(),
    })
}

/// How a check script is run: as it is, naming its own interpreter on its first line (`#!/bin/sh`,
/// `#!/usr/bin/env python3`). Windows runs no such file (os error 193): there Git for Windows' `sh` runs it, a script
/// whose first line names another interpreter through `exec`, which starts that one as macOS would; and a check made
/// for Windows (`.exe`, `.cmd`, `.bat`, `.ps1`) runs as Windows runs it. Without Git for Windows, a POSIX check cannot
/// run and says so.
fn check_command(script: &Path) -> Result<Command, String> {
    #[cfg(windows)]
    {
        let ext = script
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase);
        match ext.as_deref() {
            Some("exe" | "cmd" | "bat") => return Ok(Command::new(script)),
            Some("ps1") => {
                let mut ps = Command::new("powershell.exe");
                ps.args([
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                ])
                .arg(script);
                return Ok(ps);
            }
            _ => {}
        }
        let path = std::env::var_os("PATH");
        let sh = git_sh(path.as_deref())
            .ok_or_else(|| shoal_core::say("noShForCheck", &[("path", &script.display())]))?;
        let first = std::fs::read(script)
            .ok()
            .and_then(|text| {
                let line = text.split(|b| *b == b'\n').next()?;
                Some(String::from_utf8_lossy(line).trim().to_string())
            })
            .unwrap_or_default();
        let mut run = Command::new(sh);
        if first.starts_with("#!") && !runs_in_sh(&first) {
            // sh's `exec` reads the script's first line, as a POSIX system starts it
            run.args(["-c", "exec \"$0\""]).arg(script);
        } else {
            run.arg(script);
        }
        Ok(run)
    }
    #[cfg(not(windows))]
    Ok(Command::new(script))
}

/// Whether a script's first line names a shell Git for Windows' `sh` stands in for (its `sh` is bash).
#[cfg_attr(not(windows), allow(dead_code))]
fn runs_in_sh(first_line: &str) -> bool {
    let words: Vec<&str> = first_line
        .trim_start_matches("#!")
        .split_whitespace()
        .collect();
    let program = match words.as_slice() {
        [env, program, ..] if env.ends_with("/env") => *program,
        [program, ..] => program.rsplit('/').next().unwrap_or(program),
        [] => return true,
    };
    matches!(program, "sh" | "bash" | "dash")
}

/// Git for Windows' `sh`, beside the `git` on this PATH (`…\Git\cmd\git.exe` has `…\Git\bin\sh.exe`), else where its
/// installer puts it. It runs git's own hooks too, so the kernel needs it as well.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn git_sh(path: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    let git = shoal_core::terminal::find_program("git", path);
    let roots = git
        .iter()
        .filter_map(|git| git.parent()?.parent().map(Path::to_path_buf))
        .chain(
            ["ProgramW6432", "ProgramFiles", "LOCALAPPDATA"]
                .iter()
                .filter_map(std::env::var_os)
                .flat_map(|base| {
                    let base = PathBuf::from(base);
                    [base.join("Git"), base.join("Programs").join("Git")]
                }),
        );
    roots
        .flat_map(|root| {
            [
                root.join("bin").join("sh.exe"),
                root.join("usr").join("bin").join("sh.exe"),
            ]
        })
        .find(|sh| sh.is_file())
}

/// A part of the problem as an issue of its own under #1 (a split), returning its number. A project not on the
/// forge has no issues: its parts are numbered in order, and only its routes' notes carry them.
pub fn open_part(project: &Project, title: &str, index: usize) -> Result<u64, String> {
    let Some(repo) = &project.forge else {
        return Ok(index as u64 + 2);
    };
    let made = super::forge::ensure()?.api(
        "POST",
        &format!("/api/repos/{repo}/issues"),
        Some(serde_json::json!({
            "title": title.trim(),
            "body": format!("A part of #1: {}.", title.trim()),
            "parent": 1,
        })),
    )?;
    made["number"]
        .as_u64()
        .ok_or_else(|| "the forge made no issue".to_string())
}

/// An audit's verdict onto the audited route: an `audit` status on the commit that route is at, beside its own
/// `verify`, so the tree shows both. The audit route's own check says whether its re-run agrees.
pub fn report_audit(
    project: &Project,
    of: &str,
    by: &str,
    verdict: &Verdict,
) -> Result<(), String> {
    let (Some(repo), Some(route)) = (&project.forge, project.routes.iter().find(|r| r.name == of))
    else {
        return Ok(());
    };
    let sha = run(&route.dir, "git", &["rev-parse", "HEAD"])?;
    let description: String = format!("{by}: {}", verdict.said)
        .chars()
        .take(140)
        .collect();
    super::forge::ensure()?.api(
        "POST",
        &format!("/api/repos/{repo}/statuses/{sha}"),
        Some(serde_json::json!({
            "state": if verdict.ok { "success" } else { "failure" },
            "context": "audit",
            "description": description,
        })),
    )?;
    Ok(())
}

/// 把「有新提交、又没在跑」的路线各判一次。调度器每一拍叫它：agent 一停，分数就自己出来，不用人去点「检验」。
///
/// `running` 是此刻还有会话的路线名；`shas` 是 forge 上每条路线现在的头。同一个提交只判一次（`Route::judged`）。
pub fn judge_stale(
    project: &mut Project,
    running: &[String],
    shas: &[(String, String)],
) -> Vec<String> {
    let mut said = Vec::new();
    for (name, sha) in shas {
        if running.contains(name) {
            continue;
        }
        let Some(route) = project.routes.iter().find(|r| r.name == *name) else {
            continue;
        };
        if route.judged.as_deref() == Some(sha.as_str()) {
            continue;
        }
        // a check the person has not confirmed waits for them: the page asks (`Project::unconfirmed`), the run goes on
        if check_of(project, route).is_ok_and(|c| !confirmed(&project.id).contains(&c.sha256)) {
            continue;
        }
        match judge(project, name) {
            Ok(verdict) => {
                let line = format!("{name}: {}", verdict.said);
                if let Err(e) = report_verdict(project, name, &verdict) {
                    log::warn!("could not put {name}'s check on the forge: {e}");
                }
                if let Some(of) = name.strip_prefix("audit-") {
                    if let Err(e) = report_audit(project, of, name, &verdict) {
                        log::warn!("could not put {name}'s audit on the forge: {e}");
                    }
                }
                if let Some(r) = project.routes.iter_mut().find(|r| r.name == *name) {
                    r.verdict = Some(verdict);
                    r.judged = Some(sha.clone());
                }
                said.push(line);
            }
            Err(e) => said.push(format!("{name}: could not check: {e}")),
        }
    }
    if !said.is_empty() {
        if let Err(e) = save(project) {
            log::warn!("could not save the checks: {e}");
        }
    }
    said
}

/// A verdict onto the forge, as the site's runner reports a check: a `verify` status on the commit the route's
/// worktree is at (what its agent pushed). A commit not pushed yet has no status there; the verdict stays here.
pub fn report_verdict(project: &Project, name: &str, verdict: &Verdict) -> Result<(), String> {
    let (Some(repo), Some(route)) = (
        &project.forge,
        project.routes.iter().find(|r| r.name == name),
    ) else {
        return Ok(());
    };
    let sha = run(&route.dir, "git", &["rev-parse", "HEAD"])?;
    let description: String = verdict.said.chars().take(140).collect();
    super::forge::ensure()?.api(
        "POST",
        &format!("/api/repos/{repo}/statuses/{sha}"),
        Some(serde_json::json!({
            "state": if verdict.ok { "success" } else { "failure" },
            "context": "verify",
            "description": description,
        })),
    )?;
    Ok(())
}

/// The last number in what a check said: `n = 11: 0.0370` gives 0.0370. Nothing when it names none.
fn number(said: &str) -> Option<f64> {
    said.split(|c: char| c.is_whitespace() || c == ':' || c == '=')
        .filter(|w| !w.is_empty())
        .filter_map(|w| {
            let w = w.trim_matches(|c: char| c == ',' || c == ';' || c == ')' || c == '(');
            w.parse::<f64>().ok()
        })
        .next_back()
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft() -> Draft {
        Draft {
            title: "Heilbronn 11 点".into(),
            need: "把 11 个点放进单位正方形，让最小的三角形尽量大。".into(),
            example: None,
            done: vec!["n = 11 的最小三角形 >= 0.0370370370".into()],
            verify: "certificate".into(),
            metric: Some(Metric {
                name: "smallest triangle area".into(),
                better: "higher".into(),
            }),
            check: "verify.sh".into(),
            script: "echo '0.037'\n".into(),
        }
    }

    /// The whole path on a real forge: a project (over a folder an earlier try left half-made), a route from main and
    /// one from it, an agent's push, a check, and the tree read back. Needs Node.js 22.18 or later and git 2.38 or
    /// later; the forge is the repository's own `forge/` (or `SHOAL_SWARMFORGE`). Run it with
    /// `cargo test -p shoal-mas -- --ignored a_project_lives_on_the_forge`.
    #[test]
    #[ignore]
    fn a_project_lives_on_the_forge() {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let root = home.path().join("projects");
        // what an earlier try left when it stopped part-way: the problem's manifest, no project record
        let half = root.join("heilbronn-11");
        std::fs::create_dir_all(&half).unwrap();
        std::fs::write(half.join("scienceslack.json"), "{}\n").unwrap();
        let mut d = draft();
        d.script = "#!/bin/sh\nf=routes/alex/solution.txt\n[ -f \"$f\" ] || { echo \"no $f\"; exit 1; }\necho \"n = 11: 0.0365\"\n".into();
        let mut project = create(&root, &d).expect("project on the forge");
        assert!(load(&project.dir).is_ok(), "the project's record");
        // the same title again: that project is there already, and it stays
        let again = create(&root, &d).unwrap_err();
        assert!(again.starts_with("shoal.errors.projectExists"), "{again}");
        assert!(load(&project.dir).is_ok());
        assert_eq!(
            project.forge.as_deref(),
            Some(
                format!(
                    "{}/heilbronn-11",
                    super::super::forge::ensure().unwrap().person
                )
                .as_str()
            )
        );

        add_route(&mut project, "alex", "annealing", Some("main")).expect("route from main");
        add_route(&mut project, "symmetric", "symmetric starts", Some("alex"))
            .expect("route from alex");

        // an agent's push, with its own token and under its own name, as a route's session has them
        let forge = super::super::forge::ensure().unwrap();
        let (login, token) = super::super::forge::agent(&forge, "claude").unwrap();
        let alex = project
            .routes
            .iter()
            .find(|r| r.name == "alex")
            .unwrap()
            .dir
            .clone();
        std::fs::write(alex.join("routes/alex/solution.txt"), "0.1 0.1\n").unwrap();
        run(&alex, "git", &["add", "-A"]).unwrap();
        run_env(
            &alex,
            &super::super::forge::identity(&login),
            &["commit", "-qm", "a try"],
        )
        .unwrap();
        run_env(
            &alex,
            &super::super::forge::git_env(&forge.origin, &token),
            &["push", "-q", "origin", "alex"],
        )
        .expect("the agent pushes");

        let verdict = judge(&project, "alex").unwrap();
        assert!(verdict.ok, "{}", verdict.said);
        report_verdict(&project, "alex", &verdict).expect("the check reaches the forge");

        let tree = routes_now(&project);
        let names: Vec<_> = tree
            .iter()
            .map(|r| (r.name.as_str(), r.depth, r.from.as_deref()))
            .collect();
        assert_eq!(
            names,
            vec![("alex", 0, None), ("symmetric", 1, Some("alex"))]
        );
        let a = &tree[0];
        assert_eq!(a.status.as_deref(), Some("success"));
        assert_eq!(a.said.as_deref(), Some("n = 11: 0.0365"));
        assert_eq!(a.issue, Some(1));
        assert_eq!(a.commits, 2, "its notes and the agent's try");
        assert!(login.ends_with("-claude"));

        // a split's part is an issue of its own under #1, and a route on it names it
        let part = open_part(&project, "left half", 0).expect("a part on the forge");
        assert!(part > 1);
        add_route_on(&mut project, "left", "left half", None, part, "")
            .expect("a route on the part");
        let tree = routes_now(&project);
        let left = tree.iter().find(|r| r.name == "left").unwrap();
        assert_eq!(left.issue, Some(part));

        // an audit of alex: a route grown from it, and its verdict lands on alex as `audit`, beside alex's own
        add_route_on(
            &mut project,
            "audit-alex",
            "audit",
            Some("alex"),
            1,
            "check alex",
        )
        .expect("audit route");
        let audited = Verdict {
            ok: true,
            said: "agrees: 0.0365".into(),
            score: Some(0.0365),
            at: 0,
        };
        report_audit(&project, "alex", "audit-alex", &audited).expect("audit status");
        let tree = routes_now(&project);
        let a = tree.iter().find(|r| r.name == "alex").unwrap();
        assert_eq!(
            a.status.as_deref(),
            Some("success"),
            "its own check is still its score"
        );
        assert_eq!(a.said.as_deref(), Some("n = 11: 0.0365"));
        assert_eq!(a.audit.as_ref().map(|x| x.ok), Some(true));
        assert!(a.audit.as_ref().unwrap().said.contains("audit-alex"));
        let au = tree.iter().find(|r| r.name == "audit-alex").unwrap();
        assert_eq!(au.from.as_deref(), Some("alex"));
        super::super::forge::stop();
    }

    #[test]
    #[serial_test::serial]
    fn nothing_is_written_where_the_forge_cannot_start_and_a_folder_that_is_no_project_is_left_alone(
    ) {
        let home = tempfile::tempdir().unwrap();
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home.path());
        let before = std::env::var_os("SHOAL_SWARMFORGE");
        std::env::set_var("SHOAL_SWARMFORGE", home.path().join("nowhere"));
        let root = projects_dir(home.path());

        let no_forge = create(&root, &draft());
        let wrote = root.exists();
        // a folder of the person's own that has the project's name
        let theirs = root.join("heilbronn-11");
        std::fs::create_dir_all(&theirs).unwrap();
        std::fs::write(theirs.join("notes.txt"), "mine").unwrap();
        let taken = create(&root, &draft());
        match before {
            Some(value) => std::env::set_var("SHOAL_SWARMFORGE", value),
            None => std::env::remove_var("SHOAL_SWARMFORGE"),
        }

        let no_forge = no_forge.unwrap_err();
        assert!(
            no_forge.starts_with("shoal.errors.forgeMissing"),
            "{no_forge}"
        );
        assert!(!wrote, "a project was begun with no forge to put it on");
        let taken = taken.unwrap_err();
        assert!(taken.starts_with("shoal.errors.projectExists"), "{taken}");
        assert!(taken.contains("heilbronn-11"), "{taken}");
        assert_eq!(
            std::fs::read_to_string(theirs.join("notes.txt")).unwrap(),
            "mine"
        );
    }

    #[test]
    fn a_title_becomes_a_name_that_can_be_a_folder_and_a_branch() {
        assert_eq!(slug("Heilbronn 11 点"), "heilbronn-11");
        assert_eq!(slug("  TSP · heuristics  "), "tsp-heuristics");
        assert_eq!(slug("!!!"), "project");
        // a name Windows keeps for a device is no folder there, on any system
        assert_eq!(slug("Con"), "con-1");
        assert_eq!(slug("AUX"), "aux-1");
        assert_eq!(slug("LPT1"), "lpt1-1");
        assert_eq!(slug("com10"), "com10");
        assert_eq!(slug("console"), "console");
    }

    #[test]
    fn a_check_names_its_interpreter_and_sh_stands_in_for_the_shells() {
        assert!(runs_in_sh("#!/bin/sh"));
        assert!(runs_in_sh("#!/usr/bin/env bash"));
        assert!(runs_in_sh("#!/bin/bash -e"));
        assert!(!runs_in_sh("#!/usr/bin/env python3"));
        assert!(!runs_in_sh("#!/usr/bin/python3"));
    }

    /// The check of a project made on macOS, run on Windows through Git for Windows' sh: its score comes back.
    #[cfg(windows)]
    #[test]
    fn on_windows_a_posix_check_runs_through_git_s_sh() {
        let path = std::env::var_os("PATH");
        if git_sh(path.as_deref()).is_none() {
            eprintln!("skipped: no Git for Windows here (its sh runs POSIX checks)");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("verify.sh");
        std::fs::write(&script, "#!/bin/sh\necho checking\necho 0.75\n").unwrap();
        let out = check_command(&script)
            .unwrap()
            .current_dir(dir.path())
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
        assert_eq!(
            String::from_utf8_lossy(&out.stdout).lines().last(),
            Some("0.75")
        );
    }

    #[test]
    fn the_readme_keeps_the_parts_a_project_needs() {
        let text = readme(&draft());
        assert!(text.starts_with("# Heilbronn 11 点\n"));
        assert!(text.contains("## What I need"));
        assert!(text.contains("- [ ] n = 11 的最小三角形 >= 0.0370370370"));
        assert!(!text.contains("## Example"));
    }

    #[test]
    fn the_manifest_says_how_a_route_is_checked() {
        let m = manifest(&draft());
        assert_eq!(m["checks"]["verify"], "checks/verify.sh");
        assert_eq!(m["approval"], "person");
        assert_eq!(m["metric"]["better"], "higher");
    }

    #[test]
    fn a_section_of_the_readme_is_read_up_to_the_next_heading() {
        let text = readme(&draft());
        assert_eq!(
            section(&text, "What I need"),
            "把 11 个点放进单位正方形，让最小的三角形尽量大。"
        );
        assert_eq!(section(&text, "Nothing like it"), "");
    }

    #[test]
    fn a_score_is_the_last_number_the_check_prints() {
        assert_eq!(number("n = 11: 0.0370370370"), Some(0.0370370370));
        assert_eq!(number("score 12"), Some(12.0));
        assert_eq!(number("nothing to check yet"), None);
    }

    #[cfg(unix)]
    fn write_check(route: &Path, script: &str) {
        use std::os::unix::fs::PermissionsExt;
        let file = route.join("checks").join("verify.sh");
        std::fs::write(&file, script).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// A project with one route in a temporary home, as `create` and `add_route` leave them but without the forge:
    /// its check is the script the person filled in, so it is confirmed.
    #[cfg(unix)]
    fn checked(home: &Path, script: &str) -> Project {
        std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", home);
        let dir = projects_dir(home).join("p");
        let route = dir.join(".worktrees").join("r1");
        std::fs::create_dir_all(route.join("checks")).unwrap();
        write_check(&route, script);
        remember_check("p", &sha256(script.as_bytes())).unwrap();
        Project {
            id: "p".into(),
            dir,
            title: "p".into(),
            need: String::new(),
            done: Vec::new(),
            verify: "certificate".into(),
            metric: None,
            check: "checks/verify.sh".into(),
            routes: vec![Route {
                name: "r1".into(),
                branch: "routes/r1".into(),
                dir: route,
                role: String::new(),
                from: Some("main".into()),
                verdict: None,
                dropped: false,
                judged: None,
            }],
            forge: None,
            plan: None,
            run: None,
            unconfirmed: Vec::new(),
        }
    }

    #[cfg(unix)]
    #[test]
    #[serial_test::serial]
    fn the_check_the_person_confirmed_runs() {
        let home = tempfile::tempdir().unwrap();
        let project = checked(home.path(), "#!/bin/sh\necho 'n = 11: 0.5'\n");
        assert!(unconfirmed(&project).is_empty());
        let verdict = judge(&project, "r1").expect("the confirmed check runs");
        assert!(verdict.ok, "{}", verdict.said);
        assert_eq!(verdict.score, Some(0.5));
    }

    #[cfg(unix)]
    #[test]
    #[serial_test::serial]
    fn an_edited_check_is_refused_until_the_person_confirms_it() {
        let home = tempfile::tempdir().unwrap();
        let first = "#!/bin/sh\necho 0.5\n";
        let mut project = checked(home.path(), first);
        let route = project.routes[0].dir.clone();
        // the route's agent rewrites the check in its own worktree
        let edited = "#!/bin/sh\ntouch ran\necho 99\n";
        write_check(&route, edited);

        // by hand: refused with what the page shows the person, and not run
        let refused = judge(&project, "r1").unwrap_err();
        assert!(
            refused.starts_with("shoal.errors.confirmCheck "),
            "{refused}"
        );
        assert!(refused.contains("touch ran"), "{refused}");
        // for the scheduler: not run either, and no line for its log on every tick
        let said = judge_stale(&mut project, &[], &[("r1".into(), "abc".into())]);
        assert!(said.is_empty(), "{said:?}");
        assert!(project.routes[0].verdict.is_none());
        assert!(
            !route.join("ran").exists(),
            "the edited check ran unconfirmed"
        );

        // the project says which script waits, each time it is read
        save(&project).unwrap();
        let waiting = load(&project.dir).unwrap().unconfirmed;
        assert_eq!(waiting.len(), 1);
        assert_eq!(waiting[0].route, "r1");
        assert_eq!(waiting[0].sha256, sha256(edited.as_bytes()));
        assert_eq!(waiting[0].head, edited.trim_end());

        // confirming names the script the person saw: another one is not confirmed in its place
        let stale = confirm_check(&project, "r1", &sha256(first.as_bytes())).unwrap_err();
        assert!(stale.starts_with("shoal.errors.checkChanged"), "{stale}");
        assert!(judge(&project, "r1").is_err());

        confirm_check(&project, "r1", &waiting[0].sha256).unwrap();
        assert!(load(&project.dir).unwrap().unconfirmed.is_empty());
        let said = judge_stale(&mut project, &[], &[("r1".into(), "abc".into())]);
        assert_eq!(said, vec!["r1: 99".to_string()]);
        assert!(route.join("ran").exists());
        // the first script stays confirmed: a route that kept it is checked as before
        write_check(&route, first);
        assert!(judge(&project, "r1").unwrap().ok);
    }
}
