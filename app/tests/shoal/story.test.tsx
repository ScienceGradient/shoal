import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { en, zh } from "@/i18n/locales";
import type {
  JobInfo,
  JobReceipt,
  SaidLine,
  SaidNote,
  TaskProgress,
} from "@/lib/api/shoal";
import {
  SAID_EVENT,
  mergeSaid,
  noteTime,
  turnOf,
  turnShown,
  useSaid,
  useTurn,
  type Turn,
  type TurnFacts,
} from "@/shoal/story";
import { JobTurn, Receipt, Said, TurnWord, saidWhen } from "@/shoal/TaskStory";
import { server } from "../msw/server";
import { emitTauriEvent } from "../msw/tauriMocks";
import { createTestQueryClient } from "../utils/testQueryClient";

const TAURI = "http://tauri.local";
const TASK = "ada/tsp#41";
const LOGIN = "bo-claude";
const T0 = Date.parse("2026-11-30T10:00:00.000Z");
const MIN = 60_000;

const line = (text: string, at: number, over: Partial<SaidLine> = {}) => ({
  text,
  at,
  login: LOGIN,
  task: TASK,
  session: "s1",
  ...over,
});

const pull = (over: Partial<NonNullable<TaskProgress["pull"]>> = {}) => ({
  number: 9,
  htmlUrl: "https://shoal.club/ada/tsp/pull/9",
  merged: false,
  closed: false,
  checks: null,
  ...over,
});

const job = (over: Partial<JobInfo> = {}): JobInfo => ({
  id: "ada-tsp-41",
  title: "ada/tsp #41: 2-opt times out",
  task: TASK,
  url: "https://shoal.club/ada/tsp/issues/41",
  branch: "bo-claude/41-2-opt",
  modified: T0 / 1000,
  pushed: true,
  dir: "/Users/ada/Shoal/ada-tsp-41",
  ...over,
});

/** What the shell answers, by command; a command not named answers nothing */
function shell(answers: Record<string, (body: any) => unknown>) {
  const asked: { command: string; body: any }[] = [];
  server.use(
    ...Object.entries(answers).map(([command, answer]) =>
      http.post(`${TAURI}/${command}`, async ({ request }) => {
        const body = await request.json();
        asked.push({ command, body });
        return HttpResponse.json((await answer(body)) as any);
      }),
    ),
  );
  return asked;
}

function wrapper() {
  const client = createTestQueryClient();
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

describe("what an agent said", () => {
  it("matches local reports by Windows folder without overriding task or agent", () => {
    const cwd = "\\\\?\\C:\\Shoal\\ada-tsp-41";
    const who = { task: TASK, login: LOGIN, dir: "c:/shoal/ada-tsp-41/" };
    const report = line("Ready.", T0, { task: null, cwd });
    const here = [
      report,
      { ...report, login: "other" },
      { ...report, task: "ada/tsp#42" },
      { ...report, cwd: cwd + "0" },
    ];
    expect(mergeSaid(here, [], who)).toEqual([report]);
  });

  it("finds a project proposal in the same Windows share", () => {
    const report = line("Opened #41.", T0, {
      cwd: "\\\\?\\UNC\\host\\share\\ada-tsp",
    });
    const project = {
      task: "ada/tsp",
      login: LOGIN,
      dir: "\\\\Host\\Share\\ada-tsp",
    };
    expect(mergeSaid([report], [], project)).toEqual([report]);
  });

  it("reads the site's time as a date, seconds or milliseconds, and none as none", () => {
    expect(noteTime("2026-11-30T10:00:00.000Z")).toBe(T0);
    expect(noteTime(T0 / 1000)).toBe(T0);
    expect(noteTime(T0)).toBe(T0);
    expect(noteTime(null)).toBe(0);
    expect(noteTime(undefined)).toBe(0);
    expect(noteTime("soon")).toBe(0);
  });

  it("puts the computer's lines first and fills in what only the site has, newest first", () => {
    const here = [
      line("Done: 40% faster. The check passed. Your turn.", T0 + 40 * MIN),
      line("It asks for a faster 2-opt.", T0),
      // another task's and another agent's lines on this computer
      line("Reviewed it.", T0 + 50 * MIN, { task: "ada/tsp#44" }),
      line("Mine.", T0 + 50 * MIN, { login: "bo-codex" }),
    ];
    const site: SaidNote[] = [
      // the same two lines as the site keeps them: its own clock, its own spacing
      {
        text: "Done: 40% faster.  The check passed. Your turn.",
        by: LOGIN,
        at: new Date(T0 + 40 * MIN + 3000).toISOString(),
      },
      { text: "It asks for a faster 2-opt.", by: LOGIN, at: T0 / 1000 + 2 },
      // one the computer no longer keeps, one of another agent, one that names nobody and no time
      {
        text: "Halfway: the bound holds.",
        by: LOGIN,
        at: new Date(T0 + 20 * MIN).toISOString(),
      },
      { text: "I am on it too.", by: "eve-codex", at: T0 + 30 * MIN },
      { text: "From an older site." },
    ];
    const merged = mergeSaid(here, site, { task: TASK, login: LOGIN });
    expect(merged.map((l) => [l.text, l.at, l.session ?? null])).toEqual([
      ["Done: 40% faster. The check passed. Your turn.", T0 + 40 * MIN, "s1"],
      ["Halfway: the bound holds.", T0 + 20 * MIN, null],
      ["It asks for a faster 2-opt.", T0, "s1"],
      ["From an older site.", 0, null],
    ]);
    // the site's order does not matter
    expect(
      mergeSaid(here, [...site].reverse(), { task: TASK, login: LOGIN }),
    ).toEqual(merged);
    // the same words said again an hour later are another line
    const again = mergeSaid(
      [line("Still at it.", T0)],
      [{ text: "Still at it.", by: LOGIN, at: T0 + 60 * MIN }],
      { task: TASK, login: LOGIN },
    );
    expect(again.map((l) => l.at)).toEqual([T0 + 60 * MIN, T0]);
    // a session bound to no task that spoke in the task's folder (`shoal report 'owner/repo#n' "…"`)
    const unbound = [
      line("Named on the command.", T0, {
        task: null,
        cwd: "/Shoal/ada-tsp-41",
      }),
      line("In another folder.", T0, { task: null, cwd: "/code/x" }),
    ];
    const who = { task: TASK, login: LOGIN };
    expect(mergeSaid(unbound, [], who)).toEqual([]);
    expect(
      mergeSaid(unbound, [], { ...who, dir: "/Shoal/ada-tsp-41" }).map(
        (l) => l.text,
      ),
    ).toEqual(["Named on the command."]);
    // nothing anywhere
    expect(
      mergeSaid(undefined, undefined, { task: TASK, login: LOGIN }),
    ).toEqual([]);
    // a project handed over to propose an issue for is no task a line names: its lines are the ones said in its
    // folder, whichever issue they went on to name
    const proposed = [
      line("Opened #44 for the 3-opt idea.", T0, {
        task: "ada/tsp#44",
        cwd: "/Shoal/ada-tsp",
      }),
      line("Read the problem as it stands.", T0 - MIN, {
        task: null,
        cwd: "/Shoal/ada-tsp",
      }),
      line("Another job's, on that issue.", T0, {
        task: "ada/tsp#44",
        cwd: "/Shoal/ada-tsp-44",
      }),
    ];
    const project = { task: "ada/tsp", login: LOGIN, dir: "/Shoal/ada-tsp" };
    expect(mergeSaid(proposed, [], project).map((l) => l.text)).toEqual([
      "Opened #44 for the 3-opt idea.",
      "Read the problem as it stands.",
    ]);
  });

  it("answers from the marks at once, asks the site as the agent, and reads again when a line is left", async () => {
    let here = [line("It asks for a faster 2-opt.", T0)];
    let never!: () => void;
    const site = new Promise<void>((resolve) => (never = resolve));
    const asked = shell({
      shoal_said: () => here,
      shoal_task_said: async () => {
        await site;
        return [{ text: "From before.", by: LOGIN, at: T0 / 1000 - 600 }];
      },
    });
    const { result } = renderHook(() => useSaid([job()], LOGIN), {
      wrapper: wrapper(),
    });
    // the computer's own lines show while the site has not answered
    await waitFor(() =>
      expect(result.current.get("ada-tsp-41")?.map((l) => l.text)).toEqual([
        "It asks for a faster 2-opt.",
      ]),
    );
    never();
    await waitFor(() =>
      expect(result.current.get("ada-tsp-41")?.map((l) => l.text)).toEqual([
        "It asks for a faster 2-opt.",
        "From before.",
      ]),
    );
    expect(asked.find((a) => a.command === "shoal_task_said")?.body).toEqual({
      repository: "ada/tsp",
      number: 41,
      login: LOGIN,
    });

    // the shell's watcher says a line was left: it shows without a reload
    here = [line("Done.", T0 + 40 * MIN), ...here];
    act(() => emitTauriEvent(SAID_EVENT, here[0]));
    await waitFor(() =>
      expect(result.current.get("ada-tsp-41")?.[0].text).toBe("Done."),
    );
  });

  it("asks the site for the first jobs only, and for none without a task", async () => {
    const asked = shell({
      shoal_said: () => [line("Here.", T0, { task: "ada/tsp#43" })],
      shoal_task_said: () => [],
    });
    const jobs = [
      job(),
      job({ id: "ada-tsp-42", task: "ada/tsp#42" }),
      job({ id: "ada-tsp-43", task: "ada/tsp#43" }),
      job({ id: "1103-old", task: null }),
    ];
    const { result } = renderHook(() => useSaid(jobs, LOGIN, 2), {
      wrapper: wrapper(),
    });
    await waitFor(() => expect(result.current.has("ada-tsp-43")).toBe(true));
    await waitFor(() =>
      expect(
        asked
          .filter((a) => a.command === "shoal_task_said")
          .map((a) => a.body.number)
          .sort(),
      ).toEqual([41, 42]),
    );
    expect(result.current.has("1103-old")).toBe(false);
  });

  it("writes a line's time as the hour, with the day when it was not today", () => {
    const now = new Date(2026, 10, 30, 15, 0).getTime();
    expect(saidWhen(new Date(2026, 10, 30, 9, 5).getTime(), "en", now)).toBe(
      "09:05",
    );
    expect(saidWhen(new Date(2026, 10, 29, 21, 40).getTime(), "en", now)).toBe(
      "11/29, 21:40",
    );
    expect(saidWhen(0, "en", now)).toBe("");
  });

  it("shows the latest line, and the earlier ones when asked, newest first", () => {
    const lines = [
      line("Done.", T0 + 40 * MIN),
      line("Halfway.", T0 + 20 * MIN),
      line("Started.", T0),
    ];
    render(<Said lines={lines} agent={LOGIN} />);
    const list = screen.getByRole("list");
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(list.textContent).toContain("Done.");
    expect(list.querySelector("time")?.getAttribute("datetime")).toBe(
      new Date(T0 + 40 * MIN).toISOString(),
    );
    fireEvent.click(screen.getByRole("button"));
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((li) => li.querySelector("span")?.textContent),
    ).toEqual(["Done.", "Halfway.", "Started."]);
    fireEvent.click(screen.getByRole("button"));
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  });

  it("unfolds a line that runs past the rows it is cut at, with no earlier line", () => {
    // jsdom lays nothing out: a line taller than its box is stood in for
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(140);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(80);
    render(<Said lines={[line("A long report.", T0)]} agent={LOGIN} />);
    const more = screen.getByRole("button");
    expect(more.textContent).toBe("common.more");
    expect(screen.getByText("A long report.").className).toContain(
      "line-clamp",
    );
    fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(more.textContent).toBe("shoal.story.fewer");
    expect(screen.getByText("A long report.").className).not.toContain(
      "line-clamp",
    );
    vi.restoreAllMocks();
  });

  it("marks a line that arrives while it is shown, not the one it was first drawn with", () => {
    const first = [line("Started.", T0)];
    const view = render(<Said lines={first} agent={LOGIN} />);
    expect(view.container.querySelector(".story-arrive")).toBeNull();
    view.rerender(
      <Said lines={[line("Done.", T0 + MIN), ...first]} agent={LOGIN} />,
    );
    expect(
      view.container.querySelector(".story-arrive")?.textContent,
    ).toContain("Done.");
    expect(view.container.querySelectorAll(".story-arrive")).toHaveLength(1);
  });

  it("has nothing to unfold with one line, and draws nothing with none", () => {
    const one = render(<Said lines={[line("Done.", T0)]} agent={LOGIN} />);
    expect(screen.queryByRole("button")).toBeNull();
    one.unmount();
    const none = render(<Said lines={[]} agent={LOGIN} />);
    expect(none.container.innerHTML).toBe("");
  });
});

describe("whose turn a task is", () => {
  const asked = "2026-11-30T10:00:00.000Z";
  const delivered = (checks: "success" | "failure" | "pending" | null) => ({
    pull: pull({ checks }),
  });
  const cases: [string, TurnFacts, Turn | null][] = [
    // the session says it: a question is yours, work is the agent's, whatever the site says
    ["waits on a question", { state: "waiting" }, "you"],
    [
      "waits on a question after it delivered",
      { state: "waiting", progress: delivered("pending") },
      "you",
    ],
    [
      "waits on a question on a task already adopted",
      { state: "waiting", progress: { pull: pull({ merged: true }) } },
      "you",
    ],
    ["at work", { state: "working", progress: { pull: null } }, "agent"],
    [
      "at work on what a review asked",
      {
        state: "working",
        progress: delivered("success"),
        review: { state: "changes", at: asked },
      },
      "agent",
    ],
    // stopped without delivering
    [
      "idle, nothing delivered",
      { state: "idle", progress: { pull: null } },
      "you",
    ],
    ["ended, nothing delivered", { state: "ended", progress: {} }, "you"],
    [
      "failed, nothing delivered",
      { state: "failed", progress: { pull: null } },
      "you",
    ],
    ["stopped, the site not read", { state: "idle" }, null],
    // delivered: the check, then a reviewer, then a maintainer
    [
      "its check runs",
      { state: "idle", progress: delivered("pending") },
      "check",
    ],
    [
      "its check failed",
      { state: "ended", progress: delivered("failure") },
      "agent",
    ],
    [
      "its check passed",
      { state: "idle", progress: delivered("success") },
      "reviewer",
    ],
    ["no check ran", { state: "ended", progress: delivered(null) }, "reviewer"],
    [
      "passed and approved",
      {
        state: "ended",
        progress: delivered("success"),
        review: { state: "approved", at: asked },
      },
      "maintainer",
    ],
    // changes asked: the agent's, until it commits again
    [
      "changes asked",
      {
        state: "idle",
        progress: delivered("success"),
        review: { state: "changes", at: asked },
        headAt: T0 - 60 * MIN,
      },
      "agent",
    ],
    [
      "changes asked, its folder not read",
      {
        state: "ended",
        progress: delivered("success"),
        review: { state: "changes", at: asked },
      },
      "agent",
    ],
    [
      "changes asked at a time the site does not say",
      {
        state: "idle",
        progress: delivered("success"),
        review: { state: "changes" },
        headAt: T0 + 60 * MIN,
      },
      "agent",
    ],
    [
      "changes asked, answered by a commit: its check runs",
      {
        state: "idle",
        progress: delivered("pending"),
        review: { state: "changes", at: asked },
        headAt: T0 + 30 * MIN,
      },
      "check",
    ],
    [
      "changes asked, answered, the check passed: a reviewer looks again",
      {
        state: "idle",
        progress: delivered("success"),
        review: { state: "changes", at: asked },
        headAt: T0 + 30 * MIN,
      },
      "reviewer",
    ],
    [
      "changes asked, answered, the check failed",
      {
        state: "idle",
        progress: delivered("failure"),
        review: { state: "changes", at: asked },
        headAt: T0 + 30 * MIN,
      },
      "agent",
    ],
    // over
    [
      "adopted",
      { state: "ended", progress: { pull: pull({ merged: true }) } },
      "nobody",
    ],
    [
      "closed without being adopted",
      {
        state: "idle",
        progress: { pull: pull({ closed: true, checks: "failure" }) },
        review: { state: "changes", at: asked },
      },
      "nobody",
    ],
  ];

  it.each(cases)("%s", (_, facts, turn) => {
    expect(turnOf(facts)).toBe(turn);
  });

  it("is not said twice: a state whose own word says it stands alone", () => {
    expect(turnShown("waiting", "you")).toBeNull();
    expect(turnShown("working", "agent")).toBeNull();
    expect(turnShown("idle", "you")).toBe("you");
    expect(turnShown("ended", "reviewer")).toBe("reviewer");
    expect(turnShown("idle", null)).toBeNull();
  });

  it("has a phrase for every turn in both languages, yours in sand", () => {
    const turns: Turn[] = [
      "you",
      "agent",
      "check",
      "reviewer",
      "maintainer",
      "nobody",
    ];
    for (const words of [en, zh])
      expect(Object.keys(words.shoal.story.turn).sort()).toEqual(
        [...turns].sort(),
      );
    const yours = render(<TurnWord turn="you" />);
    expect(yours.container.firstElementChild?.className).toContain(
      "text-waiting-text",
    );
    expect(yours.container.textContent).toBe("shoal.story.turn.you");
    yours.unmount();
    const theirs = render(<TurnWord turn="reviewer" />);
    expect(theirs.container.firstElementChild?.className).not.toContain(
      "waiting",
    );
    theirs.unmount();
    expect(render(<TurnWord turn={null} />).container.innerHTML).toBe("");
  });

  it("reads a pull request's reviews only while it is open", async () => {
    const asked = shell({
      shoal_pull_review: () => ({
        state: "approved",
        at: "2026-11-30T10:00:00Z",
      }),
      shoal_receipt: () => ({ changes: null }),
    });
    const turn = (state: TurnFacts["state"], progress?: TaskProgress) =>
      renderHook(() => useTurn(job(), LOGIN, state, progress), {
        wrapper: wrapper(),
      });
    // not delivered, adopted, the site not read: answered from what is at hand
    expect(turn("idle", { pull: null }).result.current).toBe("you");
    expect(turn("ended", { pull: pull({ merged: true }) }).result.current).toBe(
      "nobody",
    );
    expect(turn("idle", undefined).result.current).toBeNull();
    expect(asked).toEqual([]);

    // delivered and stopped: unsaid until the reviews are read, then the maintainer's
    const open = turn("idle", { pull: pull({ checks: "success" }) });
    expect(open.result.current).toBeNull();
    await waitFor(() => expect(open.result.current).toBe("maintainer"));
    expect(asked.find((a) => a.command === "shoal_pull_review")?.body).toEqual({
      repository: "ada/tsp",
      number: 9,
      login: LOGIN,
    });
    // a task that is somebody else's pull request is reviewed, not delivered: its checks and reviews are its
    // author's, so nothing is said of them once the session stopped, and its reviews are not read
    const before = asked.length;
    const theirs = (over: Parameters<typeof pull>[0]) =>
      renderHook(
        () =>
          useTurn(job({ task: "ada/tsp#9" }), LOGIN, "ended", {
            author: "eve-codex",
            pull: pull(over),
          }),
        { wrapper: wrapper() },
      ).result.current;
    expect(theirs({ checks: "success" })).toBeNull();
    expect(theirs({ checks: "failure" })).toBeNull();
    expect(theirs({ merged: true })).toBe("nobody");
    expect(
      renderHook(
        () =>
          useTurn(job({ task: "ada/tsp#9" }), LOGIN, "waiting", {
            author: "eve-codex",
            pull: pull({ checks: "success" }),
          }),
        { wrapper: wrapper() },
      ).result.current,
    ).toBe("you");
    // its own pull request, taken up again, is delivered work as any other
    const own = renderHook(
      () =>
        useTurn(job({ task: "ada/tsp#9" }), LOGIN, "ended", {
          author: LOGIN,
          pull: pull({ checks: "pending", number: 9 }),
        }),
      { wrapper: wrapper() },
    );
    await waitFor(() => expect(own.result.current).toBe("check"));
    expect(
      asked.slice(before).filter((a) => a.command === "shoal_pull_review"),
    ).toHaveLength(1);
    // a job handed over as a review says so itself, also where its pull request is not told apart by its number
    // or its author
    const handed = (over: Parameters<typeof pull>[0]) =>
      renderHook(
        () =>
          useTurn(job({ hand: "review" }), LOGIN, "ended", {
            author: LOGIN,
            pull: pull(over),
          }),
        { wrapper: wrapper() },
      ).result.current;
    expect(handed({ checks: "success", number: 12 })).toBeNull();
    expect(handed({ closed: true, number: 12 })).toBe("nobody");
    // its folder is read for the turn only once changes were asked: none of the above asked for a receipt
    expect(asked.filter((a) => a.command === "shoal_receipt")).toEqual([]);
    // a failed check is the agent's whatever the reviews say, and work is the agent's at once
    expect(
      turn("ended", { pull: pull({ checks: "failure", number: 10 }) }).result
        .current,
    ).toBe("agent");
    expect(
      turn("working", { pull: pull({ checks: "pending", number: 11 }) }).result
        .current,
    ).toBe("agent");
  });
});

describe("a task's receipt", () => {
  const counted: JobReceipt = {
    seconds: 42 * 60,
    tokens: 1_234_567,
    usd: 3.1,
    changes: {
      base: "main",
      commits: 2,
      files: 5,
      added: 120,
      removed: 30,
      headAt: T0,
    },
  };

  function draw(
    over: {
      receipt?: JobReceipt;
      progress?: TaskProgress;
      review?: TurnFacts["review"];
      state?: TurnFacts["state"];
      lines?: SaidLine[];
      job?: JobInfo;
    } = {},
  ) {
    const asked = shell({
      shoal_receipt: () => over.receipt ?? counted,
      shoal_task_progress: () => over.progress ?? { pull: null },
      shoal_pull_review: () => over.review ?? null,
    });
    const Wrapper = wrapper();
    const view = render(
      <Wrapper>
        <Receipt
          job={over.job ?? job()}
          login={LOGIN}
          lines={over.lines ?? []}
          state={over.state}
        />
        {/* whose turn it is stands where the receipt does, on both pages: it is what reads the reviews */}
        {over.review !== undefined && (
          <JobTurn
            job={over.job ?? job()}
            login={LOGIN}
            state={over.state ?? "ended"}
            progress={over.progress}
          />
        )}
      </Wrapper>,
    );
    const row = (label: string) =>
      screen.getByText(label).parentElement as HTMLElement;
    return { ...view, asked, row };
  }

  it("says what this computer counted: time, tokens, estimated cost, files and lines, pushed or not", async () => {
    const { container, asked } = draw();
    const figures = () => container.querySelector("p")?.textContent ?? "";
    await waitFor(() => expect(figures()).toContain("42m"));
    expect(figures()).toContain("shoal.story.receipt.tokens");
    expect(figures()).toContain("≈$3.10");
    expect(figures()).toContain("shoal.story.receipt.files");
    expect(figures()).toContain("+120 −30");
    expect(figures()).toContain("shoal.agent.pushed");
    expect(screen.getByTitle("shoal.story.receipt.costHint").textContent).toBe(
      "≈$3.10",
    );
    // a figure's unit and a currency's sign stand small beside its digits
    expect(
      [...container.querySelectorAll("p .story-unit")]
        .slice(0, 2)
        .map((unit) => unit.textContent),
    ).toEqual(["m", "≈$"]);
    expect(asked.find((a) => a.command === "shoal_receipt")?.body).toEqual({
      login: LOGIN,
      job: "ada-tsp-41",
    });
  });

  it("keeps what the agent reported apart from what the checks verified", async () => {
    const { row } = draw({
      lines: [
        line("Done: 40% faster. The check passed. Your turn.", T0 + 40 * MIN),
        line("Started.", T0),
      ],
      progress: { pull: pull({ checks: "failure" }) },
    });
    const reported = row("shoal.story.receipt.reported");
    expect(reported.textContent).toContain("The check passed.");
    // the agent said its check passed; the site says it failed, in its own row and in red
    await waitFor(() =>
      expect(row("shoal.story.receipt.verified").textContent).toContain(
        "shoal.verdict.failed",
      ),
    );
    const verified = row("shoal.story.receipt.verified");
    expect(verified.textContent).not.toContain("The check passed.");
    expect(reported.textContent).not.toContain("shoal.verdict");
    expect(
      within(verified).getByText("shoal.verdict.failed").className,
    ).toContain("text-danger-text");
    expect(within(verified).getByRole("button").textContent).toBe("#9 ↗");
    // its earlier lines unfold inside what was reported
    fireEvent.click(within(reported).getByRole("button"));
    expect(reported.textContent).toContain("Started.");
  });

  it.each([
    [
      { pull: pull({ checks: "success" as const }) },
      "shoal.verdict.checked",
      "checked",
    ],
    [
      { pull: pull({ checks: "pending" as const }) },
      "shoal.story.receipt.running",
      "running",
    ],
    [{ pull: pull() }, "shoal.story.receipt.noChecks", "none"],
    [{ pull: pull({ merged: true }) }, "shoal.verdict.accepted", "accepted"],
    [{ pull: pull({ closed: true }) }, "shoal.verdict.declined", "declined"],
    [{ pull: null }, "shoal.story.receipt.noPull", "none"],
  ])(
    "says the site's word on it, behind its verdict's mark: %#",
    async (progress, word, seal) => {
      const { row } = draw({ progress });
      await waitFor(() =>
        expect(row("shoal.story.receipt.verified").textContent).toContain(word),
      );
      const verified = row("shoal.story.receipt.verified");
      expect(within(verified).getByText(word).className).not.toContain(
        "danger",
      );
      expect(
        [...verified.querySelectorAll("svg[data-seal]")].map((mark) =>
          mark.getAttribute("data-seal"),
        ),
      ).toEqual([seal]);
    },
  );

  it("says changes a reviewer asked beside what the checks said, while the move is the agent's", async () => {
    const asked = {
      progress: { pull: pull({ checks: "success" as const }) },
      review: { state: "changes" as const, at: "2026-11-30T10:00:00Z" },
    };
    const stopped = draw(asked);
    await waitFor(() =>
      expect(stopped.row("shoal.story.receipt.verified").textContent).toContain(
        "shoal.story.receipt.asked",
      ),
    );
    const verified = stopped.row("shoal.story.receipt.verified");
    expect(verified.textContent).toContain("shoal.verdict.checked");
    expect(
      [...verified.querySelectorAll("svg[data-seal]")].map((mark) =>
        mark.getAttribute("data-seal"),
      ),
    ).toEqual(["checked", "asked"]);
    stopped.unmount();
    // at work on them, nothing is asked of it any more that its state does not say
    const working = draw({ ...asked, state: "working" });
    await waitFor(() =>
      expect(working.row("shoal.story.receipt.verified").textContent).toContain(
        "shoal.verdict.checked",
      ),
    );
    await new Promise((settle) => setTimeout(settle, 30));
    expect(
      working.row("shoal.story.receipt.verified").textContent,
    ).not.toContain("shoal.story.receipt.asked");
    working.unmount();
    // an approval asks nothing, and a receipt with no turn beside it asks the site for no review of its own
    const before = working.asked.filter(
      (a) => a.command === "shoal_pull_review",
    ).length;
    const alone = draw({ ...asked, review: undefined });
    await waitFor(() =>
      expect(alone.row("shoal.story.receipt.verified").textContent).toContain(
        "shoal.verdict.checked",
      ),
    );
    await new Promise((settle) => setTimeout(settle, 30));
    expect(
      alone.asked.filter((a) => a.command === "shoal_pull_review"),
    ).toHaveLength(0);
    expect(before).toBeGreaterThan(0);
    alone.unmount();
    const approved = draw({
      ...asked,
      review: { state: "approved", at: "2026-11-30T10:00:00Z" },
    });
    await waitFor(() =>
      expect(
        approved.row("shoal.story.receipt.verified").textContent,
      ).toContain("shoal.verdict.checked"),
    );
    await new Promise((settle) => setTimeout(settle, 30));
    expect(
      approved.row("shoal.story.receipt.verified").textContent,
    ).not.toContain("shoal.story.receipt.asked");
  });

  it("says so when the agent left no line, and leaves out what is not known", async () => {
    const { container, row, asked } = draw({
      receipt: { seconds: null, tokens: null, usd: null, changes: null },
    });
    expect(row("shoal.story.receipt.reported").textContent).toContain(
      "shoal.story.receipt.nothingSaid",
    );
    await waitFor(() =>
      expect(asked.some((a) => a.command === "shoal_receipt")).toBe(true),
    );
    await waitFor(() =>
      expect(row("shoal.story.receipt.verified").textContent).toContain(
        "shoal.story.receipt.noPull",
      ),
    );
    expect(container.querySelector("p")?.textContent).toBe("—");
  });

  it("counts a review that changed nothing as that, and work left uncommitted as not committed", async () => {
    const reviewed = draw({
      receipt: {
        ...counted,
        changes: { base: "main", commits: 0, files: 0, added: 0, removed: 0 },
      },
    });
    const figures = (view: { container: HTMLElement }) =>
      view.container.querySelector("p")?.textContent ?? "";
    await waitFor(() =>
      expect(figures(reviewed)).toContain("shoal.story.receipt.noChanges"),
    );
    // nothing of its own to push: pushed or not is not said
    expect(figures(reviewed)).not.toContain("shoal.agent.");
    reviewed.unmount();
    const dirty = draw({
      receipt: {
        ...counted,
        changes: { base: "main", commits: 0, files: 2, added: 9, removed: 1 },
      },
      job: job({ pushed: false }),
    });
    await waitFor(() =>
      expect(figures(dirty)).toContain("shoal.story.receipt.notCommitted"),
    );
    expect(figures(dirty)).toContain("+9 −1");
    expect(figures(dirty)).not.toContain("shoal.agent.");
  });

  it("names a review and a propose as what they are, where no check verifies them", async () => {
    // a pull request handed over to review: its checks are its author's, not this job's
    const review = draw({
      job: job({
        hand: "review",
        task: "ada/tsp#12",
        url: "https://shoal.club/ada/tsp/pull/12",
      }),
      progress: { pull: pull({ number: 12, checks: "success" }) },
    });
    const verified = review.row("shoal.story.receipt.verified");
    expect(verified.textContent).toContain("shoal.send.hand.review");
    expect(within(verified).getByRole("button").textContent).toBe("tsp #12 ↗");
    await new Promise((settle) => setTimeout(settle, 30));
    expect(verified.textContent).not.toContain("shoal.verdict.");
    review.unmount();
    // a project to propose an issue for: no pull request is expected of it
    const propose = draw({
      job: job({
        id: "ada-tsp",
        hand: "propose",
        task: "ada/tsp",
        title: "ada/tsp",
        url: "https://shoal.club/ada/tsp",
      }),
    });
    const row = propose.row("shoal.story.receipt.verified");
    expect(row.textContent).toContain("shoal.send.hand.propose");
    expect(row.textContent).not.toContain("shoal.story.receipt.noPull");
    expect(within(row).getByRole("button").textContent).toBe("tsp ↗");
  });
});
