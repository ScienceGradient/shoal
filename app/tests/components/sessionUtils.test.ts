import { describe, expect, it } from "vitest";
import {
  buildCdResumeCommand,
  getSessionLastText,
  getSessionTimeBucket,
  groupSessionsByProject,
  groupSessionsByTime,
  isArchivedSession,
  formatMessageTime,
} from "@/components/sessions/utils";
import type { SessionMeta } from "@/types";

describe("session utils", () => {
  it("groups sessions by project directory, newest group first and unknown last", () => {
    const sessions: SessionMeta[] = [
      {
        providerId: "codex",
        sessionId: "unknown",
        projectDir: "  ",
        lastActiveAt: 50,
      },
      {
        providerId: "codex",
        sessionId: "app-new",
        projectDir: "/workspace/app",
        lastActiveAt: 30,
      },
      {
        providerId: "claude",
        sessionId: "docs",
        projectDir: "/workspace/docs",
        lastActiveAt: 40,
      },
      {
        providerId: "claude",
        sessionId: "app-old",
        projectDir: "/workspace/app",
        lastActiveAt: 10,
      },
    ];

    const groups = groupSessionsByProject(sessions, "未知目录");

    expect(groups.map((group) => group.label)).toEqual([
      "docs",
      "app",
      "未知目录",
    ]);
    expect(groups[1].sessions.map((session) => session.sessionId)).toEqual([
      "app-new",
      "app-old",
    ]);
    expect(groups[2].projectDir).toBeNull();
  });

  it("folds scratch folders into one group after the projects, before the unknown", () => {
    const at = (sessionId: string, projectDir: string, lastActiveAt: number) =>
      ({
        providerId: "claude",
        sessionId,
        projectDir,
        lastActiveAt,
      }) as SessionMeta;
    const groups = groupSessionsByProject(
      [
        at("scratch-a", "/private/var/folders/x1/T/run-1", 90),
        at("scratch-b", "/tmp/try", 80),
        at("scratch-c", "/private/var/folders/x1/T/run-1", 70),
        at("project", "/workspace/app", 10),
        at("unknown", "", 5),
      ],
      "未知目录",
      (folders) => `临时目录 ${folders} 个`,
    );
    expect(groups.map((group) => group.label)).toEqual([
      "app",
      "临时目录 2 个",
      "未知目录",
    ]);
    expect(groups[1]).toMatchObject({ temporary: true, projectDir: null });
    expect(groups[1].sessions).toHaveLength(3);
  });

  const groupPaths = (...paths: string[]) =>
    groupSessionsByProject(
      paths.map((projectDir, i) => ({
        providerId: "codex",
        sessionId: String(i),
        projectDir,
      })),
      "未知目录",
    );

  it("counts Windows scratch folders once across path spellings", () => {
    const groups = groupPaths(
      "C:\\Users\\Ada\\AppData\\Local\\Temp\\试用",
      "c:/users/Ada/AppData/Local/Temp/试用/",
      "\\\\?\\C:\\USERS\\Ada\\AppData\\Local\\Temp\\试用",
      "D:/Windows\\Temp/run",
      "d:\\windows\\temp\\RUN",
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      temporary: true,
      label: "2 temporary folders",
    });
    expect(groups[0].sessions).toHaveLength(5);
  });

  it("groups verbatim drive and UNC paths without changing the displayed path", () => {
    const drive = "\\\\?\\C:\\Work\\Demo";
    const share = "\\\\Server\\Share\\Demo";
    const groups = groupPaths(
      drive,
      "c:/work/demo/",
      share,
      "\\\\?\\UNC\\server\\share\\demo\\",
      "\\\\Server\\Other\\Demo",
    );
    expect(groups.map((g) => [g.projectDir, g.sessions.length])).toEqual([
      [drive, 2],
      [share, 2],
      ["\\\\Server\\Other\\Demo", 1],
    ]);
  });

  it("keeps lookalike Windows folders and other namespaces separate", () => {
    const groups = groupPaths(
      "C:/Windows/Tempest/run",
      "C:/Users/Ada/AppData/Local/Temp2/run",
      "\\\\?\\Volume{abc}\\demo",
      "volume{abc}\\demo",
    );
    expect(groups).toHaveLength(4);
    expect(groups.every((group) => !group.temporary)).toBe(true);
  });

  it("keeps a Windows folder named temp as a project", () => {
    const groups = groupSessionsByProject(
      [
        {
          providerId: "claude",
          sessionId: "s",
          projectDir: "D:\\work\\temp\\myproj",
          lastActiveAt: 1,
        } as SessionMeta,
      ],
      "未知目录",
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ label: "myproj" });
    expect(groups[0].temporary).toBeUndefined();
  });

  it("names folders that share a name with their parent too", () => {
    const at = (sessionId: string, projectDir: string, lastActiveAt: number) =>
      ({
        providerId: "claude",
        sessionId,
        projectDir,
        lastActiveAt,
      }) as SessionMeta;
    const groups = groupSessionsByProject(
      [
        at("a", "/runs/survey-s1/ws", 30),
        at("b", "/runs/survey-s2/ws", 20),
        at("c", "/workspace/app", 10),
      ],
      "未知目录",
    );
    expect(groups.map((group) => group.label)).toEqual([
      "survey-s1/ws",
      "survey-s2/ws",
      "app",
    ]);
  });

  it("folds run folders into one group after the projects, named after the folder that holds them", () => {
    const at = (sessionId: string, projectDir: string, lastActiveAt: number) =>
      ({
        providerId: "claude",
        sessionId,
        projectDir,
        lastActiveAt,
      }) as SessionMeta;
    const runs = "/Users/me/lab/bench-runs";
    const groups = groupSessionsByProject(
      [
        at("r1", `${runs}/p2/survey-s1/ws`, 50),
        at("r2", `${runs}/p2/survey-s2/ws`, 40),
        at("r3", `${runs}/v1/thermo/ws`, 30),
        at("r4", `${runs}/v2/gui/ws`, 60),
        at("p1", "/Users/me/lab/app", 20),
        at("p2", "/Users/me/notes", 10),
      ],
      "未知目录",
    );
    expect(groups.map((group) => group.label)).toEqual([
      "app",
      "notes",
      "bench-runs",
    ]);
    expect(groups[2]).toMatchObject({ projectDir: runs, folders: 4 });
    // newest first inside the fold
    expect(groups[2].sessions.map((session) => session.sessionId)).toEqual([
      "r4",
      "r1",
      "r2",
      "r3",
    ]);
  });

  it("keeps a few small folders, and folders right under a home folder, as projects", () => {
    const at = (sessionId: string, projectDir: string) =>
      ({
        providerId: "claude",
        sessionId,
        projectDir,
        lastActiveAt: 1,
      }) as SessionMeta;
    const groups = groupSessionsByProject(
      [
        at("a", "/Users/me/x/one/ws"),
        at("b", "/Users/me/x/two/ws"),
        at("c", "/Users/me/x/three/ws"),
        at("d", "/Users/me/a"),
        at("e", "/Users/me/b"),
        at("f", "/Users/me/c"),
        at("g", "/Users/me/d"),
      ],
      "未知目录",
    );
    expect(groups.every((group) => !group.folders)).toBe(true);
    expect(groups).toHaveLength(7);
  });

  it("merges Windows project dirs that differ only in case or separators", () => {
    const sessions: SessionMeta[] = [
      {
        providerId: "claude",
        sessionId: "upper",
        projectDir: "D:\\projects\\demo",
        lastActiveAt: 30,
      },
      {
        providerId: "claude",
        sessionId: "lower",
        projectDir: "d:\\Projects\\demo\\",
        lastActiveAt: 20,
      },
      {
        providerId: "codex",
        sessionId: "slash",
        projectDir: "d:/projects/demo",
        lastActiveAt: 10,
      },
      {
        providerId: "claude",
        sessionId: "posix-a",
        projectDir: "/work/App",
        lastActiveAt: 5,
      },
      {
        providerId: "claude",
        sessionId: "posix-b",
        projectDir: "/work/app/",
        lastActiveAt: 4,
      },
      {
        providerId: "claude",
        sessionId: "posix-c",
        projectDir: "/work/app",
        lastActiveAt: 3,
      },
    ];

    const groups = groupSessionsByProject(sessions, "未知目录");

    expect(
      groups.map((group) => [
        group.projectDir,
        group.sessions.map((session) => session.sessionId),
      ]),
    ).toEqual([
      ["D:\\projects\\demo", ["upper", "lower", "slash"]],
      ["/work/App", ["posix-a"]],
      ["/work/app/", ["posix-b", "posix-c"]],
    ]);
  });

  it("buckets sessions into today / yesterday / this week / earlier", () => {
    // 2026-10-01 is a Thursday; the week starts on Monday 2026-09-28
    const now = new Date(2026, 9, 1, 8, 15).getTime();
    const at = (day: number, hour = 12) =>
      new Date(2026, 8, day, hour).getTime();
    const sessions: SessionMeta[] = [
      { providerId: "claude", sessionId: "a", lastActiveAt: now - 60000 },
      { providerId: "claude", sessionId: "b", lastActiveAt: at(30) },
      { providerId: "claude", sessionId: "c", lastActiveAt: at(28, 9) },
      { providerId: "claude", sessionId: "d", lastActiveAt: at(27) },
    ];

    expect(getSessionTimeBucket(at(28, 0), now)).toBe("thisWeek");
    expect(
      groupSessionsByTime(sessions, now).map((group) => [
        group.bucket,
        group.sessions.map((session) => session.sessionId),
      ]),
    ).toEqual([
      ["today", ["a"]],
      ["yesterday", ["b"]],
      ["thisWeek", ["c"]],
      ["earlier", ["d"]],
    ]);
  });

  it("hides the summary when it repeats the title and marks archived sessions", () => {
    expect(
      getSessionLastText({
        providerId: "gemini",
        sessionId: "g",
        title: "fix: flaky test",
        summary: "fix: flaky test",
      }),
    ).toBe("");
    expect(
      isArchivedSession({
        providerId: "codex",
        sessionId: "x",
        sourcePath: "/Users/me/.codex/archived_sessions/rollout.jsonl",
      }),
    ).toBe(true);
    expect(
      isArchivedSession({
        providerId: "claude",
        sessionId: "c",
        sourcePath: "/Users/me/archived_sessions/a.jsonl",
      }),
    ).toBe(false);
  });

  it("quotes the project directory in the cd-and-resume command", () => {
    expect(buildCdResumeCommand("/tmp/it's", "claude --resume x")).toBe(
      "cd '/tmp/it'\\''s' && claude --resume x",
    );
  });

  it("formats message times with the date, adding the year only for past years", () => {
    const thisYear = new Date().getFullYear();
    const recent = new Date(thisYear, 0, 15, 9, 5).getTime();
    const older = new Date(thisYear - 1, 11, 30, 23, 10).getTime();

    expect(formatMessageTime(undefined)).toBe("");
    // 今年：带月日和时分，不带年份
    expect(formatMessageTime(recent)).toMatch(/15/);
    expect(formatMessageTime(recent)).not.toContain(String(thisYear));
    // 往年：带上年份
    expect(formatMessageTime(older)).toContain(String(thisYear - 1));
    expect(formatMessageTime(older)).toMatch(/30/);
  });
});
