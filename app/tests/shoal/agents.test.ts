import { afterEach, describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import { queryClient } from "@/lib/query/queryClient";
import { subscriptionKeys } from "@/lib/query/subscription";
import type { SubscriptionQuota } from "@/types/subscription";
import {
  agentStateOf,
  runningJobs,
  activityByApp,
  countdown,
  eatsIntoKeep,
  forecast,
  quotaWindows,
  isWorking,
  spareWindow,
  usedApps,
  WORKING_WINDOW_MS,
  type QuotaWindow,
  agentOfSession,
  inWorkspace,
  jobOf,
  splitActivity,
  taskFolder,
} from "@/shoal/agents";
import type { SessionNow } from "@/lib/api/shoal";
import type { SessionMeta } from "@/types";

const NOW = Date.UTC(2026, 10, 2, 12, 0, 0);

const session = (
  providerId: string,
  lastActiveAt: number,
  projectDir?: string,
): SessionMeta => ({
  providerId,
  sessionId: `${providerId}-${lastActiveAt}`,
  lastActiveAt,
  projectDir,
});

describe("activityByApp", () => {
  it("keeps each client's latest session, in milliseconds whatever the unit", () => {
    const activity = activityByApp([
      session("codex", NOW - 3_600_000, "/old"),
      session("codex", (NOW - 60_000) / 1000, "/new"),
      session("claude", NOW - 120_000, "/research"),
    ]);
    expect(activity.get("codex")).toMatchObject({
      lastActiveAt: NOW - 60_000,
      projectDir: "/new",
    });
    expect(activity.get("claude")?.projectDir).toBe("/research");
  });

  it("does not count Claude Desktop, which writes into Claude Code's sessions, as a second agent", () => {
    const activity = activityByApp([session("claude", NOW - 1000)]);
    expect(activity.has("claude-desktop")).toBe(false);
    expect(usedApps(["claude", "claude-desktop", "gemini"], activity)).toEqual([
      "claude",
    ]);
  });
});

describe("isWorking", () => {
  it("counts a session touched in the last quarter hour as work", () => {
    const at = (ms: number) => ({
      startedAt: NOW - ms,
      lastActiveAt: NOW - ms,
      projectDir: null,
      title: null,
    });
    expect(isWorking(at(WORKING_WINDOW_MS - 1), NOW)).toBe(true);
    expect(isWorking(at(WORKING_WINDOW_MS + 1), NOW)).toBe(false);
    expect(isWorking(undefined, NOW)).toBe(false);
  });
});

const HOUR = 3_600_000;

/** A window of `tier` that resets in `hours`, with `left` points left. */
const window = (
  app: string,
  left: number,
  hours: number | null,
  tier = "five_hour",
): QuotaWindow => ({
  app: app as QuotaWindow["app"],
  label: tier,
  readAt: NOW,
  line: {
    key: tier,
    text: "",
    tone: "normal",
    left,
    resetsAt: hours == null ? null : new Date(NOW + hours * HOUR).toISOString(),
  },
});

describe("forecast", () => {
  it("says when a window runs out at the pace so far", () => {
    // 5-hour window, 2 hours in, 60 points used: 30 an hour, the last 40 last 1h 20m
    const ahead = forecast(window("claude", 40, 3).line, NOW);
    expect(ahead).toEqual({ kind: "runsOut", at: NOW + (4 / 3) * HOUR });
  });

  it("says how much will be left at the reset when the pace is slow", () => {
    // 4 hours in, 8 points used: 2 an hour, 2 more by the reset
    expect(forecast(window("kimi", 92, 1).line, NOW)).toEqual({
      kind: "unused",
      percent: 90,
    });
  });

  it("stays quiet early in a window, without a reset time and for windows of unknown length", () => {
    expect(forecast(window("claude", 99, 4.9).line, NOW)).toBeNull();
    expect(forecast(window("claude", 50, null).line, NOW)).toBeNull();
    expect(forecast(window("x", 50, 1, "credits").line, NOW)).toBeNull();
  });
});

describe("spareWindow", () => {
  it("picks the window Shoal may use most of, among those resetting within a day", () => {
    const picked = spareWindow(
      [
        window("claude", 40, 3),
        window("kimi", 92, 1),
        window("codex", 95, 100, "seven_day"),
      ],
      20,
      NOW,
    );
    expect(picked).toMatchObject({ app: "kimi", unused: 90, spare: 70 });
  });

  it("leaves your share alone: nothing to offer when only that would go unused", () => {
    // about 24 points go unused at this pace; past the 20 you keep, 4 are not worth a reminder
    const slow = window("gemini", 30, 2, "gemini_pro");
    expect(forecast(slow.line, NOW)).toMatchObject({ kind: "unused" });
    expect(spareWindow([slow], 20, NOW)).toBeNull();
    expect(spareWindow([window("claude", 40, 3)], 20, NOW)).toBeNull();
  });
});

describe("quotaWindows", () => {
  it("lists a Codex window of another length by its length, in its place among the others", () => {
    const quota = {
      tool: "codex",
      credentialStatus: "valid",
      credentialMessage: null,
      success: true,
      tiers: [
        { name: "seven_day", utilization: 10, resetsAt: null },
        { name: "3_hour", utilization: 20, resetsAt: null },
        { name: "14_day", utilization: 30, resetsAt: null },
        { name: "nobody_knows", utilization: 40, resetsAt: null },
      ],
      extraUsage: null,
      error: null,
      queriedAt: NOW,
    } as SubscriptionQuota;
    const t = ((key: string, o?: { count?: number }) =>
      o?.count ? `${key}:${o.count}` : key) as unknown as TFunction;
    const windows = quotaWindows(t, new Map([["codex", quota]]));
    expect(windows.map((w) => [w.line.key, w.label, w.line.left])).toEqual([
      ["3_hour", "quota.window.hours:3", 80],
      ["seven_day", "subscription.sevenDay", 90],
      ["14_day", "quota.window.days:14", 70],
    ]);
  });
});

describe("eatsIntoKeep", () => {
  const reading = (
    tiers: [string, number, number | null][],
    success = true,
  ): SubscriptionQuota =>
    ({
      tool: "claude",
      credentialStatus: "valid",
      credentialMessage: null,
      success,
      tiers: tiers.map(([name, utilization, hours]) => ({
        name,
        utilization,
        resetsAt:
          hours == null ? null : new Date(NOW + hours * HOUR).toISOString(),
      })),
      extraUsage: null,
      error: null,
      queriedAt: NOW,
    }) as SubscriptionQuota;
  const know = (quota: SubscriptionQuota | undefined, keep?: number) => {
    queryClient.clear();
    if (quota)
      queryClient.setQueryData(subscriptionKeys.quota("claude"), quota);
    if (keep != null)
      queryClient.setQueryData(["settings"], { quotaNotices: { keep } });
  };
  afterEach(() => queryClient.clear());

  it("is false while nothing is known of the client's plan", () => {
    know(undefined);
    expect(eatsIntoKeep("claude", NOW)).toBe(false);
    know(reading([["five_hour", 99, 1]], false));
    expect(eatsIntoKeep("claude", NOW)).toBe(false);
  });

  it("is true when any window of the plan has only the person's share left, by what is left or by their pace", () => {
    // plenty in the five hours, plenty in the week
    know(
      reading([
        ["five_hour", 30, 1],
        ["seven_day", 20, 100],
      ]),
    );
    expect(eatsIntoKeep("claude", NOW)).toBe(false);
    // the week is down to the fifth kept
    know(
      reading([
        ["five_hour", 30, 1],
        ["seven_day", 81, 100],
      ]),
    );
    expect(eatsIntoKeep("claude", NOW)).toBe(true);
    // at this pace the five hours run out before they reset
    know(reading([["five_hour", 60, 3]]));
    expect(eatsIntoKeep("claude", NOW)).toBe(true);
    // another client's plan is not this one's
    expect(eatsIntoKeep("codex", NOW)).toBe(false);
  });

  it("goes by the share the person set", () => {
    // four hours in, 45 used: about 44 will be left at the reset
    know(reading([["five_hour", 45, 1]]), 20);
    expect(eatsIntoKeep("claude", NOW)).toBe(false);
    know(reading([["five_hour", 45, 1]]), 50);
    expect(eatsIntoKeep("claude", NOW)).toBe(true);
    // the week has 19 left and about 8 will be: under a fifth kept, over a twentieth
    know(reading([["seven_day", 81, 20]]), 20);
    expect(eatsIntoKeep("claude", NOW)).toBe(true);
    know(reading([["seven_day", 81, 20]]), 5);
    expect(eatsIntoKeep("claude", NOW)).toBe(false);
  });
});

describe("countdown", () => {
  it("writes minutes and seconds under an hour, hours and minutes under a day, days above", () => {
    expect(countdown(59 * 60_000 + 7_000)).toBe("59m");
    expect(countdown(20_000)).toBe("1m");
    expect(countdown(4 * 3_600_000 + 30 * 60_000)).toBe("4h 30m");
    expect(countdown(2 * 86_400_000 + 4 * 3_600_000)).toBe("2d 4h");
  });
});

describe("splitActivity", () => {
  const ws = "/Users/ada/Shoal";
  const workspaces = [{ login: "bo-claude", app: "claude", dir: ws }];
  const at = (providerId: string, projectDir: string, minutesAgo: number) => ({
    providerId,
    sessionId: `${providerId}-${projectDir}-${minutesAgo}`,
    lastActiveAt: Date.now() - minutesAgo * 60_000,
    projectDir,
  });

  it("knows the folder of the tasks and the folders inside it, not a folder that only starts the same", () => {
    expect(inWorkspace(ws, ws)).toBe(true);
    expect(inWorkspace(`${ws}/ada-tsp-41`, ws)).toBe(true);
    expect(inWorkspace(`${ws}2/ada-tsp-41`, ws)).toBe(false);
    expect(inWorkspace(null, ws)).toBe(false);
  });

  it("gives an agent only the sessions its own client started in the folder of its tasks", () => {
    const { agents, personal } = splitActivity(
      [
        at("claude", `${ws}/ada-tsp-41`, 2),
        at("claude", "/Users/ada/research/heilbronn", 1),
        at("codex", ws, 3),
      ],
      workspaces,
    );
    expect(agents.get("bo-claude")?.projectDir).toBe(`${ws}/ada-tsp-41`);
    // your own Claude Code session, and a Codex session in a folder no Codex agent has, stay yours
    expect(personal.get("claude")?.projectDir).toBe(
      "/Users/ada/research/heilbronn",
    );
    expect(personal.get("codex")?.projectDir).toBe(ws);
    expect(agentOfSession(at("claude", `${ws}/ada-x-1`, 0), workspaces)).toBe(
      "bo-claude",
    );
  });
});

describe("jobOf", () => {
  const ws = "/Users/ada/Shoal";
  it("reads the job from the task's folder a session is in, or from the command's first words", () => {
    expect(jobOf({ projectDir: `${ws}/ada-tsp-41/src`, title: null }, ws)).toBe(
      "ada-tsp-41",
    );
    expect(
      jobOf(
        {
          projectDir: "/Users/ada/elsewhere",
          title:
            "Take ada/tsp#41 on Shoal. This is the task for this session, whatever your brief says.",
        },
        ws,
      ),
    ).toBe("ada-tsp-41");
    // the agent's own session at the root of its tasks, and the earlier app's words, name no job
    expect(jobOf({ projectDir: ws, title: "Tidy the notes" }, ws)).toBeNull();
    expect(
      jobOf(
        {
          projectDir: ws,
          title: "Read jobs/1103-tsp-41/JOB.md and do that job.",
        },
        ws,
      ),
    ).toBeNull();
    expect(jobOf(undefined, ws)).toBeNull();
  });

  it("names a task's folder as the command does", () => {
    expect(taskFolder("ada/tsp-heuristics#41")).toBe("ada-tsp-heuristics-41");
    expect(taskFolder("ada/tsp")).toBeNull();
    expect(taskFolder("ada/../x#1")).toBeNull();
  });
});

describe("agentStateOf", () => {
  const now = 1_800_000_000_000;
  const session = (ago: number) => ({
    startedAt: now - ago - 60_000,
    lastActiveAt: now - ago,
    projectDir: null,
    title: null,
  });

  it("reads one state for the tray, the sidebar and Your agents: a wait first, then work from the marks or the sessions", () => {
    expect(agentStateOf({ state: "waiting" }, session(60_000), now)).toBe(
      "waiting",
    );
    // the kit marked the turn's end, but a session in the last 15 minutes is work everywhere
    expect(agentStateOf({ state: "idle" }, session(60_000), now)).toBe(
      "working",
    );
    // a session not seen in its folder (hooks report it) is at work too
    expect(agentStateOf({ state: "working" }, undefined, now)).toBe("working");
    expect(agentStateOf({ state: "idle" }, session(20 * 60_000), now)).toBe(
      "idle",
    );
    expect(agentStateOf(undefined, undefined, now)).toBe("idle");
  });

  it("takes the word of its session in the app, with no mark at all", () => {
    expect(agentStateOf(undefined, undefined, now, "waiting")).toBe("waiting");
    expect(agentStateOf({ state: "idle" }, undefined, now, "working")).toBe(
      "working",
    );
    // the mark's wait stands while the session in the app sits idle
    expect(agentStateOf({ state: "waiting" }, undefined, now, "idle")).toBe(
      "waiting",
    );
  });
});

describe("runningJobs", () => {
  const now = 1_800_000_000_000;
  const ws = "/Users/ada/Shoal";
  const on = (
    task: string,
    state: SessionNow["state"],
    ago: number,
    over: Partial<SessionNow> = {},
  ): SessionNow => ({
    session: `${task}-${state}`,
    state,
    at: now - ago,
    task,
    cwd: `${ws}/${taskFolder(task)}`,
    ...over,
  });

  it("counts every job a session works on or waits for you in, as the command's marks say", () => {
    // a wait for approval of 40 minutes, yet its job is on: no second start
    const sessions = [
      on("ada/a#1", "working", 60_000),
      on("ada/b#2", "waiting", 40 * 60_000),
    ];
    expect([...runningJobs(sessions, ws, now).keys()].sort()).toEqual([
      "ada-a-1",
      "ada-b-2",
    ]);
    // a turn that ended, a session that ended, work quiet for 20 minutes and a wait of five hours are not on
    expect([
      ...runningJobs(
        [
          on("ada/a#1", "idle", 60_000),
          on("ada/b#2", "ended", 60_000),
          on("ada/c#3", "working", 20 * 60_000),
          on("ada/d#4", "waiting", 5 * 3_600_000),
        ],
        ws,
        now,
      ).keys(),
    ]).toEqual([]);
    // a session not bound to its task is still that job's by its folder; one elsewhere is no job's
    expect([
      ...runningJobs(
        [
          on("ada/a#1", "working", 60_000, { task: null }),
          on("ada/b#2", "working", 60_000, {
            task: null,
            cwd: "/Users/ada/notes",
          }),
        ],
        ws,
        now,
      ).keys(),
    ]).toEqual(["ada-a-1"]);
    expect([...runningJobs(undefined, ws, now).keys()]).toEqual([]);
  });

  it("prefers a recent question to concurrent work but lets newer work supersede an old wait", () => {
    const task = "ada/a#1";
    const work = on(task, "working", 0);
    const wait = on(task, "waiting", 60_000, { reason: "input" });
    const old = on(task, "waiting", 40 * 60_000, {
      session: "older",
      reason: "permission",
    });
    const active = (...marks: SessionNow[]) =>
      runningJobs(marks, ws, now).get("ada-a-1");
    expect(active(work, wait, old)?.reason).toBe("input");
    expect(active(old, wait, work)?.reason).toBe("input");
    expect(active(old, work)?.state).toBe("working");
    expect(active(work, old)?.state).toBe("working");
    expect(active(old)?.reason).toBe("permission");
  });
});
