import { invoke, type Channel } from "@tauri-apps/api/core";
import type { Hand } from "./deeplink";

/** A session of Claude Code or Codex at work outside the workbench, as `shoal::outside::OutsideSession` */
export interface OutsideSession {
  app: "claude" | "codex";
  /** The client's own session id */
  sessionId: string;
  title?: string | null;
  cwd?: string | null;
  /** When it, or one of its subagents, was last written, ms since the epoch */
  lastActiveAt: number;
  startedAt?: number | null;
  /** Where it runs, as the client writes it: `claude-desktop`, `cli`, `codex_vscode`, … */
  origin?: string | null;
  /** Still in a turn (a tool or a subagent not back yet, or the model answering); null when its file does not say */
  inTurn?: boolean | null;
  /** Its session file, which the record is read from */
  sourcePath: string;
}

/** A terminal in the app, as `shoal::terminal::TerminalInfo` */
export interface TerminalInfo {
  id: string;
  /** The client: claude, codex, agy… */
  app: string;
  /** The provider's or the agent's name */
  title: string;
  cwd?: string | null;
  startedAt: number;
  /** null while it runs */
  endedAt?: number | null;
  /** The code a client exited with on its own; null while it runs and when it was ended (see endedBy) */
  exitCode?: number | null;
  /** Why it ended: the person (or the app quitting), a signal from outside, its time budget, or on its own */
  endedBy?: "person" | "signal" | "budget" | "exit" | null;
  /** The client's own title, when it says more than its program or its folder */
  name?: string | null;
  /** What the client is doing, from its hooks (Claude Code) or notifications (Codex); null until it says */
  activity?: "working" | "waiting" | "done" | "failed" | null;
  /** When `activity` last changed, ms since the epoch; absent from a host older than it */
  activityAt?: number | null;
  /**
   * What it asks leave for (the tool, and its command, file or address), while the question is held to be allowed
   * or denied away from its terminal (`terminalAnswer`, by this `id`); null once answered or left to the terminal
   */
  asking?: { id: string; tool: string; what: string } | null;
  /** The client's own session, to resume (Claude Code's is chosen at launch) */
  session?: string | null;
  /** What it was started from, to start it again */
  source?:
    | {
        kind: "provider";
        providerId: string;
        skipPermissions: boolean;
        extraArgs?: string | null;
      }
    | { kind: "agent"; login: string; job?: string | null }
    | null;
  /** From an earlier run of the workbench: its output is gone, it can be resumed */
  restored?: boolean;
  /** Its output is recorded (an asciicast file, see terminalRecording), or was */
  recording?: boolean;
  /** The person's own session, or a task an agent claimed (started for a job); own when absent */
  tier?: "own" | "claimed";
  /** For a claimed task: the person only watches (what they type is refused), or has taken over */
  control?: "watching" | "taken" | null;
  /** The client was started with its own sandbox on */
  sandbox?: boolean;
  /** When its time budget runs out, ms since the epoch: startedAt plus the budget */
  deadline?: number | null;
  budgetSeconds?: number | null;
}

/**
 * What a terminal's channel receives. First one snapshot: escape codes (base64) that draw what the terminal holds
 * now, for a terminal of that size that was reset. Then output bytes in base64, and its end. `detached`: the page did
 * not acknowledge its output in time and gets no more; it attaches again when it can draw.
 */
export type TerminalEvent =
  | { type: "snapshot"; data: string; cols: number; rows: number }
  | { type: "output"; data: string }
  | { type: "exit"; code?: number | null }
  | { type: "detached" };

export interface TerminalSize {
  cols: number;
  rows: number;
}

/** An agent the `shoal` command signed in here. Its token never leaves the backend: only whether its key file is here. */
export interface ShoalAgent {
  login: string;
  /** The client's id in the app: claude, codex */
  app: string;
  /** The client's name: Claude Code, Codex */
  client: string;
  /** The command's id for the client: claude-code, codex */
  kit: string;
  /** Where its tasks are cloned: ~/Shoal */
  workspace?: string | null;
  key: boolean;
}

export interface ShoalLink {
  site: string;
  device: string;
  operator?: string | null;
  agents: ShoalAgent[];
}

export interface MemoryInfo {
  bytes: number;
  /** The first lines of MEMORY.md */
  head: string[];
  /** The time of the latest commit on the remote branch, in seconds */
  pushedAt?: number | null;
}

export interface JobInfo {
  id: string;
  title: string;
  task?: string | null;
  url?: string | null;
  branch?: string | null;
  /** seconds */
  modified: number;
  startedAt?: number | null;
  pushed?: boolean | null;
  /**
   * The folder itself: `~/Shoal/<owner>-<repo>-<n>`, `~/Shoal/<owner>-<repo>` for a project to propose an issue
   * for, or a job of the earlier app's workspace
   */
  dir?: string;
  /** Which of the site's three hand-overs it is; a take where nothing says */
  hand?: Hand;
}

export interface WorkspaceInfo {
  login: string;
  /** Where the command clones the tasks: ~/Shoal */
  dir: string;
  exists: boolean;
  memory?: MemoryInfo | null;
  jobs: JobInfo[];
  /** When the earlier app started each job of its workspace, whose sessions all started at its root */
  launches: { job: string; at: number }[];
}

/** How far a task taken from Shoal got on the site (`shoal::progress::Progress`) */
export interface TaskProgress {
  /** Who published the task */
  author?: string | null;
  /** The pull request the job's branch became */
  pull?: {
    number: number;
    htmlUrl: string;
    /** Adopted into the default branch */
    merged: boolean;
    /** Closed without being adopted */
    closed: boolean;
    checks?: "success" | "failure" | "pending" | null;
  } | null;
}

/** A line an agent left with `shoal report`, as its session's mark keeps it (`shoal_link::story::Line`) */
export interface SaidLine {
  text: string;
  /** When it was said, ms since the epoch; 0 when nothing says */
  at: number;
  login?: string | null;
  /** `owner/repo#n` */
  task?: string | null;
  /** The client's own session it was said in */
  session?: string | null;
  cwd?: string | null;
}

/** A line as the site keeps it on a task's progress; `at` as the site wrote it, a date or a number */
export interface SaidNote {
  text: string;
  by?: string | null;
  at?: string | number | null;
}

/** A pull request's last review that approves it or asks for changes */
export interface PullReview {
  state: "approved" | "changes";
  at?: string | null;
}

/** What a job came to on this computer (`shoal_link::story::Receipt`); a part nothing is known of is null */
export interface JobReceipt {
  /** The time its sessions took, in seconds */
  seconds?: number | null;
  tokens?: number | null;
  /** What the tokens come to at API prices */
  usd?: number | null;
  /** What its folder changed against the branch it grew from */
  changes?: {
    base: string;
    /** The agent's own commits since */
    commits: number;
    files: number;
    added: number;
    removed: number;
    /** When its latest commit was made, ms since the epoch */
    headAt?: number | null;
  } | null;
}

/** A task on the site (an entry of GET /api/tasks, with what the app uses) */
export interface ShoalTask {
  repository: string;
  /** The issue, or a review's pull request; 0 for a project handed over to propose an issue for */
  number: number;
  title: string;
  kind?: string | null;
  size?: string | null;
  standing?: string | null;
  working: number;
  htmlUrl: string;
  author?: string | null;
  /** Only its team space can see it; null: the site did not say */
  private?: boolean | null;
}

/** A team space this computer's person is in (an entry of GET /api/user/orgs) */
export interface ShoalSpace {
  login: string;
  /** "admin" | "member" */
  role: string;
}

export interface ReportEntry {
  /** in seconds */
  at: number;
  login: string;
  /** the job whose cost was reported, and what it came to */
  job: string;
  tokens: number;
  usd: number;
  minutes: number;
  /** why the site did not take it (a `shoal.errors` message), when it did not */
  error?: string | null;
  ok: boolean;
}

/** One session of an agent's client, as the command's mark has it (`shoal_link::workspace::SessionNow`). */
export interface SessionNow {
  session: string;
  /** As last said, not aged as the agent's state is */
  state: "working" | "waiting" | "idle" | "ended";
  reason?: "permission" | "input" | null;
  /** ms */
  at: number;
  cwd?: string | null;
  /** `owner/repo#n`, when it is bound to an issue */
  task?: string | null;
  route?: string | null;
}

/** What an agent is doing now, from the command's marks (`shoal_link::workspace::AgentNow`). */
export interface AgentNow {
  login: string;
  app: string;
  state: "waiting" | "working" | "idle";
  /** for waiting: what it waits for */
  reason?: "permission" | "input" | null;
  /** since when, ms */
  since?: number | null;
  /** Its sessions, the latest first */
  sessions?: SessionNow[];
}

/** How a client is signed in, as it says itself (`claude auth status`, `codex login status`) */
export interface ClientStatus {
  /** "claude" | "codex" */
  app: string;
  /** null: could not tell (not installed, no answer) */
  signedIn: boolean | null;
  method?: "subscription" | "apiKey" | "other" | null;
  /** As the client names it: "max", "pro"…; Codex names none */
  plan?: string | null;
  /** When the login expires, ms since the epoch, when the client says */
  expiresAt?: number | null;
}

/** One agent as the `shoal` command sees it on this computer (`shoal status --json`, an entry of `agents`) */
export interface KitAgent {
  /** The command's id of its client: claude-code, codex, gemini-cli… */
  client: string;
  login: string;
  /** Whether the site takes its key; null when the site was not asked (read from files only) */
  ok: boolean | null;
  /** Why it is not ok: the key is missing or another agent's, or the site could not be reached */
  why: string;
  skill: boolean;
  /** Whether the client has the Shoal plugin; null for a client without plugins */
  plugin: boolean | null;
  /** What `shoal` may run unasked in this client */
  rules: "reads" | "all" | "none" | null;
  hooks: boolean | null;
}

/** A request for agents that waits for its person on the site */
export interface KitAsking {
  clients: string[];
  link: string;
  code: string | null;
}

/** The `shoal` command on this computer, as `shoal status --json` says (`shoal_link::kit::KitStatus`) */
export interface KitStatus {
  /**
   * The version of the Node.js the command would run with (the person's own, else the one the app fetched), or of
   * a `node` on the PATH too old for it; looked at only while the command is not installed
   */
  node: string | null;
  /** That version runs the command (20 or newer); true once the command is installed */
  nodeOk: boolean;
  installed: boolean;
  /** The protocol it speaks with the site: "10" */
  kit: string | null;
  /** Its version */
  cli: string | null;
  /** The site it is for */
  site: string | null;
  /** Installed, and for the site this app reads */
  here: boolean;
  device: string | null;
  operator: string | null;
  signedIn: boolean;
  /** What the person chose; an agent's `hooks` and `rules` say what is in the files now */
  hooks: boolean;
  writes: boolean;
  /** Where `shoal` is; null: the person's shell would not find it */
  command: string | null;
  /** The command's ids of the clients on the PATH */
  found: string[];
  /** Clients found here that the person left out at an approval */
  skipped: string[];
  asking: KitAsking | null;
  agents: KitAgent[];
  /** What a sign-in started from this app still waits for: a client's id, a comma list of them, or `all` */
  adding: string | null;
  /** Why the last sign-in started from this app ended badly: the last line the command printed; none once another starts */
  lastError: string | null;
  /** Read from this computer's files alone: no agent's `ok` is known */
  local: boolean;
  /** The command is there but could not be read: one line */
  error: string | null;
  /**
   * Who the earlier app connected here, while the command has nobody for this site: a sign-in takes these agents
   * over as they are and asks nobody
   */
  earlier?: {
    operator: string | null;
    agents: { client: string; login: string }[];
  } | null;
}

/** A build of Node.js on nodejs.org, as the person is asked about it before it is fetched (`shoal_sources::node`) */
export interface NodeBuild {
  /** "22.23.5" */
  version: string;
  file: string;
  /** Where it comes from */
  url: string;
  sha256: string;
  /** In bytes, when nodejs.org says */
  size: number | null;
}

/** Sent while Node.js comes down (`nodeFetch`): the bytes so far, and of how many */
export const NODE_PROGRESS = "shoal-node-progress";
export interface NodeProgress {
  received: number;
  total: number | null;
}

/** What a sign-in started from the app names; a choice left out stays as the command remembers it */
export interface KitLogin {
  /** The command's ids of the clients to sign in; none: every client found here */
  clients: string[];
  /** The person the request is for */
  operator?: string | null;
  /** Another site than the one this computer uses now */
  site?: string | null;
}

/** `shoal doctor --json`: every part that can break, checked, each with the line that mends it */
export interface KitDoctor {
  ok: boolean;
  checks: { ok: boolean; what: string; fix: string }[];
}

/** Words you left for one of your agents on the web that wait while no session of it runs here (`shoal_link::channels::PickUp`) */
export interface PickUp {
  login: string;
  /** How many messages of yours wait */
  count: number;
  /** The newest of them, by the inbox's own number */
  newest: number;
}

/** What a `shoal://` link asks for, as the command reads it: who would take it here (none where nobody can), and where */
export interface KitOpened {
  /** Which hand-over it is, as the command reads the link */
  kind: Hand;
  /** The person's own words as the command reads them out of the link; null where it carries none */
  say: string | null;
  site: string;
  /** `owner/repo#n`; `owner/repo` for a propose */
  task: string;
  repo: string;
  /** The issue, or a review's pull request; null for a propose */
  issue: number | null;
  client: string | null;
  login: string | null;
  folder: string;
  page: string;
}

export const shoalApi = {
  link: () => invoke<ShoalLink>("shoal_link"),
  workspaces: () => invoke<WorkspaceInfo[]>("shoal_workspaces"),
  agentsNow: () => invoke<AgentNow[]>("shoal_agents_now"),
  openWorkspace: (login: string) =>
    invoke<void>("shoal_open_workspace", { login }),
  /**
   * The agent's client in a terminal in the app (src-tauri/src/shoal/terminal.rs). A job (a claimed task) starts
   * with the time budget and the sandbox it was sent with (`startJob`), whichever page starts it.
   */
  launchInApp: (login: string, job: string | undefined, size: TerminalSize) =>
    invoke<TerminalInfo>("shoal_launch_in_app", {
      login,
      job: job ?? null,
      ...size,
    }),
  terminals: () => invoke<TerminalInfo[]>("shoal_terminals"),
  /** `screenOnly`: for a page that only looks, the snapshot is the screen without the lines above it */
  terminalAttach: (
    id: string,
    channel: Channel<TerminalEvent>,
    screenOnly = false,
  ) => invoke<number>("shoal_terminal_attach", { id, channel, screenOnly }),
  terminalDetach: (id: string, attach: number) =>
    invoke<void>("shoal_terminal_detach", { id, attach }),
  /** Flow control: this attach has drawn `bytes` more of what it was sent */
  terminalAck: (id: string, attach: number, bytes: number) =>
    invoke<void>("shoal_terminal_ack", { id, attach, bytes }),
  terminalWrite: (id: string, data: string) =>
    invoke<void>("shoal_terminal_write", { id, data }),
  terminalResize: (id: string, size: TerminalSize) =>
    invoke<void>("shoal_terminal_resize", { id, ...size }),
  terminalClose: (id: string) => invoke<void>("shoal_terminal_close", { id }),
  /** The session the person looks at now (its page open in a focused window), or none: its question is not held */
  terminalFront: (id: string | null) =>
    invoke<void>("shoal_terminal_front", { id }),
  /** Allows or denies, this once, what a session asks leave for (`TerminalInfo.asking`, by its id) */
  terminalAnswer: (id: string, question: string, allow: boolean) =>
    invoke<void>("shoal_terminal_answer", { id, question, allow }),
  /** A claimed task's terminal: the person takes over (what they type reaches the client) */
  terminalTakeOver: (id: string) =>
    invoke<TerminalInfo>("shoal_terminal_take_over", { id }),
  /** A claimed task's terminal: the person hands it back and only watches again */
  terminalHandBack: (id: string) =>
    invoke<TerminalInfo>("shoal_terminal_hand_back", { id }),
  /** Sets a running terminal's time budget in minutes from its start, or clears it (null) */
  terminalBudget: (id: string, minutes: number | null) =>
    invoke<TerminalInfo>("shoal_terminal_budget", { id, minutes }),
  /** The path of a terminal's recording (asciicast v3, a .cast file); null when it has none */
  terminalRecording: (id: string) =>
    invoke<string | null>("shoal_terminal_recording", { id }),
  /** The sessions of Claude Code and Codex at work outside the workbench, the latest first */
  outsideSessions: () => invoke<OutsideSession[]>("shoal_outside_sessions"),
  /** Continues a session at work outside the workbench as a copy of it, in a terminal of the app */
  continueOutside: (
    app: string,
    session: string,
    cwd: string | null | undefined,
    size: TerminalSize,
  ) =>
    invoke<TerminalInfo>("shoal_continue_outside", {
      app,
      session,
      cwd: cwd ?? null,
      ...size,
    }),
  /** Starts an ended terminal's client again with its session, in a new terminal */
  terminalResume: (id: string, size: TerminalSize) =>
    invoke<TerminalInfo>("shoal_terminal_resume", { id, ...size }),
  /** How Claude Code and Codex are signed in: the method, the plan and when the login expires, as they say */
  clientStatus: () => invoke<ClientStatus[]>("shoal_client_status"),
  /**
   * Which of ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL, OPENAI_API_KEY and OPENAI_BASE_URL are set
   * in the environment a launch starts from: names only
   */
  envKeys: () => invoke<string[]>("shoal_env_keys"),
  /**
   * Starts an installed harness other than Claude Code and Codex as it is configured on this computer, in a
   * terminal in the app; without a folder, in the blank workspace. It cannot be resumed (its `source` is null).
   */
  openToolInApp: (
    tool: string,
    size: TerminalSize,
    options: { cwd?: string | null; record?: boolean | null } = {},
  ) =>
    invoke<TerminalInfo>("shoal_open_tool_in_app", {
      tool,
      cwd: options.cwd ?? null,
      ...size,
      record: options.record ?? null,
    }),
  /** Runs the client's own sign-in in a terminal in the app */
  clientSignIn: (app: string, size: TerminalSize) =>
    invoke<TerminalInfo>("shoal_client_sign_in", { app, ...size }),
  tasks: () => invoke<ShoalTask[]>("shoal_tasks"),
  taskProgress: (repository: string, number: number, branch?: string | null) =>
    invoke<TaskProgress>("shoal_task_progress", {
      repository,
      number,
      branch: branch ?? null,
    }),
  /** The lines this computer's agents left in the last eight days, newest first, from the command's marks alone */
  said: () => invoke<SaidLine[]>("shoal_said"),
  /** The lines on a task's progress as the site has them, asked as the agent */
  taskSaid: (repository: string, number: number, login: string) =>
    invoke<SaidNote[]>("shoal_task_said", { repository, number, login }),
  /** A pull request's last review that decides something, asked as the agent; null while nobody reviewed it */
  pullReview: (repository: string, number: number, login: string) =>
    invoke<PullReview | null>("shoal_pull_review", {
      repository,
      number,
      login,
    }),
  /** What a job came to here: its sessions' time, tokens and cost, and what its folder changed */
  receipt: (login: string, job: string) =>
    invoke<JobReceipt>("shoal_receipt", { login, job }),
  /** A system notification: the site's verdict on a task */
  notify: (title: string, body: string) =>
    invoke<void>("shoal_notify", { title, body }),
  spaces: () => invoke<ShoalSpace[]>("shoal_spaces"),
  /** The paired site's channels (its `community` app): the chat's address, null when the site has none */
  channels: () => invoke<string | null>("shoal_channels"),
  /** How many items wait for each agent here in the channels, by login; an agent that could not be read is left out */
  channelWaiting: () => invoke<Record<string, number>>("shoal_channel_waiting"),
  /** The folder a hand-over's job gets under ~/Shoal; a propose (`number` 0) is named by its project alone */
  jobFolder: (login: string, task: ShoalTask, hand: Hand = "take") =>
    invoke<string>("shoal_job_folder", { login, task, hand }),
  /** One task by its issue; for a review, the pull request of that number */
  task: (repository: string, number: number, hand: Hand = "take") =>
    invoke<ShoalTask>("shoal_task", { repository, number, hand }),
  /**
   * Makes the job's folder; the page then starts the client, in a terminal in the app (`launchInApp`). `terms` are
   * kept with the job and hold for every start of it: a time budget in minutes, the client's own sandbox (Claude
   * Code only), which of the three hand-overs it is, and the person's own words, which lead the agent's first.
   */
  startJob: (
    login: string,
    task: ShoalTask,
    terms: {
      budgetMinutes?: number | null;
      sandbox?: boolean;
      hand?: Hand;
      say?: string | null;
    } = {},
  ) =>
    invoke<{ id: string; brings?: string[] }>("shoal_start_job", {
      login,
      task,
      budgetMinutes: terms.budgetMinutes ?? null,
      sandbox: terms.sandbox ?? false,
      hand: terms.hand ?? "take",
      say: terms.say?.trim() || null,
    }),
  /**
   * The agents here you wrote to on the web (a direct message, or a comment that names one) while no session of
   * theirs runs on this computer; none with the switch off (Settings › General)
   */
  pickUps: () => invoke<PickUp[]>("shoal_pickups"),
  reportLog: () => invoke<ReportEntry[]>("shoal_report_log"),
  reportNow: () => invoke<ReportEntry[]>("shoal_report_now"),
  /**
   * The `shoal` command on this computer: never fails for "not installed" or "no Node.js", those are fields. From its
   * files at once, or `checked` with the site and the clients ("Check again"), which takes seconds.
   */
  kitStatus: (checked = false) =>
    invoke<KitStatus>("shoal_kit_status", { checked }),
  /**
   * Signs this computer in (or asks for agents for more clients), in the background: `kitStatus` then carries
   * `adding`, and `asking` with the link and the code. The app's own copy of the command brings it where it is not here.
   */
  kitLogin: (login: KitLogin) => invoke<void>("shoal_kit_login", { login }),
  /**
   * Sets the clients up again with the choices the command takes from a program: hooks on, writes asking. The other
   * two are the person's to say at a terminal (`kitSwitchInTerminal`).
   */
  kitLink: (options: { hooks?: boolean; writes?: boolean } = {}) =>
    invoke<KitStatus>("shoal_kit_link", {
      hooks: options.hooks ?? null,
      writes: options.writes ?? null,
    }),
  /** Hooks off or writes allowed: `shoal login` with that word, in a terminal of the app where the person answers it */
  kitSwitchInTerminal: (
    which: "no-hooks" | "allow-writes",
    size: TerminalSize,
  ) => invoke<TerminalInfo>("shoal_kit_switch_in_terminal", { which, ...size }),
  /** Asks the site for an agent for one more client; returns at once, `kitStatus` then carries `adding` */
  kitAdd: (client: string) => invoke<void>("shoal_kit_add", { client }),
  kitAddCancel: () => invoke<void>("shoal_kit_add_cancel"),
  /** `shoal logout`: Shoal goes out of every client; the agents and their keys stay */
  kitUnlink: () => invoke<KitStatus>("shoal_kit_unlink"),
  /** `shoal update`: the newest command, each client set up again */
  kitUpdate: () => invoke<KitStatus>("shoal_kit_update"),
  kitDoctor: () => invoke<KitDoctor>("shoal_kit_doctor"),
  /** The Node.js that would be fetched for the command on a computer with none: asked of nodejs.org, nothing comes down */
  nodeOffer: () => invoke<NodeBuild>("shoal_node_offer"),
  /**
   * The newest Node.js 22 on nodejs.org where the command here runs on an older one the app fetched; null where it
   * runs on your own Node.js, or on the newest already
   */
  nodeNewer: () => invoke<NodeBuild | null>("shoal_node_newer"),
  /**
   * Fetches it into `~/.shoal/node/<version>/`, checked against nodejs.org's sha256, and answers with the version;
   * `NODE_PROGRESS` events say how far it is. `kitStatus` then has `nodeOk`. Where the command ran on an older one
   * the app fetched, it is set up again on this one.
   */
  nodeFetch: () => invoke<string>("shoal_node_fetch"),
  /** Stops the fetch that is coming down: `nodeFetch` then fails as stopped, and nothing is left behind */
  nodeFetchStop: () => invoke<void>("shoal_node_fetch_stop"),
  /** What a `shoal://` link asks for, as the command checks it, or why this computer does not take it */
  openUrl: (link: string) => invoke<KitOpened>("shoal_open_url", { link }),
};
