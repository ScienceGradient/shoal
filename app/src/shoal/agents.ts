// What the workbench knows about the agents on this computer before it is paired with Shoal: which clients are
// at work (from their sessions) and how much of each subscription is left (what each client reports, or its vendor
// asked with the client's sign-in).

import { useEffect, useMemo, useRef, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import type { AppId } from "@/lib/api";
import type { AgentNow, SessionNow } from "@/lib/api/shoal";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { sessionsApi } from "@/lib/api/sessions";
import { subscriptionApi } from "@/lib/api/subscription";
import { queryClient } from "@/lib/query/queryClient";
import { subscriptionKeys } from "@/lib/query/subscription";
import type { SessionMeta, Settings } from "@/types";
import type { SubscriptionQuota } from "@/types/subscription";
import {
  TIER_I18N_KEYS,
  tierLabel,
  tierLines,
} from "@/components/SubscriptionQuotaFooter";
import { tierLine, type QuotaLine } from "@/components/quota/quotaRules";
import {
  MIN_SPARE,
  forecast,
  intoKeep,
  leftOf,
  lengthOf,
  msUntil,
  spareSoon,
  usableSpare,
  type Forecast,
} from "@/components/quota/rule";
import type { AgentState } from "./StateDot";
import { keepOf } from "./prefs";

export { MIN_SPARE, forecast, msUntil, spareSoon, usableSpare, type Forecast };

/** A session touched this recently means its agent is at work. */
export const WORKING_WINDOW_MS = 15 * 60_000;
/** A wait older than this is more likely a terminal closed on its question (the site has the same rule) */
const WAITING_WINDOW_MS = 4 * 3_600_000;

/** Clients whose subscription quota the workbench can read: what the client reports, or with its sign-in. */
export const QUOTA_APPS: AppId[] = [
  "claude",
  "codex",
  "gemini",
  "grokbuild",
  "agy",
  "copilot",
];

export interface AgentActivity {
  /** When the session began, in milliseconds */
  startedAt: number;
  lastActiveAt: number;
  projectDir: string | null;
  title: string | null;
}

/** Session times may come in seconds or milliseconds. */
export function toMs(value: number | undefined): number {
  if (!value) return 0;
  return value < 1e12 ? value * 1000 : value;
}

/**
 * The latest session of each client. Claude Desktop writes into Claude Code's sessions, so it has none of its own
 * and is not counted as a second agent.
 */
export function activityByApp(
  sessions: SessionMeta[],
): Map<string, AgentActivity> {
  const latest = new Map<string, AgentActivity>();
  for (const session of sessions) {
    const activity = activityOf(session);
    const current = latest.get(session.providerId);
    if (!current || activity.lastActiveAt > current.lastActiveAt) {
      latest.set(session.providerId, activity);
    }
  }
  return latest;
}

function activityOf(session: SessionMeta): AgentActivity {
  return {
    startedAt: toMs(session.createdAt ?? session.lastActiveAt),
    lastActiveAt: toMs(session.lastActiveAt ?? session.createdAt),
    projectDir: session.projectDir ?? null,
    title: session.title ?? session.summary ?? null,
  };
}

/** Where an agent's tasks are cloned on this computer (~/Shoal). */
export interface Workspace {
  login: string;
  /** The client: claude, codex */
  app: string;
  dir: string;
}

/** A Windows path: one on a drive (`C:\…`, `C:/…`) or a share (`\\server\…`). */
const WINDOWS_PATH = /^(?:[A-Za-z]:|\\\\)/;

/**
 * A folder's path as two names of it are compared: `/` between its parts, none at the end, and on Windows without
 * the `\\?\` that a resolved path may carry.
 */
function plainPath(dir: string): string {
  if (!WINDOWS_PATH.test(dir)) return dir.replace(/\/+$/, "");
  return dir
    .replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\\\?\\/, "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
}

/**
 * The parts of `dir` below `base`: `[]` for `base` itself, null for a folder that is not inside it. On Windows
 * `C:\Users\Ada\Shoal` and `c:/users/ada/shoal` are one folder (Windows' names differ in case only by how they are
 * written), and the clients name folders either way.
 */
export function partsBelow(dir: string, base: string): string[] | null {
  const windows = WINDOWS_PATH.test(dir) || WINDOWS_PATH.test(base);
  const [d, b] = [plainPath(dir), plainPath(base)];
  const same = (x: string, y: string) =>
    windows ? x.toLowerCase() === y.toLowerCase() : x === y;
  if (same(d, b)) return [];
  if (d[b.length] !== "/" || !same(d.slice(0, b.length), b)) return null;
  return d
    .slice(b.length + 1)
    .split("/")
    .filter(Boolean);
}

/** A folder is the workspace or inside it (a job's folder, say). */
export function inWorkspace(
  dir: string | null | undefined,
  workspace: string,
): boolean {
  return !!dir && partsBelow(dir, workspace) !== null;
}

/** The agent a session belongs to: its client started it in the agent's workspace. */
export function agentOfSession(
  session: Pick<SessionMeta, "providerId" | "projectDir">,
  workspaces: Workspace[],
): string | null {
  return (
    workspaces.find(
      (w) =>
        w.app === session.providerId && inWorkspace(session.projectDir, w.dir),
    )?.login ?? null
  );
}

/**
 * Sessions split by whose they are: each agent's latest, by login, and the person's own, by client. A session counts
 * for an agent only when its client started it in the agent's workspace; every other session is the person's. Of
 * those, only one that works on the site (it ran `shoal`, or sits in a clone of a site project) is reported, by the
 * command's hooks and, once it is on a task, by the app's cost report.
 */
export function splitActivity(
  sessions: SessionMeta[],
  workspaces: Workspace[],
): {
  agents: Map<string, AgentActivity>;
  personal: Map<string, AgentActivity>;
} {
  const theirs = new Map<string, SessionMeta[]>();
  const mine: SessionMeta[] = [];
  for (const session of sessions) {
    const login = agentOfSession(session, workspaces);
    if (login) theirs.set(login, [...(theirs.get(login) ?? []), session]);
    else mine.push(session);
  }
  const agents = new Map<string, AgentActivity>();
  for (const [login, list] of theirs) {
    const latest = [...activityByApp(list).values()][0];
    if (latest) agents.set(login, latest);
  }
  return { agents, personal: activityByApp(mine) };
}

/** The first words the command gives a client it starts on a task (`shoal run`): `Take ada/tsp#41 on Shoal.` */
export const JOB_PROMPT = /^Take ([\w.-]+)\/([\w.-]+)#(\d+) on Shoal\./;

/** A task's folder, as the command names it: `ada/tsp#41` is `ada-tsp-41`. */
export function taskFolder(task: string): string | null {
  const m = task.match(/^([\w.-]+)\/([\w.-]+)#(\d+)$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/**
 * The job a session is on, for showing it: a session in a task's folder (`~/Shoal/<owner>-<repo>-<n>/`) is that
 * task's; else the task its first words name.
 */
export function jobOf(
  activity: Pick<AgentActivity, "projectDir" | "title"> | undefined,
  workspace: string,
): string | null {
  if (!activity) return null;
  const inside = activity.projectDir
    ? partsBelow(activity.projectDir, workspace)?.[0]
    : null;
  if (inside) return inside;
  const said = activity.title?.match(JOB_PROMPT);
  return said ? `${said[1]}-${said[2]}-${said[3]}` : null;
}

/**
 * The jobs an agent is on now, so that none is started twice: those its sessions work on or wait for you in, as the
 * command's marks say. A mark keeps its session's last state, so it is aged as the agent's is: work for 15 minutes, a
 * wait for four hours.
 */
export function runningJobs(
  sessions: SessionNow[] = [],
  workspace: string,
  now = Date.now(),
): Set<string> {
  const jobs = new Set<string>();
  for (const s of sessions) {
    const on =
      s.state === "working"
        ? now - s.at < WORKING_WINDOW_MS
        : s.state === "waiting" && now - s.at < WAITING_WINDOW_MS;
    const job = on
      ? ((s.task && taskFolder(s.task)) ??
        jobOf({ projectDir: s.cwd ?? null, title: null }, workspace))
      : null;
    if (job) jobs.add(job);
  }
  return jobs;
}

/** Your agents before pairing: the shown clients that have sessions on this computer, in the sidebar's order. */
export function usedApps(
  apps: AppId[],
  activity: Map<string, AgentActivity>,
): AppId[] {
  return apps.filter((app) => activity.has(app));
}

export function isWorking(
  activity: AgentActivity | undefined,
  now = Date.now(),
): boolean {
  return Boolean(activity && now - activity.lastActiveAt < WORKING_WINDOW_MS);
}

/**
 * An agent's one state, the same in the tray, the sidebar and Your agents: waiting for you as its session in the app
 * or its kit's marks say, at work when either says so or a session in its workspace did in the last 15 minutes, else
 * idle. `inApp` is its most pressing session in the app (`agentWord`).
 */
export function agentStateOf(
  mark: Pick<AgentNow, "state"> | undefined,
  activity: AgentActivity | undefined,
  now = Date.now(),
  inApp?: AgentState,
): AgentState {
  if (mark?.state === "waiting" || inApp === "waiting") return "waiting";
  return mark?.state === "working" ||
    inApp === "working" ||
    isWorking(activity, now)
    ? "working"
    : "idle";
}

/** Waiting for you first, then at work, then idle: how every list of agents is ordered. */
export const STATE_RANK: Record<AgentState, number> = {
  waiting: 0,
  working: 1,
  idle: 2,
};

/** Sessions read for status; shared with the sessions page through the query key. */
export const sessionsQuery = {
  queryKey: ["sessions"],
  queryFn: () => sessionsApi.list(),
  staleTime: 60_000,
};

/**
 * Each client's activity, plus whether sessions have been read yet and when, or why they could not be. `poll` off for
 * windows that stay alive while hidden, such as the tray panel.
 */
export function useAgentActivityState({
  poll = true,
}: { poll?: boolean } = {}) {
  const { data, isSuccess, isError, error, dataUpdatedAt, refetch } = useQuery<
    SessionMeta[]
  >({
    ...sessionsQuery,
    refetchInterval: poll ? 2 * 60_000 : false,
  });
  const activity = useMemo(() => activityByApp(data ?? []), [data]);
  return {
    activity,
    sessions: data,
    loaded: isSuccess,
    /** Reading sessions failed and there is nothing earlier to show. */
    failed: isError && !isSuccess ? error : null,
    readAt: dataUpdatedAt,
    retry: () => void refetch(),
  };
}

/**
 * Quota of every listed client that has one, whether or not it has sessions here; shares the cache with the
 * provider cards. The page does not keep time: the shell reads each plan when it is due, window open or not, and
 * each new reading arrives by itself (`usage-cache-updated`). Asking here answers with the last one.
 */
export function useAgentQuotas(apps: AppId[]): Map<AppId, SubscriptionQuota> {
  return useAgentQuotasState(apps).quotas;
}

/**
 * Why a client's plan shows no window, in the terms of what the person can do about it, or null when it does show
 * one, or nothing is known yet.
 * - `noCommand`: its command was not found here (a desktop app's own copy is not looked for)
 * - `readBySignIn`: the client does not report its own usage, and reading it with its sign-in is not chosen (Gemini)
 * - `signIn`: it ran but reported no plan, or with the sign-in chosen there is none to read
 * - `expired`, `refreshing`, `unreadable`: the sign-in it has
 * - `failed`: the reading failed in a way that may pass (it timed out, say); the page tries again
 * - `noWindows`: it was read, and the plan has no window now
 */
export type QuotaGap =
  | "noCommand"
  | "desktopSignIn"
  | "desktopCliMissing"
  | "readBySignIn"
  | "signIn"
  | "expired"
  | "refreshing"
  | "unreadable"
  | "failed"
  | "noWindows";

export function quotaGap(
  app: AppId,
  quota: SubscriptionQuota | undefined,
  failed: boolean,
  way: "client" | "credential" | undefined,
  claudeDesktopManaged = false,
): QuotaGap | null {
  if (quota?.success && quota.tiers.length > 0) return null;
  if (failed) return "failed";
  if (!quota) return null;
  switch (quota.credentialStatus) {
    case "expired":
      return "expired";
    case "refresh_pending":
      return "refreshing";
    case "parse_error":
      return "unreadable";
    case "not_found":
      if (app === "claude" && claudeDesktopManaged) return "desktopSignIn";
      if ((quota.source ?? way) === "credential") return "signIn";
      return app === "gemini" ? "readBySignIn" : "noCommand";
    default:
      return quota.success ? "noWindows" : "signIn";
  }
}

/** A client asked for its plan that shows no window: the last reading (if any), and whether reading it failed. */
export interface QuotaMiss {
  app: AppId;
  quota: SubscriptionQuota | undefined;
  failed: boolean;
}

/** The quotas plus whether some are still being read the first time, and those read that show no window. */
export function useAgentQuotasState(apps: AppId[]): {
  quotas: Map<AppId, SubscriptionQuota>;
  pending: boolean;
  /** The clients read that show no window, so a page can say why rather than leave them out unsaid */
  misses: QuotaMiss[];
} {
  const wanted = apps.filter((app) => QUOTA_APPS.includes(app));
  const results = useQueries({
    queries: wanted.map((app) => ({
      queryKey: subscriptionKeys.quota(app),
      queryFn: () => subscriptionApi.getQuota(app),
      staleTime: 5 * 60_000,
      retry: 1,
    })),
  });
  const stamp = results
    .map((result, i) => `${wanted[i]}:${result.dataUpdatedAt}`)
    .join(",");
  const failedStamp = results.map((result) => Number(result.isError)).join("");
  const { quotas, misses } = useMemo(() => {
    const map = new Map<AppId, SubscriptionQuota>();
    const missed: QuotaMiss[] = [];
    results.forEach((result, i) => {
      const quota = result.data;
      if (quota?.success && quota.tiers.length > 0) map.set(wanted[i], quota);
      else if (!result.isPending)
        missed.push({ app: wanted[i], quota, failed: result.isError });
    });
    return { quotas: map, misses: missed };
    // `stamp` and `failedStamp` change exactly when one of the results does
  }, [stamp, failedStamp]);
  return {
    quotas,
    pending: results.some((result) => result.isPending),
    misses,
  };
}

export interface QuotaWindow {
  app: AppId;
  label: string;
  line: QuotaLine;
  /** When the quota was read, for the source tag. */
  readAt: number | null;
}

/** What a window is called: the name every card gives it, and a window nobody named by its length ("3-hour"). */
export function windowLabel(t: TFunction, name: string): string {
  const length = lengthOf(name);
  return length
    ? t(length.unit === "day" ? "quota.window.days" : "quota.window.hours", {
        count: length.count,
      })
    : tierLabel(t, name);
}

/** The windows no card names (a Codex window of another length than five hours, a week or thirty days) */
function lengthLines(t: TFunction, quota: SubscriptionQuota) {
  return quota.tiers
    .filter((tier) => !(tier.name in TIER_I18N_KEYS) && lengthOf(tier.name))
    .map((tier) => {
      const label = windowLabel(t, tier.name);
      return { label, line: tierLine(t, tier, label, { short: label }) };
    });
}

/** Every window of every subscription, shortest window first within a client. */
export function quotaWindows(
  t: TFunction,
  quotas: Map<AppId, SubscriptionQuota>,
): QuotaWindow[] {
  return [...quotas].flatMap(([app, quota]) =>
    [...tierLines(t, quota.tiers), ...lengthLines(t, quota)]
      .sort((a, b) => (a.line.window ?? 9) - (b.line.window ?? 9))
      .map(({ label, line }) => ({
        app,
        label,
        line,
        readAt: quota.queriedAt,
      })),
  );
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Spare time: of the windows that reset within a day, the one with the most Shoal may use, if that is worth a
 * reminder.
 */
export function spareWindow(
  windows: QuotaWindow[],
  keep: number,
  now = Date.now(),
): (QuotaWindow & { spare: number; unused: number }) | null {
  let best: (QuotaWindow & { spare: number; unused: number }) | null = null;
  for (const window of windows) {
    const spare = spareSoon(window.line, keep, now);
    if (spare === 0 || (best && spare <= best.spare)) continue;
    best = { ...window, spare, unused: spare + keep };
  }
  return best;
}

/**
 * Whether starting a task on this client now would use what the person keeps for themselves: of the last reading of
 * its plan, a window has no more left than the keep, or at this pace their own use leaves no more than the keep
 * unused by its reset. False while nothing is known of the plan. Read where the page keeps the readings and the
 * settings, so it can be asked at the moment of a click.
 */
export function eatsIntoKeep(app: AppId, now = Date.now()): boolean {
  const quota = queryClient.getQueryData<SubscriptionQuota>(
    subscriptionKeys.quota(app),
  );
  if (!quota?.success) return false;
  const keep = keepOf(queryClient.getQueryData<Settings>(["settings"]));
  return quota.tiers.some((tier) =>
    intoKeep(
      {
        key: tier.name,
        left: leftOf(tier.utilization),
        resetsAt: tier.resetsAt,
      },
      keep,
      now,
    ),
  );
}

/** A notification about spare time is acted on by coming back to the window within this long */
const NOTICE_HOLDS_MS = 30 * 60_000;

/**
 * A notification said a window is about to reset with quota to spare (`shoal-quota-notice`): coming back to the
 * window opens Spare time, once.
 */
export function useSpareOnReturn(open: () => void) {
  const openRef = useRef(open);
  openRef.current = open;
  const told = useRef(0);
  useTauriEvent<{ kind: string }>("shoal-quota-notice", (notice) => {
    if (notice?.kind === "spare") told.current = Date.now();
  });
  useEffect(() => {
    const onFocus = () => {
      const at = told.current;
      told.current = 0;
      if (at && Date.now() - at < NOTICE_HOLDS_MS) openRef.current();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
}

/**
 * 42m under an hour, 3h 12m under a day, 2d 4h above. Minutes, never seconds: a clock-like 15:48 reads as a time of
 * day next to "18:30 重置", and seconds ticking down only add pressure.
 */
export function countdown(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** "16m 后重置" under an hour, "13:00 重置" within a day, "周四 09:00 重置" further out. */
export function resetPhrase(
  t: TFunction,
  resetsAt: string | null | undefined,
  locale: string,
  now = Date.now(),
): string | null {
  const ms = msUntil(resetsAt, now);
  if (ms == null) return null;
  if (ms < HOUR) return t("shoal.time.resetsIn", { time: countdown(ms) });
  const at = new Date(now + ms);
  const time = at.toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return t("shoal.time.resetsAt", {
    time:
      ms < DAY
        ? time
        : `${at.toLocaleDateString(locale, { weekday: "short" })} ${time}`,
  });
}

/** "约 40 分钟" / "约 2 小时" / "约 3 天": a rough length for forecasts. */
export function aboutDuration(t: TFunction, ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return t("shoal.time.aboutMinutes", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 48) return t("shoal.time.aboutHours", { count: hours });
  return t("shoal.time.aboutDays", { count: Math.round(hours / 24) });
}

/** A clock that ticks, for countdowns. */
export function useTick(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

/** The separator a path is written with: `\` for most Windows paths, else `/`. */
function separatorOf(dir: string): string {
  return WINDOWS_PATH.test(dir) && dir.includes("\\") ? "\\" : "/";
}

/**
 * The home folder as ~: ~/Shoal/mbp_shoal_claude, and on Windows ~\Shoal\mbp_shoal_claude (written with the
 * separator the path has, and without a resolved path's `\\?\`).
 */
export function homePath(dir: string): string {
  if (WINDOWS_PATH.test(dir)) {
    return dir
      .replace(/^\\\\\?\\(?=[A-Za-z]:)/, "")
      .replace(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+(?=[\\/]|$)/i, "~");
  }
  return dir.replace(/^\/(Users|home)\/[^/]+/, "~");
}

/** ~/research/heilbronn rather than the full path; deep ones keep their last two folders. */
export function shortPath(dir: string): string {
  const short = homePath(dir);
  const sep = separatorOf(dir);
  const parts = short.split(sep === "\\" ? /[\\/]/ : "/");
  return parts.length > 3 ? `…${sep}${parts.slice(-2).join(sep)}` : short;
}

/** A folder inside `dir`, written with the separator `dir` has: `~/Shoal/ada-tsp-41`, `~\Shoal\ada-tsp-41`. */
export function childPath(dir: string, name: string): string {
  const sep = separatorOf(dir);
  return `${dir.replace(/[\\/]+$/, "")}${sep}${name}`;
}
