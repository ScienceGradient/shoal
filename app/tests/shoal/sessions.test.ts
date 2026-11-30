import { describe, expect, it } from "vitest";
import type { JobInfo, WorkspaceInfo } from "@/lib/api/shoal";
import {
  agentWord,
  budgetOf,
  isClaimed,
  isQuiet,
  isScratch,
  nowSessions,
  outsideAgents,
  sessionJob,
  sessionState,
  sessionTitle,
  sessionsOf,
  stopOf,
  taskRef,
  unseenAfter,
  type Session,
} from "@/shoal/sessions";

const base: Session = {
  id: "t1",
  app: "claude",
  title: "default",
  cwd: "/Users/me/code/garden-planner",
  startedAt: 1_000_000,
};
const session = (over: Partial<Session>): Session => ({ ...base, ...over });

const job: JobInfo = {
  id: "1104-orbit-wars-1",
  title: "Take the nearest planet that can be won",
  task: "shoal/orbit-wars#1",
  modified: 1,
};
const workspaces: WorkspaceInfo[] = [
  {
    login: "bo-claude",
    dir: "/Users/me/Shoal/mbp_shoal_claude",
    exists: true,
    jobs: [job],
    launches: [{ job: job.id, at: 1_004_000 }],
  },
];

describe("a session's state", () => {
  it("is what the client says while it runs", () => {
    expect(sessionState(session({ activity: "waiting" }))).toBe("waiting");
    expect(sessionState(session({ activity: "working" }))).toBe("working");
    expect(sessionState(session({ activity: "done" }))).toBe("idle");
    expect(sessionState(session({ activity: "failed" }))).toBe("failed");
  });

  it("sits idle at the prompt until a reporting client says something", () => {
    expect(sessionState(session({ activity: null }))).toBe("idle");
    expect(sessionState(session({ app: "codex" }))).toBe("idle");
  });

  it("runs, quietly, for a client that never reports", () => {
    const agy = session({ app: "agy" });
    expect(sessionState(agy)).toBe("working");
    expect(isQuiet(agy)).toBe(true);
    expect(isQuiet(session({ activity: "working" }))).toBe(false);
  });

  it("counts a hang-up, an interrupt and a termination as ended, not failed", () => {
    for (const exitCode of [null, 0, 129, 130, 143])
      expect(sessionState(session({ endedAt: 2, exitCode }))).toBe("ended");
    expect(sessionState(session({ endedAt: 2, exitCode: 1 }))).toBe("failed");
    // ended by the person or by its budget: the host keeps no code for those, whatever the client exited with
    for (const endedBy of ["budget", "person"] as const)
      expect(
        sessionState(session({ endedAt: 2, exitCode: null, endedBy })),
      ).toBe("ended");
  });

  it("counts a crash as failed: a signal that killed the client keeps its code", () => {
    // the host's `ending`: a segmentation fault ends by a signal, with its code
    expect(
      sessionState(session({ endedAt: 2, exitCode: 1, endedBy: "signal" })),
    ).toBe("failed");
    expect(
      sessionState(session({ endedAt: 2, exitCode: null, endedBy: "signal" })),
    ).toBe("ended");
  });

  it("stops counting its time budget when it ends", () => {
    const task = session({
      startedAt: 0,
      budgetSeconds: 30 * 60,
      deadline: 30 * 60_000,
    });
    expect(budgetOf(task, 12 * 60_000)).toEqual({ total: 30, used: 12 });
    // looked at the next day
    expect(budgetOf({ ...task, endedAt: 12 * 60_000 }, 24 * 3_600_000)).toEqual(
      { total: 30, used: 12 },
    );
    expect(budgetOf(session({}), 0)).toBeNull();
  });
});

describe("a claimed task", () => {
  const agent = session({
    source: { kind: "agent", login: "bo-claude" },
    cwd: "/Users/me/Shoal/mbp_shoal_claude",
  });

  it("is found by the launch recorded when it started", () => {
    expect(sessionJob(agent, workspaces)).toBe(job);
    expect(isClaimed(agent, job)).toBe(true);
  });

  it("is not claimed when the agent was started on no job", () => {
    const later = { ...agent, startedAt: 9_000_000 };
    expect(sessionJob(later, workspaces)).toBeUndefined();
    expect(isClaimed(later, undefined)).toBe(false);
  });

  it("takes the host's word once it gives one", () => {
    const named = session({
      startedAt: 9_000_000,
      source: { kind: "agent", login: "bo-claude", job: job.id },
    });
    expect(sessionJob(named, workspaces)).toBe(job);
    expect(isClaimed(session({ tier: "own" }), job)).toBe(false);
    expect(isClaimed(session({ tier: "claimed" }))).toBe(true);
  });

  it("is called by its task", () => {
    expect(sessionTitle(agent, job)).toBe(job.title);
    expect(
      sessionTitle(agent, { ...job, title: "shoal/orbit-wars #1: Take it" }),
    ).toBe("Take it");
    expect(taskRef("shoal/orbit-wars#1")).toBe("orbit-wars #1");
    expect(taskRef("orbit-wars#12")).toBe("orbit-wars #12");
    // a project handed over to propose an issue for names no issue
    expect(taskRef("shoal/orbit-wars")).toBe("orbit-wars");
    expect(taskRef(null)).toBe("");
  });

  it("moves along its stops", () => {
    expect(stopOf(job)).toMatchObject({ reached: 0, current: 1 });
    expect(stopOf({ ...job, pushed: true })).toMatchObject({
      reached: 1,
      current: 2,
    });
    // the site has its pull request before this computer noticed the push
    expect(stopOf(job, { delivered: true })).toMatchObject({ current: 2 });
    expect(stopOf(job, { checked: true })).toMatchObject({
      reached: 2,
      current: 3,
    });
    expect(stopOf(job, { checked: true, accepted: true })).toEqual({
      reached: 3,
      current: 3,
      failed: false,
    });
    // checks that failed, or a delivery closed without being adopted, stop it where it is
    expect(stopOf(job, { delivered: true, failed: true })).toEqual({
      reached: 1,
      current: 2,
      failed: true,
    });
    expect(stopOf(job, { failed: true }).failed).toBe(false);
  });
});

describe("your own session", () => {
  it("is called by the client's title, then its folder, then its source", () => {
    expect(sessionTitle(session({ name: " Fix the sidebar " }))).toBe(
      "Fix the sidebar",
    );
    expect(sessionTitle(session({}))).toBe("garden-planner");
    expect(sessionTitle(session({ cwd: "/Users/me/Shoal/scratch" }))).toBe(
      "default",
    );
    expect(isScratch("/Users/me/Shoal/scratch/")).toBe(true);
    expect(isScratch("/Users/me/Shoal/scratches")).toBe(false);
  });
});

describe("the sidebar's Now", () => {
  const list = [
    session({ id: "own-working", activity: "working", startedAt: 5 }),
    session({ id: "own-waiting", activity: "waiting", startedAt: 4 }),
    session({ id: "ended", endedAt: 9, startedAt: 8 }),
    session({
      id: "claimed",
      activity: "working",
      startedAt: 1_004_000,
      source: { kind: "agent", login: "bo-claude" },
    }),
  ];

  it("puts those waiting for you first, and claimed tasks first within a state", () => {
    const order = nowSessions(list, workspaces).map((x) => x.session.id);
    expect(order).toEqual(["own-waiting", "claimed", "own-working"]);
    // so the list's groups by state, the sidebar and ⌘1–9 number a session the same
    const states = nowSessions(list, workspaces).map((x) =>
      sessionState(x.session),
    );
    const grouped = ["waiting", "working", "idle", "failed"].flatMap((state) =>
      states.filter((x) => x === state),
    );
    expect(states).toEqual(grouped);
  });

  it("keeps an ended session only while it is the one looked at, after the others", () => {
    expect(
      nowSessions(list, workspaces, "ended").map((x) => x.session.id),
    ).toEqual(["own-waiting", "claimed", "own-working", "ended"]);
  });
});

describe("one list for every surface", () => {
  const agent = (id: string, over: Partial<Session> = {}) =>
    session({ id, source: { kind: "agent", login: "bo-claude" }, ...over });
  const list = [
    agent("a-idle", { activity: "done", startedAt: 3 }),
    agent("a-waiting", { activity: "waiting", startedAt: 2 }),
    agent("a-ended", { endedAt: 9 }),
    session({ id: "mine", activity: "working" }),
  ];

  it("gives a row its running sessions, the most pressing first", () => {
    expect(sessionsOf(list, { login: "bo-claude" }).map((s) => s.id)).toEqual([
      "a-waiting",
      "a-idle",
    ]);
    // a client's own row never counts its agents' sessions
    expect(sessionsOf(list, { app: "claude" }).map((s) => s.id)).toEqual([
      "mine",
    ]);
  });

  it("says a session in the three words lists of agents use", () => {
    expect(agentWord(list[1])).toBe("waiting");
    expect(agentWord(session({ activity: "failed" }))).toBe("idle");
    expect(agentWord(undefined)).toBeUndefined();
  });

  it("adds agents at work outside the app, once", () => {
    const marks = [
      { login: "bo-claude", app: "claude", state: "working" as const },
      { login: "bo-codex", app: "codex", state: "working" as const },
      { login: "bo-agy", app: "agy", state: "waiting" as const },
      { login: "bo-idle", app: "claude", state: "idle" as const },
    ];
    // bo-claude runs in the app, bo-idle does nothing; waiting comes first
    expect(outsideAgents(marks, list).map((m) => m.login)).toEqual([
      "bo-agy",
      "bo-codex",
    ]);
    expect(outsideAgents(undefined, list)).toEqual([]);
  });
});

describe("a turn that finished while you looked elsewhere", () => {
  const done = session({ id: "a", activity: "done" });
  const before = new Map([["a", "working" as const]]);

  it("is unseen until the session is looked at", () => {
    const unseen = unseenAfter(new Set(), before, [done]);
    expect([...unseen]).toEqual(["a"]);
    // it stays so on the next reading, when nothing changed
    const idle = new Map([["a", "idle" as const]]);
    expect([...unseenAfter(unseen, idle, [done])]).toEqual(["a"]);
    expect(unseenAfter(unseen, idle, [done], "a").size).toBe(0);
  });

  it("is not unseen when you were looking, or when it never worked", () => {
    expect(unseenAfter(new Set(), before, [done], "a").size).toBe(0);
    expect(unseenAfter(new Set(), new Map(), [done]).size).toBe(0);
  });

  it("clears when the next turn starts or the session ends", () => {
    const unseen = new Set(["a"]);
    const working = session({ id: "a", activity: "working" });
    expect(unseenAfter(unseen, before, [working]).size).toBe(0);
    expect(unseenAfter(unseen, before, [{ ...done, endedAt: 5 }]).size).toBe(0);
  });
});
