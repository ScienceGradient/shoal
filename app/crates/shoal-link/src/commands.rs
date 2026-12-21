//! What the pages ask about this computer on Shoal, each as a plain function on the person's own home.
//!
//! The shell gives each one a command of the same name. A function that is not `async` reads folders or waits on
//! the `shoal` command, so the shell runs it off the main thread. Arguments and results keep the shapes the page
//! already sends and reads; where the command took over what the old app did itself, the function says so.

use crate::channels::{self, PickUp};
use crate::jobs::{self, Hand, Space, Task};
use crate::kit::{self, Doctor, Kit, KitStatus, Login, Opened};
use crate::link::{self, Link, LinkedAgent};
use crate::progress::{self, Progress};
use crate::report::{self, ReportEntry, Session, Usage};
use crate::site::Client;
use crate::workspace::{self, AgentNow, WorkspaceInfo};
use serde::Serialize;
use shoal_core::say;
use shoal_core::terminal::Launch;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

type Env = Vec<(String, String)>;

fn home() -> PathBuf {
    shoal_base::config::get_home_dir()
}

/// The app's data folder: where it keeps what is its own (a job's terms, what was reported).
fn data() -> PathBuf {
    shoal_base::config::get_app_config_dir()
}

/// This computer on its site, read from the command's files now. `SHOAL_SITE` is read from the app's own
/// environment; where the person's shell sets another, the command's status says so (`here` is false).
fn current() -> Link {
    link::load(&home(), std::env::var("SHOAL_SITE").ok().as_deref())
}

fn agent_of<'a>(link: &'a Link, login: &str) -> Result<&'a LinkedAgent, String> {
    link.agents
        .iter()
        .find(|a| a.login == login)
        .ok_or_else(|| say("noAgent", &[]))
}

/// A development site is on this computer: the system's proxy usually does not forward it.
fn http(site: &str) -> reqwest::Client {
    shoal_base::http_client::get_for_url(site)
}

/// Asks the site as the first agent whose key is here: it answers as its person (the spaces it is in, the tasks
/// it can read). With no key, as nobody.
fn asks(link: &Link) -> Client {
    Client::new(
        http(&link.site),
        &link.site,
        link::first_token(&home(), link),
    )
}

/// The login shell's environment, kept for half a minute: while a request waits for its approval the page asks for
/// the status every few seconds, and each read of it starts the person's shell.
fn shell_env() -> Env {
    static KEPT: Mutex<Option<(Instant, Env)>> = Mutex::new(None);
    let mut kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
    kept_env(&mut kept, &home(), shoal_base::env::launch_base_env)
}

/// The environment kept, or read anew when it is older than half a minute. One that reaches no Node.js is not kept
/// (no `node` on its PATH, and none the app fetched into `home`): the person is told to get one, and "Check again"
/// then has to find it at once.
fn kept_env(kept: &mut Option<(Instant, Env)>, home: &Path, read: impl FnOnce() -> Env) -> Env {
    match kept {
        Some((at, env)) if at.elapsed() < Duration::from_secs(30) => env.clone(),
        _ => {
            let env = read();
            let reaches = kit::find(&env, "node").is_some() || kit::fetched_node(home).is_some();
            *kept = reaches.then(|| (Instant::now(), env.clone()));
            env
        }
    }
}

/// The command as it runs on this computer: in the person's home, from their login shell's environment, beside the
/// site the app reads, in the language the app is in. Reads that shell, so off the main thread.
fn computer_kit() -> Kit {
    Kit {
        home: home(),
        env: shell_env(),
        site: current().site,
        chinese: shoal_base::settings::in_chinese(),
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())
}

/// This computer on Shoal as the pages show it: no tokens, only whether each agent's key is there.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShoalLinkView {
    pub site: String,
    pub device: String,
    pub operator: Option<String>,
    pub agents: Vec<ShoalAgentView>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShoalAgentView {
    #[serde(flatten)]
    pub agent: LinkedAgent,
    /// whether the key file is there; if not, sign in again
    pub key: bool,
}

/// `shoal_link`: the site, the computer's name, its person and its agents, as `shoal login` left them.
pub fn shoal_link() -> ShoalLinkView {
    let home = home();
    let link = current();
    let agents = link
        .agents
        .into_iter()
        .map(|agent| ShoalAgentView {
            key: link::key_path(&home, &link.site, &agent.login).exists(),
            agent,
        })
        .collect();
    ShoalLinkView {
        site: link.site,
        device: link.device,
        operator: link.operator,
        agents,
    }
}

/// The agents whose key is here, as the pages list them.
fn with_keys(link: &Link) -> Vec<LinkedAgent> {
    let home = home();
    link.agents
        .iter()
        .filter(|a| link::key_path(&home, &link.site, &a.login).exists())
        .cloned()
        .collect()
}

/// `shoal_workspaces`: for each agent, the tasks cloned for it under `~/Shoal` (and the jobs of the old app's
/// workspace for its client, if that is still there).
pub fn shoal_workspaces() -> Vec<WorkspaceInfo> {
    let link = current();
    workspace::info(&home(), &link.site, &link.agents, &data())
}

/// `shoal_agents_now`: what each agent is doing now, from the command's marks: waiting first. Only agents whose
/// key is here.
pub fn shoal_agents_now() -> Vec<AgentNow> {
    let marks = workspace::marks(&workspace::run_dir(&home()), workspace::MARKS_FOR_SECS);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0.0, |d| d.as_secs_f64());
    workspace::agents_now(&with_keys(&current()), &marks, now)
}

/// Whether this computer on Shoal reads differently than at the last look (`seen`: what it read as then). A
/// sign-in or a sign-out done in a terminal changes the command's files under the app, and the pages would go on
/// showing who was here before. The first look only remembers.
// ponytail: the command's two small files are read at every look; the system's file events when a look every other
// second shows in a profile
pub fn shoal_link_changed(seen: &mut Option<String>) -> bool {
    let now = serde_json::to_string(&shoal_link()).unwrap_or_default();
    let changed = seen.as_ref().is_some_and(|was| *was != now);
    *seen = Some(now);
    changed
}

/// `shoal_open_workspace`: the folder to open for an agent, where its tasks' clones are. The shell opens it.
pub fn shoal_open_workspace(login: &str) -> Result<PathBuf, String> {
    agent_of(&current(), login)?;
    Ok(link::work_dir(&home()))
}

/// `shoal_kit_status`: what the `shoal` command says of this computer. Not installed and no Node.js are fields of
/// it, not errors. `checked` asks the site and the clients ("Check again"), which takes seconds; without it the
/// answer is from this computer's files, at once.
pub fn shoal_kit_status(checked: bool, own: Option<PathBuf>) -> KitStatus {
    let newest = own.as_deref().and_then(kit::copy_version);
    computer_kit().status_against(checked, newest.as_deref())
}

/// Signs this computer in, or asks for agents for more clients: `shoal login` in the background, which returns at
/// once. The status then carries `adding`, and `asking` with the link and the code the person approves at. Where
/// the command is not installed yet, the app's own copy of it (`own`, the package's folder the shell found) is run
/// to the same end, else the site's installer: either brings the command first.
pub async fn shoal_kit_login(login: Login, own: Option<PathBuf>) -> Result<(), String> {
    login_with(blocking(computer_kit).await?, login, own).await
}

/// The command where it is here and no older than the app's own copy; else the app's own copy, since today's sites
/// do not all hand the command out (an older command is replaced by it: it writes its launcher in the older one's
/// place); else the site's install line.
async fn login_with(kit: Kit, login: Login, own: Option<PathBuf>) -> Result<(), String> {
    let newest = own.as_deref().and_then(kit::copy_version);
    let (kit, current) = blocking(move || {
        let current = kit.program().is_some()
            && !kit::stale(kit.status(false).cli.as_deref(), newest.as_deref());
        (kit, current)
    })
    .await?;
    if current || (own.is_none() && kit.program().is_some()) {
        return blocking(move || kit.login(&login)).await?;
    }
    if let Some(own) = own {
        return blocking(move || kit.install_copy(&own, &login)).await?;
    }
    let site = match &login.site {
        Some(site) => link::normalize_site(site)?,
        None => kit.site.clone(),
    };
    let script = kit::installer(&http(&site), &site)
        .await?
        .ok_or_else(|| say("kitNotOffered", &[]))?;
    blocking(move || kit.install(&script, &login)).await?
}

/// `shoal_kit_add`: asks the site for an agent for one more client, in the background.
pub async fn shoal_kit_add(client: String, own: Option<PathBuf>) -> Result<(), String> {
    let one = Login {
        clients: vec![client],
        ..Login::default()
    };
    shoal_kit_login(one, own).await
}

/// The terminal for a change the command takes from its person at a terminal only: `allow-writes` (sessions run
/// what changes something on the site unasked) or `no-hooks` (sessions stop reporting their state). The shell starts
/// it; nothing is changed here. Reads the login shell, so off the main thread.
pub fn shoal_kit_switch_launch(which: &str) -> Result<Launch, String> {
    computer_kit().switch_launch(which)
}

/// `shoal_kit_add_cancel`: stops the login that waits. The request on the site lapses by itself.
pub fn shoal_kit_add_cancel() {
    kit::add_cancel();
}

/// `shoal_kit_link`: sets the clients up again as they are signed in, with the choices given (a choice left out
/// stays as it was); then the fresh status, or why not.
pub fn shoal_kit_link(hooks: Option<bool>, writes: Option<bool>) -> Result<KitStatus, String> {
    computer_kit().link(hooks, writes)
}

/// `shoal_kit_unlink`: `shoal logout`. Shoal goes out of every client; the agents and their keys stay.
pub fn shoal_kit_unlink() -> Result<KitStatus, String> {
    computer_kit().unlink()
}

/// `shoal update`: the newest command, each client set up again; then the fresh status.
pub fn shoal_kit_update() -> Result<KitStatus, String> {
    computer_kit().update()
}

/// After the app fetched a newer Node.js: where the command runs on an older one of the app's, it is set up again
/// on the new one (`Kit::renode`). Waits on the command, so off the main thread.
pub fn shoal_kit_renode() -> Result<(), String> {
    // the person's own Node.js runs the command, or the command is not here: nothing to start a shell for
    if kit::launcher_node(&home()).is_none() {
        return Ok(());
    }
    computer_kit().renode()
}

/// `shoal doctor --json`: every part that can break, checked, each with the line that mends it.
pub fn shoal_kit_doctor() -> Result<Doctor, String> {
    computer_kit().doctor()
}

/// What a `shoal://` link asks for, as the command reads it; nothing is started.
pub fn shoal_open_url(link: &str) -> Result<Opened, String> {
    computer_kit().open_url(link)
}

/// `shoal_tasks`: open tasks for spare time, the person's spaces' own among them.
pub async fn shoal_tasks() -> Result<Vec<Task>, String> {
    let link = current();
    let person = link.operator.clone().unwrap_or_default();
    jobs::fetch_all(&asks(&link), &person).await
}

/// `shoal_spaces`: the team spaces this computer's person is in. Not signed in, or a site without spaces: none.
pub async fn shoal_spaces() -> Result<Vec<Space>, String> {
    let link = current();
    let client = asks(&link);
    if !client.has_token() {
        return Ok(Vec::new());
    }
    let person = link.operator.clone().unwrap_or_default();
    jobs::spaces(&client, &person).await
}

// ---- the person, signed in through the app (person.rs)

fn person_store() -> crate::person::Store {
    crate::person::Store::system(&home())
}

/// The site and the session the app is signed in with there, for the app's own view of the site's pages: they
/// open signed in as the person, as a browser that signed in would. `None` while the app is not signed in.
pub fn shoal_person_session() -> Option<(String, String)> {
    let link = current();
    let kept = person_store().read(&link.site)?;
    Some((link.site, kept.session.expose().to_string()))
}

/// `shoal_person`: who the app is signed in as on this computer's site, if anyone.
pub fn shoal_person() -> crate::person::Person {
    crate::person::person(&current().site, &person_store())
}

/// `shoal_person_sign_in`: asks the site for a code the person approves in their browser. `app` is the app's name and
/// version, shown on the approval page.
pub async fn shoal_person_sign_in(app: String) -> Result<crate::person::Asked, String> {
    let link = current();
    let device = if link.device.is_empty() { device_name() } else { link.device.clone() };
    crate::person::ask(&Client::new(http(&link.site), &link.site, None), &device, &app).await
}

/// `shoal_person_sign_in_poll`: whether the person answered; approved, the session is kept.
pub async fn shoal_person_sign_in_poll() -> Result<crate::person::Answer, String> {
    let link = current();
    crate::person::poll(&Client::new(http(&link.site), &link.site, None), &person_store()).await
}

/// `shoal_person_sign_out`: the site ends the app's session, and it is forgotten here.
pub async fn shoal_person_sign_out() {
    let link = current();
    crate::person::sign_out(&Client::new(http(&link.site), &link.site, None), &person_store()).await
}

/// `shoal_person_me`: who the person is on the site, their team spaces and each space's agents; `None` once the site
/// ended the session.
pub async fn shoal_person_me() -> Result<Option<serde_json::Value>, String> {
    let link = current();
    crate::person::me(&Client::new(http(&link.site), &link.site, None), &person_store()).await
}

/// `shoal_person_approve_agents`: the person the app is signed in as approves the agents this computer's `shoal
/// login` asked for, by the request's code; `None` while the app is not signed in on this site.
pub async fn shoal_person_approve_agents(code: String) -> Result<Option<Vec<String>>, String> {
    // only the request this app's own login asked for: another is approved on the site, where the person sees it
    if crate::kit::printed_code().as_deref() != Some(code.as_str()) {
        log::warn!("person: not approving {code}, which this app's login did not ask for");
        return Ok(None);
    }
    let link = current();
    crate::person::approve_agents(&Client::new(http(&link.site), &link.site, None), &person_store(), &code).await
}

// ---- team files opened on this computer (team_files.rs)

fn team_files_kept() -> crate::team_files::Files {
    crate::team_files::Files::new(&data())
}

/// A team file opened here, and whether it is a document to open in its program (else it is shown in Finder).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedHere {
    pub path: std::path::PathBuf,
    pub document: bool,
}

/// A team file the pages link (`shoal://v1/team-file?…`), read from the site as the person and written here. `None`
/// for a link of another kind.
pub async fn shoal_team_file_open(url: &str) -> Option<Result<OpenedHere, String>> {
    let link = match crate::team_files::file_link(url)? {
        Ok(link) => link,
        Err(e) => return Some(Err(e)),
    };
    Some(async {
        let client = person_client();
        if link.site != client.site() {
            return Err(say("teamFileOtherSite", &[("site", &link.site)]));
        }
        let store = person_store();
        let me = crate::room::as_person(&client, &store)?;
        let (bytes, base) = crate::team_files::fetch(&me, &link.space, &link.name)
            .await
            .map_err(|e| crate::room::ended(&client, &store, e))?;
        let opened = team_files_kept().keep(&link.site, &link.space, &link.name, &base, &bytes)?;
        Ok(OpenedHere { document: crate::team_files::is_document(&link.name), path: opened.path })
    }
    .await)
}

/// `shoal_team_files`: the team files opened here, of the site the app is signed in to, and which changed here.
pub fn shoal_team_files() -> Vec<crate::team_files::Shown> {
    team_files_kept().shown(&current().site)
}

/// `shoal_team_file_save`: the copy here saved back to the team on the version it was read at; refused when the
/// file changed in the team since, the copy staying here.
pub async fn shoal_team_file_save(id: String) -> Result<(), String> {
    let kept = team_files_kept();
    let opened = kept.get(&id).ok_or_else(|| say("teamFileLink", &[]))?;
    let bytes = std::fs::read(&opened.path).map_err(|e| e.to_string())?;
    let client = person_client();
    let store = person_store();
    let me = crate::room::as_person(&client, &store)?;
    match crate::team_files::save(&me, &opened, &bytes).await {
        Ok(sha) => kept.saved(&id, &sha, &bytes),
        Err(e) if e.status() == Some(409) => Err(say("teamFileChangedThere", &[("name", &opened.name)])),
        Err(e) => Err(crate::room::ended(&client, &store, e)),
    }
}

/// `shoal_team_file_forget`: the copy here is not to be saved, and goes.
pub fn shoal_team_file_forget(id: String) -> Result<(), String> {
    team_files_kept().forget(&id)
}

fn person_client() -> Client {
    let link = current();
    Client::new(http(&link.site), &link.site, None)
}

/// `shoal_room_sessions`: a room's sessions as the site lists them to the person, with the hash of the own id of each
/// of theirs, and their sessions in no room yet.
pub async fn shoal_room_sessions(space: String, group: u64) -> Result<serde_json::Value, String> {
    crate::room::sessions(&person_client(), &person_store(), &space, group).await
}

/// `shoal_room_map`: puts one of the person's sessions in a room (`on`), or takes it out.
pub async fn shoal_room_map(space: String, group: u64, session: u64, on: bool) -> Result<(), String> {
    crate::room::map(&person_client(), &person_store(), &space, group, session, on).await
}

/// `shoal_room_message`: one message of a room, read as the person, to hand it to an agent.
pub async fn shoal_room_message(space: String, group: u64, message: u64) -> Result<crate::room::Message, String> {
    crate::room::message(&person_client(), &person_store(), &space, group, message).await
}

/// `shoal_room_share`: says a line in a room as the person, with a session's record as a Markdown file.
pub async fn shoal_room_share(space: String, group: u64, text: String, record: Option<(String, String)>) -> Result<u64, String> {
    crate::room::share(&person_client(), &person_store(), &space, group, &text, record).await
}

/// A message of a team group sent from its room on the site (`shoal://v1/team?…`): none for a link of another kind,
/// else the message or what is wrong with the link.
pub fn team_link(url: &str) -> Option<Result<crate::room::TeamLink, String>> {
    crate::room::team_link(url)
}

/// The launch of an agent on a message of a team group its person handed it: the command prepares the folder and
/// what the agent is told first (`shoal run team:… --print`), as that agent. It runs the command: off the main thread.
pub fn shoal_team_launch(login: &str, space: &str, group: u64, message: u64, words: Option<&str>) -> Result<Launch, String> {
    let link = current();
    let agent = agent_of(&link, login)?;
    let words = jobs::own_words(words)?;
    let plan = computer_kit().run_team_print(space, group, message, &agent.kit, words.as_deref())?;
    jobs::team_launch(&plan, agent)
}

/// `shoal_standby`: the listener of one of this computer's agents in a team space: read, turned on or off.
pub fn shoal_standby(space: String, action: String, client: String, trust: Option<String>) -> Result<serde_json::Value, String> {
    computer_kit().standby(&space, &action, &client, trust.as_deref())
}

/// `shoal_team_delivery`: whether the app types the team's prompts into the sessions its terminals run.
pub fn shoal_team_delivery() -> bool {
    crate::deliver::is_on(&data())
}

/// `shoal_set_team_delivery`: the person's own switch for it; off, the listener is told no session runs here.
pub fn shoal_set_team_delivery(on: bool) -> Result<bool, String> {
    crate::deliver::set_on(&data(), on)?;
    if !on {
        crate::deliver::Handoff::under(&home()).withdraw();
    }
    Ok(on)
}

/// This computer's name as the command gives it, where it has not signed in yet: the hostname's first part.
fn device_name() -> String {
    let host = std::process::Command::new("hostname").output().ok().map(|o| String::from_utf8_lossy(&o.stdout).to_string()).unwrap_or_default();
    let name: String = host.trim().split('.').next().unwrap_or_default().to_ascii_lowercase()
        .chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    let name = name.trim_matches('-').chars().take(39).collect::<String>();
    if name.is_empty() { "computer".into() } else { name }
}

/// `shoal_task`: one task by its issue, which a link from the site's task page opens here; for a review, the pull
/// request of that number. No kind given is a take.
pub async fn shoal_task(
    repository: String,
    number: u64,
    hand: Option<Hand>,
) -> Result<Task, String> {
    let hand = hand.unwrap_or_default();
    jobs::fetch_task(&asks(&current()), &repository, number, hand).await
}

/// `shoal_job_folder`: the folder a job for this task gets under `~/Shoal`, as the confirmation sheet shows it.
pub fn shoal_job_folder(login: &str, task: &Task, hand: Option<Hand>) -> Result<String, String> {
    agent_of(&current(), login)?;
    jobs::next_job_id(task, hand.unwrap_or_default())
}

/// The job folder that was opened.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStarted {
    pub id: String,
    /// the folder itself: the shell reads there what the task's repository brings
    pub dir: PathBuf,
}

/// `shoal_start_job`: has the command clone the task's project for this agent; the page then starts its client
/// (`shoal_launch_in_app`). The job's time budget and sandbox are kept with it, and so are which kind of hand-over
/// it is (`hand`; none is a take) and the person's own words (`say`): they hold for every start of it.
pub fn shoal_start_job(
    login: &str,
    task: &Task,
    budget_minutes: Option<u64>,
    sandbox: Option<bool>,
    hand: Option<Hand>,
    say: Option<String>,
) -> Result<JobStarted, String> {
    let link = current();
    let agent = agent_of(&link, login)?;
    let sent = jobs::Kept {
        terms: jobs::Terms {
            budget_minutes,
            sandbox: sandbox.unwrap_or(false),
        },
        hand: hand.unwrap_or_default(),
        say,
        ..jobs::Kept::default()
    };
    let home = home();
    let id = jobs::start(&computer_kit(), agent, task, &home, &data(), sent)?;
    Ok(JobStarted {
        dir: jobs::job_dir(&home, &id),
        id,
    })
}

/// `shoal_launch_in_app`: what a terminal in the app starts for this agent. With a job it is a claimed task, in
/// the job's folder, with the command's first words and the terms the job was sent with. Without one it is the
/// agent's client alone, the person's own session: the shell chooses its folder.
pub fn shoal_launch_in_app(login: &str, job: Option<&str>) -> Result<Launch, String> {
    let link = current();
    let agent = agent_of(&link, login)?;
    match job {
        Some(job) => jobs::launch(&computer_kit(), agent, job, &home(), &data()),
        None => jobs::agent_launch(agent),
    }
}

/// For resuming a terminal that was started for an agent: its client's program, whose it is and, for a job, the
/// claimed task's tier and the hosts its sandbox lets through. The arguments, the folder, the budget and the
/// sandbox are the ended terminal's own, which the shell fills in.
pub fn shoal_agent_launch(login: &str, job: Option<&str>) -> Result<Launch, String> {
    let link = current();
    let mut launch = jobs::agent_launch(agent_of(&link, login)?)?;
    launch.source = Some(shoal_core::terminal::LaunchSource::Agent {
        login: login.to_string(),
        job: job.map(str::to_string),
    });
    launch.tier = jobs::tier_of(job);
    launch.sandbox_hosts = jobs::sandbox_hosts(&link.site);
    Ok(launch)
}

/// A task sent from its page on the site (`shoal://v1/send?…`, `shoal://v1/run?…`): none for a link of another
/// kind, else the task or what is wrong with the link.
pub fn send_link(url: &str) -> Option<Result<jobs::SendLink, String>> {
    jobs::send_link(url)
}

/// At the app's start: forgets the terms of job folders that are gone.
pub fn sweep_terms() -> Result<(), String> {
    jobs::sweep_terms(&data())
}

/// `shoal_task_progress`: how far a task got on the site: its author, the job's pull request, its checks and
/// whether it was adopted.
pub async fn shoal_task_progress(
    repository: String,
    number: u64,
    branch: Option<String>,
) -> Result<Progress, String> {
    progress::fetch(&asks(&current()), &repository, number, branch.as_deref()).await
}

/// `shoal_channels`: the site's channels (`<site>/channels`), for links to people, agents and problems there: a
/// person's page is `<channels>/u/<name>`, a problem's room `<channels>/ref/<owner>/<repo>`. None when the site has
/// none; an error when the site cannot be asked, so the page asks again later.
pub async fn shoal_channels() -> Result<Option<String>, String> {
    channels::chat(&asks(&current()))
        .await
        .map_err(|e| e.to_string())
}

/// `shoal_channel_waiting`: how many items wait for each agent here in the channels, by name; an agent whose count
/// cannot be read is left out.
pub async fn shoal_channel_waiting() -> HashMap<String, usize> {
    let link = current();
    channels::waiting(&http(&link.site), &link, &home()).await
}

/// The agents a session of theirs runs for on this computer: one at work or waiting, as the command's marks say, or
/// one with a terminal open in the app (`in_app`, which the shell knows).
fn running(in_app: Vec<String>) -> HashSet<String> {
    let at_it = shoal_agents_now()
        .into_iter()
        .filter(|agent| agent.state != "idle")
        .map(|agent| agent.login);
    in_app.into_iter().chain(at_it).collect()
}

/// `shoal_pickups`: the agents here whose own person wrote to them on the web (a direct message, or a comment that
/// names them) while no session of theirs runs on this computer. None with the switch off (Settings › General).
/// It reads the same inbox the channel counts read, no more often.
pub async fn shoal_pickups(in_app: Vec<String>) -> Vec<PickUp> {
    if !shoal_base::settings::notify_pick_up() {
        return Vec::new();
    }
    let link = current();
    let running = blocking(move || running(in_app)).await.unwrap_or_default();
    channels::pick_ups(&http(&link.site), &link, &home(), &running).await
}

/// Those of `shoal_pickups` nobody was told of yet. They are kept as told, so each message is said once.
pub async fn pickup_news(in_app: Vec<String>) -> Vec<PickUp> {
    let waiting = shoal_pickups(in_app).await;
    channels::not_told(&data(), &current().site, &waiting)
}

/// A look for words left on the web every two minutes, the cadence the channel counts keep, for as long as the app
/// runs: with the window open or closed to the tray. `in_app` says which agents have a terminal open in the app;
/// `tell` is given what is new. Nothing is started here.
pub async fn pickup_run(
    in_app: impl Fn() -> Vec<String> + Send + Sync + 'static,
    tell: impl Fn(&[PickUp]) + Send + Sync + 'static,
) {
    // the first look waits for the terminals a session host kept to be joined
    let first = tokio::time::Instant::now() + Duration::from_secs(20);
    let mut interval = tokio::time::interval_at(first, channels::ASKED_EVERY);
    loop {
        interval.tick().await;
        if current().agents.is_empty() {
            continue;
        }
        let news = pickup_news(in_app()).await;
        if !news.is_empty() {
            tell(&news);
        }
    }
}

/// `shoal_report_log`: the last 20 reports, newest first, shown under Settings · Accounts.
pub fn shoal_report_log() -> Vec<ReportEntry> {
    report::recent()
}

/// `shoal_report_now`: one round of reports now. `sessions` are every client's sessions on this computer, and
/// `usage` what one used (none for a session the usage records do not have).
pub async fn shoal_report_now(
    sessions: &[Session],
    usage: &(dyn Fn(&Session) -> Option<Usage> + Sync),
) -> Vec<ReportEntry> {
    let link = current();
    let team = if crate::team_prefs::read(&data()).usage { team_spaces(&link).await } else { report::TeamSpaces::new() };
    report::report_once(&http(&link.site), &home(), &data(), &link, &team, sessions, usage).await;
    report::recent()
}

/// Each of this computer's agents' team spaces, as the person's own account says them; none while the person has
/// not signed in here (no room's session is then reported).
async fn team_spaces(link: &crate::link::Link) -> report::TeamSpaces {
    let mut team = report::TeamSpaces::new();
    let Ok(Some(me)) = crate::person::me(&Client::new(http(&link.site), &link.site, None), &person_store()).await else {
        return team;
    };
    let ours: Vec<&str> = link.agents.iter().map(|a| a.login.as_str()).collect();
    for space in me.get("spaces").and_then(|s| s.as_array()).into_iter().flatten() {
        let Some(name) = space.get("login").and_then(|l| l.as_str()) else { continue };
        for agent in space.get("agents").and_then(|a| a.as_array()).into_iter().flatten().filter_map(|a| a.as_str()) {
            if ours.contains(&agent) {
                team.entry(agent.to_string()).or_default().push(name.to_string());
            }
        }
    }
    team
}

/// What in the person's team spaces is for them since `after` (`room::attention`); none while not signed in.
pub async fn shoal_team_attention(after: Option<u64>) -> Result<Option<serde_json::Value>, String> {
    crate::room::attention(&person_client(), &person_store(), after).await
}

/// `shoal_team_prefs`: the person's switches for the team (`team_prefs`).
pub fn shoal_team_prefs() -> crate::team_prefs::TeamPrefs {
    crate::team_prefs::read(&data())
}

/// `shoal_set_team_prefs`: turn them on or off.
pub fn shoal_set_team_prefs(prefs: crate::team_prefs::TeamPrefs) -> Result<crate::team_prefs::TeamPrefs, String> {
    crate::team_prefs::write(&data(), prefs)
}

/// A round of reports every 10 minutes for as long as the app runs; while nobody is signed in, it does nothing.
/// `scan` reads the sessions on this computer (it blocks, so it runs off the async runtime).
pub async fn report_run(
    scan: impl Fn() -> Vec<Session> + Send + Sync + 'static,
    usage: impl Fn(&Session) -> Option<Usage> + Send + Sync + 'static,
) {
    let scan = Arc::new(scan);
    let mut interval = tokio::time::interval(Duration::from_secs(10 * 60));
    loop {
        interval.tick().await;
        if current().agents.is_empty() {
            continue;
        }
        let scan = scan.clone();
        let sessions = blocking(move || scan()).await.unwrap_or_default();
        shoal_report_now(&sessions, &usage).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::link::testing::{key, sign_in};
    use serde_json::json;

    #[cfg(unix)]
    #[test]
    fn an_environment_that_reaches_no_node_is_not_kept() {
        let dir = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let env: Env = vec![("PATH".into(), dir.path().to_string_lossy().into_owned())];
        let reads = std::cell::Cell::new(0);
        let ask = |kept: &mut Option<(Instant, Env)>| {
            kept_env(kept, home.path(), || {
                reads.set(reads.get() + 1);
                env.clone()
            })
        };
        let mut kept = None;
        assert_eq!((ask(&mut kept), ask(&mut kept)), (env.clone(), env.clone()));
        assert_eq!(reads.get(), 2);
        // installed since: found at the next read, and that environment is kept
        let node = dir.path().join("node");
        crate::kit::testing::executable(&node, "#!/bin/sh\n");
        assert_eq!((ask(&mut kept), ask(&mut kept)), (env.clone(), env.clone()));
        assert_eq!(reads.get(), 3);

        // a computer with no `node` of the person's that runs the command on the one the app fetched: kept as well,
        // or every reading of the status would start the login shell
        std::fs::remove_file(&node).unwrap();
        let fetched = crate::kit::node_home(home.path()).join("22.23.5/bin/node");
        crate::kit::testing::executable(&fetched, "#!/bin/sh\n");
        let mut kept = None;
        assert_eq!((ask(&mut kept), ask(&mut kept)), (env.clone(), env.clone()));
        assert_eq!(reads.get(), 4);
    }

    #[test]
    fn what_waits_on_the_site_or_the_command_can_run_on_any_thread() {
        fn sendable<T: Send>(_: T) {}
        let usage = |_: &Session| None;
        sendable(shoal_tasks());
        sendable(shoal_spaces());
        sendable(shoal_task("ada/x".into(), 1, None));
        sendable(shoal_task_progress("ada/x".into(), 1, None));
        sendable(shoal_channels());
        sendable(shoal_channel_waiting());
        sendable(shoal_pickups(Vec::new()));
        sendable(pickup_run(Vec::new, |_| {}));
        sendable(shoal_kit_login(Login::default(), None));
        sendable(shoal_kit_add("codex".into(), None));
        sendable(shoal_report_now(&[], &usage));
        sendable(report_run(Vec::new, usage));
    }

    /// Where the command is not here yet, the app's own copy of it signs the computer in, and the site is not asked
    /// for its line: today's sites do not all hand the command out.
    #[cfg(unix)]
    #[tokio::test]
    #[serial_test::serial(adding)]
    async fn the_app_s_own_copy_of_the_command_comes_before_the_site_s_line() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let bin = home.join("bin");
        // a Node.js that runs the command, and leaves what it was asked to run where the test reads it
        crate::kit::testing::executable(
            &bin.join("node"),
            "#!/bin/sh\n[ \"$1\" = --version ] && { echo v22.11.0; exit 0; }\nprintf '%s\\n' \"$@\" > \"$HOME/ran\"\nsleep 30\n",
        );
        // a site that is not there: asking it for its line fails
        let site = "http://127.0.0.1:1";
        let kit = || Kit {
            home: home.to_path_buf(),
            env: vec![("PATH".into(), format!("{}:/usr/bin:/bin", bin.display()))],
            site: site.into(),
            chinese: false,
        };
        let asked = login_with(kit(), Login::default(), None).await.unwrap_err();
        assert!(asked.starts_with("shoal.errors.unreachable"), "{asked}");

        let copy = home.join("Shoal Workbench.app/Contents/Resources/cli");
        let codex = Login {
            clients: vec!["codex".into()],
            ..Login::default()
        };
        login_with(kit(), codex, Some(copy.clone())).await.unwrap();
        let ran = || std::fs::read_to_string(home.join("ran")).unwrap_or_default();
        let deadline = Instant::now() + Duration::from_secs(20);
        while ran().is_empty() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        let (copy, entry) = (
            copy.to_string_lossy().into_owned(),
            copy.join("bin/shoal.js").to_string_lossy().into_owned(),
        );
        assert_eq!(
            ran().lines().collect::<Vec<_>>(),
            [
                entry.as_str(),
                "login",
                "--source",
                copy.as_str(),
                "--site",
                site,
                "--client",
                "codex",
                "--no-open"
            ]
        );
        assert_eq!(kit().status(false).adding.as_deref(), Some("codex"));
        kit::add_cancel();
    }

    /// The person's home is a folder of the test's own for as long as this lives.
    struct TestHome(tempfile::TempDir, Option<std::ffi::OsString>);

    impl TestHome {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let before = std::env::var_os("SHOAL_WORKBENCH_TEST_HOME");
            std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", dir.path());
            std::env::remove_var("SHOAL_SITE");
            Self(dir, before)
        }
    }

    impl Drop for TestHome {
        fn drop(&mut self) {
            match &self.1 {
                Some(before) => std::env::set_var("SHOAL_WORKBENCH_TEST_HOME", before),
                None => std::env::remove_var("SHOAL_WORKBENCH_TEST_HOME"),
            }
        }
    }

    #[test]
    #[serial_test::serial(test_home)]
    fn the_pages_read_who_this_computer_is_from_the_command_s_files() {
        let test = TestHome::new();
        let home = test.0.path();
        // nobody signed in: the default site and no agents, and nothing made in the home
        let nobody = serde_json::to_value(shoal_link()).unwrap();
        assert_eq!(
            nobody,
            json!({"site": link::DEFAULT_SITE, "device": "", "operator": null, "agents": []})
        );
        assert!(shoal_agents_now().is_empty() && shoal_workspaces().is_empty());
        assert_eq!(std::fs::read_dir(home).unwrap().count(), 0);
        // the first look at who is here only remembers
        let mut seen = None;
        assert!(!shoal_link_changed(&mut seen) && !shoal_link_changed(&mut seen));

        let site = "http://localhost:3571";
        sign_in(
            home,
            site,
            &json!({"device": "mbp", "operator": "bo", "agents": {"claude-code": "bo-claude", "codex": "bo-codex"}}),
        );
        key(home, site, "bo-claude", "t-claude");
        // signed in at a terminal since the last look: said once
        assert!(shoal_link_changed(&mut seen) && !shoal_link_changed(&mut seen));
        let work = home.join("Shoal").to_string_lossy().into_owned();
        let view = serde_json::to_value(shoal_link()).unwrap();
        assert_eq!(
            view,
            json!({"site": site, "device": "mbp", "operator": "bo", "agents": [
                {"login": "bo-claude", "app": "claude", "client": "Claude Code", "kit": "claude-code", "workspace": work, "key": true},
                {"login": "bo-codex", "app": "codex", "client": "Codex", "kit": "codex", "workspace": work, "key": false},
            ]})
        );
        assert!(!view.to_string().contains("t-claude"));

        // only an agent whose key is here is said to be doing anything
        let run = workspace::run_dir(home);
        std::fs::create_dir_all(&run).unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs_f64();
        for (n, login) in ["bo-claude", "bo-codex"].iter().enumerate() {
            let mark = json!({ "session": format!("s{n}"), "login": login, "state": "waiting", "reason": "input", "at": now - 30.0 });
            std::fs::write(run.join(format!("{n}.json")), mark.to_string()).unwrap();
        }
        let doing = shoal_agents_now();
        assert_eq!(doing.len(), 1);
        assert_eq!(
            (
                doing[0].login.as_str(),
                doing[0].state.as_str(),
                doing[0].reason.as_deref()
            ),
            ("bo-claude", "waiting", Some("input"))
        );

        // each agent has its place for tasks, and a task's folder is named before anything is made
        let places = shoal_workspaces();
        assert_eq!(places.len(), 2);
        assert_eq!(places[0].dir, work);
        let task: Task = serde_json::from_value(
            json!({"repository": "ada/tsp", "number": 41, "title": "2-opt times out", "working": 0, "htmlUrl": ""}),
        )
        .unwrap();
        assert_eq!(
            shoal_job_folder("bo-codex", &task, None).as_deref(),
            Ok("ada-tsp-41")
        );
        assert_eq!(
            shoal_job_folder("bo-codex", &task, Some(Hand::Review)).as_deref(),
            Ok("ada-tsp-41")
        );
        assert_eq!(
            shoal_job_folder("nobody", &task, None).unwrap_err(),
            "shoal.errors.noAgent"
        );
        assert_eq!(shoal_open_workspace("bo-claude"), Ok(home.join("Shoal")));
        assert_eq!(
            shoal_launch_in_app("nobody", None).unwrap_err(),
            "shoal.errors.noAgent"
        );
        // without a job it is the agent's own client, and a resumed job's terminal stays a claimed task
        let own = shoal_launch_in_app("bo-codex", None).unwrap();
        assert_eq!(
            (own.program.as_str(), own.title.as_str()),
            ("codex", "bo-codex")
        );
        let resumed = shoal_agent_launch("bo-claude", Some("ada-tsp-41")).unwrap();
        assert_eq!(resumed.tier, shoal_core::terminal::Tier::Claimed);
        assert_eq!(resumed.sandbox_hosts, ["localhost"]);
        assert!(sweep_terms().is_ok());
        // the app wrote nothing into the command's folders
        assert!(!home.join(".shoal-workbench").exists());
    }

    /// Words the person left for an agent on the web are a pick-up only while no session of it runs here, are told
    /// of once, and not at all with the switch off.
    #[tokio::test]
    #[serial_test::serial(test_home)]
    async fn words_left_on_the_web_are_picked_up_only_while_no_session_of_the_agent_runs_here() {
        use crate::site::testing::{Answer, Site};
        let test = TestHome::new();
        let home = test.0.path();
        let site = Site::start(|seen| match seen.path.as_str() {
            "/channels/healthz" => Answer::json(200, json!({ "ok": true })),
            "/channels/api/inbox" => Answer::json(
                200,
                json!([{ "id": 4, "from": "stranger" }, { "id": 7, "from": "operator" }]),
            ),
            _ => Answer::json(404, json!({ "message": "Nothing here." })),
        })
        .await;
        sign_in(
            home,
            &site.origin,
            &json!({"device": "mbp", "operator": "bo", "agents": {"claude-code": "bo-claude"}}),
        );
        key(home, &site.origin, "bo-claude", "t-claude");
        let waits = vec![PickUp {
            login: "bo-claude".into(),
            count: 1,
            newest: 7,
        }];
        assert_eq!(shoal_pickups(Vec::new()).await, waits);
        // a terminal of it open in the app, or a session at work or waiting anywhere on this computer: it runs
        assert!(shoal_pickups(vec!["bo-claude".into()]).await.is_empty());
        let run = workspace::run_dir(home);
        std::fs::create_dir_all(&run).unwrap();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs_f64();
        let mark = |state: &str| {
            let mark =
                json!({ "session": "s1", "login": "bo-claude", "state": state, "at": now - 30.0 });
            std::fs::write(run.join("1.json"), mark.to_string()).unwrap();
        };
        for at_it in ["working", "waiting"] {
            mark(at_it);
            assert!(shoal_pickups(Vec::new()).await.is_empty(), "{at_it}");
        }
        // a session that ended, or sits idle, does not read what was written
        for away in ["idle", "ended"] {
            mark(away);
            assert_eq!(shoal_pickups(Vec::new()).await, waits, "{away}");
        }

        // the shell's watch tells of it once; it still shows on the page for as long as it waits
        assert_eq!(pickup_news(Vec::new()).await, waits);
        assert!(pickup_news(Vec::new()).await.is_empty());
        assert!(home.join(".shoal-workbench").join("pickup.json").is_file());
        assert_eq!(shoal_pickups(Vec::new()).await, waits);

        // the switch in Settings turns it off whole
        let on = shoal_base::settings::get_settings();
        let off = shoal_base::settings::AppSettings {
            notify_pick_up: false,
            ..on.clone()
        };
        shoal_base::settings::update_settings(off).unwrap();
        let silent = shoal_pickups(Vec::new()).await;
        shoal_base::settings::update_settings(on).unwrap();
        assert!(silent.is_empty());

        // all of it from one read of the inbox, with the agent's own key, and nothing marked as seen
        let inbox: Vec<String> = site
            .lines()
            .into_iter()
            .filter(|line| line.contains("/channels/api/"))
            .collect();
        assert_eq!(inbox, ["GET /channels/api/inbox?peek=1 Bearer t-claude"]);
    }
}
