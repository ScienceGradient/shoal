import { describe, expect, it } from "vitest";
import type { OutsideSession, TerminalInfo } from "@/lib/api/shoal";
import {
  ACTIVE_MS,
  outsideOnly,
  outsideState,
  whereKey,
} from "@/shoal/outside";

const outside = (over: Partial<OutsideSession>): OutsideSession => ({
  app: "claude",
  sessionId: "s",
  title: "Fix the build",
  cwd: "/w",
  lastActiveAt: 1_000_000,
  startedAt: 900_000,
  origin: "claude-desktop",
  sourcePath: "/home/.claude/projects/w/s.jsonl",
  ...over,
});
const terminal = (over: Partial<TerminalInfo>) =>
  ({
    id: "t",
    app: "claude",
    title: "Claude Code",
    cwd: "/w",
    startedAt: 900_000,
    ...over,
  }) as TerminalInfo;

describe("sessions outside the workbench", () => {
  it("recognizes a Codex terminal across Windows path spellings while its id is unknown", () => {
    const ours = terminal({ app: "codex", cwd: "C:\\Users\\Ada Li\\项目" });
    const found = outside({ app: "codex", cwd: "c:/users/ada li/项目/" });
    expect(outsideOnly([found], [ours])).toEqual([]);
    expect(outsideOnly([found], [{ ...ours, session: "other" }])).toEqual([
      found,
    ]);
    expect(outsideOnly([found], [{ ...ours, startedAt: 780_000 }])).toEqual([
      found,
    ]);
  });

  it("keeps distinct folders separate, including case on POSIX", () => {
    for (const [dir, cwd] of [
      ["C:\\work", "D:/work"],
      ["C:\\work", "c:/work/sub"],
      ["/work/App", "/work/app"],
    ]) {
      const found = outside({ app: "codex", cwd });
      expect(
        outsideOnly([found], [terminal({ app: "codex", cwd: dir })]),
      ).toEqual([found]);
    }
  });

  it("leaves out those of the workbench's own terminals", () => {
    const found = [
      outside({ sessionId: "ours" }),
      outside({ sessionId: "theirs" }),
      // a Codex session started with a terminal of ours in its folder: Codex's id is not known yet, it is ours
      outside({ app: "codex", sessionId: "codex-ours", startedAt: 905_000 }),
      // in another folder, or long after: not ours
      outside({
        app: "codex",
        sessionId: "codex-there",
        cwd: "/elsewhere",
        startedAt: 905_000,
      }),
      outside({
        app: "codex",
        sessionId: "codex-later",
        startedAt: 900_000 + 10 * 60_000,
      }),
    ];
    const terminals = [
      terminal({ session: "ours" }),
      terminal({ id: "c", app: "codex", session: null }),
    ];
    expect(outsideOnly(found, terminals).map((s) => s.sessionId)).toEqual([
      "theirs",
      "codex-there",
      "codex-later",
    ]);
  });

  it("is at work while it or a subagent is written lately, mid-turn while a tool is out, else stopped", () => {
    const quiet = outside({ lastActiveAt: 0, inTurn: false });
    expect(outsideState(quiet, ACTIVE_MS - 1)).toEqual({ kind: "active" });
    expect(outsideState(quiet, 12 * 60_000)).toEqual({
      kind: "stopped",
      minutes: 12,
    });
    // waiting on a subagent or a long tool: not stopped, however quiet
    const busy = outside({ lastActiveAt: 0, inTurn: true });
    expect(outsideState(busy, 9 * 60_000)).toEqual({
      kind: "busy",
      minutes: 9,
    });
    // the file does not say: stopped by its quiet alone
    const unknown = outside({ lastActiveAt: 0, inTurn: null });
    expect(outsideState(unknown, ACTIVE_MS + 1)).toEqual({
      kind: "stopped",
      minutes: 2,
    });
  });

  it("says where it runs in words, and an origin not known here as written", () => {
    expect(whereKey("claude-desktop")).toBe("claudeApp");
    expect(whereKey("codex_vscode")).toBe("editor");
    expect(whereKey("cli")).toBe("terminal");
    expect(whereKey("Codex Desktop")).toBe("codexApp");
    expect(whereKey("codex_exec")).toBe("script");
    expect(whereKey("something-new")).toBeUndefined();
  });
});
