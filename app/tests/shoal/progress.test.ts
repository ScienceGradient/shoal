import { describe, expect, it } from "vitest";
import type { JobInfo, TaskProgress } from "@/lib/api/shoal";
import {
  siteStops,
  taskParts,
  verdictNews,
  verdictOf,
  watchedJobs,
} from "@/shoal/progress";

const pull = (over: Partial<NonNullable<TaskProgress["pull"]>> = {}) => ({
  number: 9,
  htmlUrl: "https://shoal.club/shoal/orbit-wars/pull/9",
  merged: false,
  closed: false,
  checks: null,
  ...over,
});

describe("what the site says about a delivery", () => {
  it("reads a task in its two parts", () => {
    expect(taskParts("shoal/orbit-wars#12")).toEqual({
      repository: "shoal/orbit-wars",
      number: 12,
    });
    expect(taskParts("orbit-wars#12")).toBeNull();
    expect(taskParts(null)).toBeNull();
  });

  it("gives the last word first", () => {
    expect(verdictOf({ pull: null })).toBeNull();
    expect(verdictOf({ pull: pull() })).toBeNull();
    expect(verdictOf({ pull: pull({ checks: "pending" }) })).toBeNull();
    expect(verdictOf({ pull: pull({ checks: "success" }) })).toBe("checked");
    expect(verdictOf({ pull: pull({ checks: "failure" }) })).toBe("failed");
    expect(verdictOf({ pull: pull({ checks: "failure", merged: true }) })).toBe(
      "accepted",
    );
    expect(verdictOf({ pull: pull({ closed: true }) })).toBe("declined");
  });

  it("walks the track's stops", () => {
    expect(siteStops(undefined)).toEqual({
      delivered: false,
      checked: false,
      accepted: false,
      failed: false,
    });
    expect(siteStops({ pull: pull({ merged: true }) })).toEqual({
      delivered: true,
      checked: true,
      accepted: true,
      failed: false,
    });
    expect(siteStops({ pull: pull({ checks: "failure" }) }).failed).toBe(true);
  });
});

describe("a verdict told once", () => {
  it("only remembers at the first look", () => {
    expect(verdictNews(null, "accepted")).toEqual({
      remember: "accepted",
      tell: null,
    });
    expect(verdictNews(null, null)).toEqual({ remember: "none", tell: null });
  });

  it("tells a change, and never the same thing twice", () => {
    expect(verdictNews("none", "checked").tell).toBe("checked");
    expect(verdictNews("checked", "accepted").tell).toBe("accepted");
    expect(verdictNews("accepted", "accepted").tell).toBeNull();
    // checks running again is not news
    expect(verdictNews("failed", null)).toEqual({
      remember: "none",
      tell: null,
    });
  });
});

describe("the jobs still worth waiting for", () => {
  const now = 1_800_000_000_000;
  const job = (id: string, over: Partial<JobInfo> = {}): JobInfo => ({
    id,
    title: id,
    task: "shoal/orbit-wars#1",
    pushed: true,
    modified: now / 1000 - 3600,
    ...over,
  });

  it("are delivered ones with a task, from the last two weeks, newest first", () => {
    const workspaces = [
      {
        login: "bo-claude",
        dir: "/w",
        exists: true,
        launches: [],
        jobs: [
          job("old", { modified: now / 1000 - 20 * 86_400 }),
          job("not-pushed", { pushed: false }),
          job("no-task", { task: null }),
          job("earlier", { modified: now / 1000 - 7200 }),
          job("latest"),
        ],
      },
    ];
    expect(watchedJobs(workspaces, now).map((j) => j.id)).toEqual([
      "latest",
      "earlier",
    ]);
    expect(watchedJobs(undefined, now)).toEqual([]);
  });
});
