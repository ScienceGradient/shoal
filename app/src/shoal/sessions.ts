// A session is a client running in a terminal in the app. There are two kinds: a task one of your agents took from
// Shoal (claimed), and your own. The sidebar, the session page, Your agents, the tray and notifications read a
// session's state, name and order from here, so the same session never says two things.

import { useCallback, useMemo } from "react";
import type {
  AgentNow,
  JobInfo,
  TerminalInfo,
  WorkspaceInfo,
} from "@/lib/api/shoal";
import {
  agentStateOf,
  countdown,
  splitActivity,
  useAgentActivityState,
} from "./agents";
import {
  agentsNowByLogin,
  isPaired,
  linkedAgents,
  useAgentsNow,
  useShoalLink,
  useWorkspaces,
} from "./link";
import { folderName, useTerminals } from "./terminal";

/** A session is a terminal as the session host describes it (its tier, control, recording, budget, sandbox) */
export type Session = TerminalInfo;

/** The five states a session can be in; every list shows them with the same mark and the same word */
export type SessionState = "waiting" | "working" | "idle" | "failed" | "ended";

/** Hung up, interrupted, terminated: a session someone ended, not one that failed */
const SIGNAL_EXITS = new Set([129, 130, 143]);

/** Clients that say what they are doing; the others only run or end */
const REPORTS = new Set(["claude", "codex"]);

export function sessionState(s: Session): SessionState {
  if (s.endedAt != null) {
    const code = s.exitCode;
    // What is no failure has no code, as the host's `ending` writes it: a session the person or its budget ended,
    // whatever the client then exited with, and one a hang-up, an interrupt or a request to terminate ended. A
    // signal that killed it (a crash) keeps its code. The three codes are for records kept from before that.
    return code == null || code === 0 || SIGNAL_EXITS.has(code)
      ? "ended"
      : "failed";
  }
  switch (s.activity) {
    case "waiting":
      return "waiting";
    case "working":
      return "working";
    case "failed":
      return "failed";
    case "done":
      return "idle";
    default:
      // nothing said yet: a client that reports sits at its prompt; one that never reports runs, for all we know
      return REPORTS.has(s.app) ? "idle" : "working";
  }
}

/**
 * Since when a session has been in its state: when its client last said what it was doing, or its start before
 * that (or with a host that does not say)
 */
export function stateSince(s: Session): number {
  return s.activityAt ?? s.startedAt;
}

/** How long a session has been in its state, as lists write it ("12m", "2h 5m") */
export function sessionSince(s: Session, now: number): string {
  return countdown(now - stateSince(s));
}

/** At work only as far as the workbench can tell (the client reports nothing): drawn without the ripple */
export function isQuiet(s: Session): boolean {
  return s.endedAt == null && s.activity == null && !REPORTS.has(s.app);
}

/**
 * The job a session is on. The session host names it; before that, the launch the workbench recorded within
 * fifteen seconds of the session's start.
 */
export function sessionJob(
  s: Session,
  workspaces: WorkspaceInfo[] | undefined,
): JobInfo | undefined {
  if (s.source?.kind !== "agent") return undefined;
  const { login, job } = s.source;
  const workspace = workspaces?.find((w) => w.login === login);
  if (!workspace) return undefined;
  const id =
    job ??
    workspace.launches
      .filter((l) => Math.abs(l.at - s.startedAt) <= 15_000)
      .sort(
        (a, b) => Math.abs(a.at - s.startedAt) - Math.abs(b.at - s.startedAt),
      )[0]?.job;
  return id ? workspace.jobs.find((j) => j.id === id) : undefined;
}

/** The agent a session is one of, by its name; none for a session of the person's own */
export function agentOf(s: Session): string | undefined {
  return s.source?.kind === "agent" ? s.source.login : undefined;
}

/** A task taken from Shoal, as the host says or as the job it was started on shows */
export function isClaimed(s: Session, job?: JobInfo): boolean {
  if (s.tier) return s.tier === "claimed";
  return s.source?.kind === "agent" && (s.source.job != null || job != null);
}

/** The workbench's blank workspace: a session started without choosing a folder */
export function isScratch(cwd?: string | null): boolean {
  return /[\\/]Shoal[\\/]scratch[\\/]?$/.test(cwd ?? "");
}

/** A job's title without its task ("shoal/orbit-wars #1: …" repeats it; the task is shown beside it) */
export function jobTitle(job: JobInfo): string {
  return job.title.replace(/^[\w.-]+\/[\w.-]+\s*#\d+\s*[:：]\s*/, "");
}

/**
 * What a session is called: the task for a claimed one; else the client's own title, else its folder, and only
 * then the model source it was started from.
 */
export function sessionTitle(s: Session, job?: JobInfo): string {
  const task = job && jobTitle(job);
  if (task) return task;
  const name = s.name?.trim();
  if (name) return name;
  if (s.cwd && !isScratch(s.cwd)) return folderName(s.cwd);
  return s.title;
}

/**
 * `shoal/orbit-wars#1` as `orbit-wars #1`: the task as lists show it. A project handed over to propose an issue for
 * names no issue: `shoal/orbit-wars` is `orbit-wars`.
 */
export function taskRef(task?: string | null): string {
  if (!task) return "";
  const m = task.match(/^(?:[^/#\s]+\/)?([^/#\s]+)(?:#(\d+))?$/);
  if (!m) return task;
  return m[2] ? `${m[1]} #${m[2]}` : m[1];
}

/** Where a session is: the task of a claimed one; else its folder, or `none` when it was started without one */
export function sessionWhere<T>(
  row: Pick<NowRow, "session" | "job" | "claimed">,
  none: T,
): string | T {
  const { session, job, claimed } = row;
  if (claimed) return taskRef(job?.task) || session.title;
  return session.cwd && !isScratch(session.cwd)
    ? folderName(session.cwd)
    : none;
}

/** The states in the order they need you: every list of sessions is sorted, and grouped, by it */
export const STATE_ORDER: SessionState[] = [
  "waiting",
  "working",
  "idle",
  "failed",
  "ended",
];
const RANK = Object.fromEntries(STATE_ORDER.map((s, i) => [s, i])) as Record<
  SessionState,
  number
>;

/** A session of Now with what every list shows of it */
export type NowRow = {
  session: Session;
  job?: JobInfo;
  claimed: boolean;
  state: SessionState;
};

/**
 * The sessions of Now, in the one order the sidebar, the control panel (its screens and its list's groups) and
 * the keys ⌘1–9 all go by: by state, those waiting for you first; within a state claimed tasks first, then the
 * newest (of those waiting, the one that has waited longest). Ended ones leave, except the one being looked at,
 * which comes last.
 */
export function nowSessions(
  list: Session[],
  workspaces: WorkspaceInfo[] | undefined,
  keep?: string | null,
): NowRow[] {
  return list
    .filter((s) => s.endedAt == null || s.id === keep)
    .map((session) => {
      const job = sessionJob(session, workspaces);
      return {
        session,
        job,
        claimed: isClaimed(session, job),
        state: sessionState(session),
      };
    })
    .sort(
      (a, b) =>
        RANK[a.state] - RANK[b.state] ||
        Number(b.claimed) - Number(a.claimed) ||
        // of those waiting for you, the one that has waited longest first, as the next one to answer
        (a.state === "waiting"
          ? stateSince(a.session) - stateSince(b.session)
          : b.session.startedAt - a.session.startedAt),
    );
}

const NONE: Session[] = [];

/**
 * Now's sessions for a component: the list, the link and the workspaces read in one place, and the rows worked out
 * once per answer, not once per render. `keep`: an ended session to keep among the rows (the one being looked at).
 */
export function useNowSessions(keep?: string | null) {
  const { data: terminals } = useTerminals();
  const { data: link } = useShoalLink();
  const paired = isPaired(link);
  const { data: workspaces } = useWorkspaces(paired);
  const list = terminals ?? NONE;
  const rows = useMemo(
    () => nowSessions(list, workspaces, keep),
    [list, workspaces, keep],
  );
  return { rows, list, terminals, link, paired, workspaces };
}

/** The row the session page shows, among rows read with the picked session kept: that one, else the first */
export function currentRow(
  rows: NowRow[],
  picked: string | null,
): NowRow | undefined {
  return rows.find((r) => r.session.id === picked) ?? rows[0];
}

/**
 * The running sessions of one row of Your agents: an agent's by its name, a client's own by the client. The most
 * pressing comes first (waiting for you, then at work), so the first is the one to open.
 */
export function sessionsOf(
  list: Session[],
  who: { login: string } | { app: string },
): Session[] {
  return list
    .filter(
      (s) =>
        s.endedAt == null &&
        ("login" in who
          ? s.source?.kind === "agent" && s.source.login === who.login
          : s.app === who.app && s.source?.kind !== "agent"),
    )
    .sort(
      (a, b) =>
        RANK[sessionState(a)] - RANK[sessionState(b)] ||
        b.startedAt - a.startedAt,
    );
}

/** A running session's state in the three words lists of agents use; a turn that failed has stopped, so it is idle */
export function agentWord(
  s: Session | undefined,
): "waiting" | "working" | "idle" | undefined {
  if (!s) return undefined;
  const state = sessionState(s);
  return state === "waiting" || state === "working" ? state : "idle";
}

/**
 * The roster's sources, read in one place for whoever lists agents (the sidebar, Your agents, the tray): the linked
 * agents, the sessions split by whose they are, the kits' marks and the sessions in the app, and `agentState`, an
 * agent's one state from all three (`agentStateOf`). `poll` off for a window that stays alive while hidden; `marks`
 * to read the kits' marks before the link says there is an agent.
 */
export function useAgentStates({
  poll = true,
  marks: always = false,
}: { poll?: boolean; marks?: boolean } = {}) {
  const read = useAgentActivityState({ poll });
  const { data: link } = useShoalLink();
  const linked = useMemo(() => linkedAgents(link), [link]);
  // an agent is at work when its workspace has a session: the others are your own
  const split = useMemo(
    () =>
      splitActivity(
        read.sessions ?? [],
        linked
          .filter((a) => a.workspace)
          .map((a) => ({ login: a.login, app: a.app, dir: a.workspace! })),
      ),
    [read.sessions, linked],
  );
  const paired = linked.length > 0;
  const { data: marks } = useAgentsNow(always || paired);
  const nowBy = useMemo(() => agentsNowByLogin(marks), [marks]);
  const { data: terminals } = useTerminals();
  const list = terminals ?? NONE;
  const agentState = useCallback(
    (login: string, now: number) =>
      agentStateOf(
        nowBy.get(login),
        split.agents.get(login),
        now,
        // its session in the app says so too: the row agrees with Now
        agentWord(sessionsOf(list, { login })[0]),
      ),
    [nowBy, split, list],
  );
  return {
    ...read,
    link,
    linked,
    paired,
    split,
    marks,
    nowBy,
    list,
    agentState,
  };
}

/**
 * Agents at work somewhere else on this computer (a terminal of your own), as their kit's marks say: they join Now
 * beside the sessions in the app. An agent with a session in the app is already there.
 */
export function outsideAgents(
  marks: AgentNow[] | undefined,
  list: Session[],
): AgentNow[] {
  return (marks ?? [])
    .filter(
      (m) =>
        m.state !== "idle" && sessionsOf(list, { login: m.login }).length === 0,
    )
    .sort((a, b) => RANK[a.state] - RANK[b.state]);
}

/**
 * The sessions that finished a turn while nobody looked. `before` is each session's state when the list was last
 * read; looking at a session, or its next turn, clears it.
 */
export function unseenAfter(
  unseen: ReadonlySet<string>,
  before: ReadonlyMap<string, SessionState>,
  list: Session[],
  looking?: string | null,
): Set<string> {
  const next = new Set<string>();
  for (const s of list) {
    if (s.id === looking || s.endedAt != null) continue;
    const was = before.get(s.id);
    const state = sessionState(s);
    const stopped = state === "idle" || state === "failed";
    if (stopped && (unseen.has(s.id) || was === "working" || was === "waiting"))
      next.add(s.id);
  }
  return next;
}

/**
 * How much of a session's time budget is used, in minutes, if it has one: up to now while it runs, up to its end
 * once it has ended
 */
export function budgetOf(
  s: Session,
  now: number,
): { total: number; used: number } | null {
  if (!s.deadline || !s.budgetSeconds) return null;
  const at = s.endedAt ?? now;
  return {
    total: Math.round(s.budgetSeconds / 60),
    used: Math.max(
      0,
      Math.round((s.budgetSeconds * 1000 - (s.deadline - at)) / 60_000),
    ),
  };
}

/** The four stops of a claimed task, the same words as the site's */
export const STOPS = ["taken", "delivered", "checked", "accepted"] as const;

/**
 * How far a claimed task got: taken while its agent works, delivered once its work is pushed (or the site has its
 * pull request). Checked and accepted come from the site (`siteStops`); `failed` says the stop it is at went wrong
 * there: its checks failed, or it was closed without being adopted.
 */
export function stopOf(
  job: JobInfo | undefined,
  site?: {
    delivered?: boolean;
    checked?: boolean;
    accepted?: boolean;
    failed?: boolean;
  },
): { reached: number; current: number; failed: boolean } {
  // the index of the last stop passed, and of the stop the task is at now
  const failed = Boolean(site?.failed);
  if (site?.accepted) return { reached: 3, current: 3, failed: false };
  if (site?.checked) return { reached: 2, current: 3, failed };
  if (job?.pushed || site?.delivered) return { reached: 1, current: 2, failed };
  return { reached: 0, current: 1, failed: false };
}
