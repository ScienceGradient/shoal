import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shoalApi } from "@/lib/api/shoal";
import type {
  JobInfo,
  SaidLine,
  SessionNow,
  TaskProgress,
  TerminalInfo,
} from "@/lib/api/shoal";
import { AgentPage } from "@/shoal/AgentPage";
import { NowPage } from "@/shoal/NowPage";
import { writePref } from "@/shoal/prefs";
import { SessionPage } from "@/shoal/SessionPage";
import { selectTerminal, terminalsKey } from "@/shoal/terminal";
import { server } from "../msw/server";
import { createTestQueryClient } from "../utils/testQueryClient";

// the terminal's own screen is not this page's to test
vi.mock("@/shoal/TerminalView", () => ({ TerminalView: () => null }));

const TAURI = "http://tauri.local";
const LOGIN = "bo-claude";
const NOW = Date.now();
const MIN = 60_000;

const job = (over: Partial<JobInfo> = {}): JobInfo => ({
  id: "ada-tsp-41",
  title: "ada/tsp #41: 2-opt times out",
  task: "ada/tsp#41",
  url: "https://shoal.club/ada/tsp/issues/41",
  branch: "bo-claude/41-2-opt",
  modified: Math.round(NOW / 1000),
  startedAt: Math.round(NOW / 1000) - 3600,
  pushed: false,
  dir: "/Users/ada/Shoal/ada-tsp-41",
  ...over,
});

const terminal = (over: Partial<TerminalInfo> = {}): TerminalInfo => ({
  id: "t1",
  app: "claude",
  title: LOGIN,
  cwd: "/Users/ada/Shoal/ada-tsp-41",
  startedAt: NOW - 60 * MIN,
  endedAt: null,
  activity: "working",
  activityAt: NOW - 5 * MIN,
  session: "s1",
  source: { kind: "agent", login: LOGIN, job: "ada-tsp-41" },
  tier: "claimed",
  control: "watching",
  ...over,
});

const line = (text: string, at: number, task = "ada/tsp#41"): SaidLine => ({
  text,
  at,
  login: LOGIN,
  task,
  session: "s1",
});

const pull = (over: Partial<NonNullable<TaskProgress["pull"]>> = {}) => ({
  number: 9,
  htmlUrl: "https://shoal.club/ada/tsp/pull/9",
  merged: false,
  closed: false,
  checks: null,
  ...over,
});

interface World {
  terminals?: TerminalInfo[];
  jobs?: JobInfo[];
  said?: SaidLine[];
  progress?: TaskProgress;
  review?: { state: "approved" | "changes"; at?: string } | null;
  marks?: SessionNow[];
}

/** The shell as these pages ask it; what each command was asked with is kept */
function shell(world: World) {
  const asked: { command: string; body: any }[] = [];
  const answers: Record<string, unknown> = {
    shoal_terminals: world.terminals ?? [],
    shoal_link: {
      site: "https://shoal.club",
      device: "mbp",
      operator: "bo",
      agents: [
        {
          login: LOGIN,
          app: "claude",
          client: "Claude Code",
          kit: "claude-code",
          workspace: "/Users/ada/Shoal",
          key: true,
        },
      ],
    },
    shoal_workspaces: [
      {
        login: LOGIN,
        dir: "/Users/ada/Shoal",
        exists: true,
        jobs: world.jobs ?? [job()],
        launches: [],
      },
    ],
    shoal_agents_now: [
      {
        login: LOGIN,
        app: "claude",
        state: world.marks?.length ? "working" : "idle",
        sessions: world.marks ?? [],
      },
    ],
    shoal_said: world.said ?? [],
    shoal_task_said: [],
    shoal_task_progress: world.progress ?? { pull: null },
    shoal_pull_review: world.review ?? null,
    shoal_receipt: {
      seconds: 42 * 60,
      tokens: 120_000,
      usd: 1.5,
      changes: { base: "main", commits: 2, files: 3, added: 40, removed: 5 },
    },
    shoal_channels: null,
  };
  server.use(
    ...Object.entries(answers).map(([command, answer]) =>
      http.post(`${TAURI}/${command}`, async ({ request }) => {
        asked.push({ command, body: await request.json() });
        return HttpResponse.json(answer as any);
      }),
    ),
  );
  return asked;
}

function draw(page: JSX.Element, client = createTestQueryClient()) {
  return render(
    <QueryClientProvider client={client}>{page}</QueryClientProvider>,
  );
}

afterEach(() => {
  selectTerminal(null);
  vi.restoreAllMocks();
});

describe("a claimed task's session page", () => {
  const open = (world: World) => {
    const asked = shell(world);
    selectTerminal("t1");
    const client = createTestQueryClient();
    const view = draw(<SessionPage empty={<p>nothing</p>} />, client);
    return { ...view, asked, client };
  };
  const track = () =>
    screen.getByRole("list", { name: "shoal.session.progress" });

  const askToStop = async () => {
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.session.stop" }),
    );
    return screen.findByRole("dialog");
  };

  it("dismisses a stop request when switching sessions and requires a fresh confirmation", async () => {
    const close = vi
      .spyOn(shoalApi, "terminalClose")
      .mockResolvedValue(undefined);
    open({ terminals: [terminal(), terminal({ id: "t2", session: "s2" })] });
    await askToStop();
    act(() => selectTerminal("t2"));
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => selectTerminal("t1"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(close).not.toHaveBeenCalled();

    act(() => selectTerminal("t2"));
    const dialog = await askToStop();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "shoal.session.stop" }),
    );
    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith("t2");
  });

  it("dismisses a stop request when the session ends on its own", async () => {
    const close = vi
      .spyOn(shoalApi, "terminalClose")
      .mockResolvedValue(undefined);
    const { client } = open({ terminals: [terminal()] });
    await askToStop();
    client.setQueryData(terminalsKey, [terminal({ endedAt: NOW })]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      screen.getByRole("button", { name: "shoal.session.resume" }),
    ).toBeVisible();
    expect(close).not.toHaveBeenCalled();
  });

  it("shows what its agent said under the track while it works, and no turn beside a state that says it", async () => {
    open({
      terminals: [terminal()],
      said: [
        line("Halfway: the bound holds.", NOW - 10 * MIN),
        line("It asks for a faster 2-opt.", NOW - 50 * MIN),
        line("Another task's.", NOW - 5 * MIN, "ada/tsp#44"),
      ],
    });
    // the file's first page: its modules load cold, and on a busy machine that alone takes over a second
    const said = await screen.findByRole(
      "list",
      { name: /shoal\.story\.said/ },
      { timeout: 5000 },
    );
    expect(within(said).getAllByRole("listitem")).toHaveLength(1);
    expect(said.textContent).toContain("Halfway: the bound holds.");
    fireEvent.click(within(said).getByRole("button"));
    expect(
      within(said)
        .getAllByRole("listitem")
        .map((li) => li.querySelector("span")?.textContent),
    ).toEqual(["Halfway: the bound holds.", "It asks for a faster 2-opt."]);
    // under the track, above the terminal's panel
    expect(
      track().compareDocumentPosition(said) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // at work: the state says whose turn it is; no receipt before it stops or delivers
    expect(track().textContent).toContain("shoal.session.state.working");
    expect(track().textContent).not.toContain("shoal.story.turn");
    expect(screen.queryByText("shoal.story.receipt.reported")).toBeNull();
  });

  it("says it is your move once it stopped with nothing delivered", async () => {
    open({
      terminals: [terminal({ activity: "done" })],
      said: [line("Stuck: the tests need a key.", NOW - MIN)],
    });
    const turn = await screen.findByText("shoal.story.turn.you");
    expect(track().contains(turn)).toBe(true);
    expect(turn.className).toContain("text-waiting-text");
    expect(track().textContent).toContain("shoal.session.state.idle");
  });

  it("shows the receipt once it ended, with the agent's words as reported and the site's as verified", async () => {
    open({
      terminals: [
        terminal({ endedAt: NOW - MIN, activity: null, endedBy: "person" }),
      ],
      jobs: [job({ pushed: true })],
      said: [
        line("Done: 40% faster. The check passed.", NOW - 2 * MIN),
        line("It asks for a faster 2-opt.", NOW - 50 * MIN),
      ],
      progress: { author: "ada", pull: pull({ checks: "success" }) },
      review: { state: "approved", at: new Date(NOW - MIN).toISOString() },
    });
    const receipt = await screen.findByRole("region", {
      name: "shoal.story.receipt.open",
    });
    const reported = within(receipt).getByText("shoal.story.receipt.reported")
      .parentElement as HTMLElement;
    expect(reported.textContent).toContain("Done: 40% faster.");
    await waitFor(() =>
      expect(
        within(receipt).getByText("shoal.story.receipt.verified").parentElement
          ?.textContent,
      ).toContain("shoal.verdict.checked"),
    );
    await waitFor(() => expect(receipt.textContent).toContain("42m"));
    expect(receipt.textContent).toContain("+40 −5");
    // the lines are said once: inside the receipt, not in a list of their own as well
    expect(
      screen.getAllByRole("list", { name: /shoal\.story\.said/ }),
    ).toHaveLength(1);
    // passed and approved: a maintainer's move, beside the state
    const turn = await screen.findByText("shoal.story.turn.maintainer");
    expect(track().contains(turn)).toBe(true);
  });

  it("shows the receipt of a task that delivered while its session still runs", async () => {
    open({
      terminals: [terminal({ activity: "done" })],
      jobs: [job({ pushed: true })],
      progress: { pull: pull({ checks: "pending" }) },
    });
    const receipt = await screen.findByRole("region", {
      name: "shoal.story.receipt.open",
    });
    await waitFor(() =>
      expect(receipt.textContent).toContain("shoal.story.receipt.running"),
    );
    expect(receipt.textContent).toContain("shoal.story.receipt.nothingSaid");
    expect(await screen.findByText("shoal.story.turn.check")).toBeTruthy();
  });

  it("leaves your own session as it was: no story, no turn, nothing asked of the site", async () => {
    const { asked, container } = open({
      terminals: [
        terminal({
          source: {
            kind: "provider",
            providerId: "p1",
            skipPermissions: false,
          },
          tier: "own",
          control: null,
          cwd: "/Users/ada/code/x",
          activity: "done",
        }),
      ],
      jobs: [],
    });
    await screen.findByText("shoal.session.state.idle");
    expect(container.textContent).not.toContain("shoal.story.");
    expect(
      asked.filter((a) =>
        ["shoal_said", "shoal_task_said", "shoal_receipt"].includes(a.command),
      ),
    ).toEqual([]);
  });
});

describe("Now", () => {
  const now = (world: World) => {
    shell(world);
    // the list, which jsdom's unmeasured room does not choose by itself: a row each, and the picked one's tile
    writePref("shoal-workbench-now-layout", "list");
    return draw(
      <NowPage onOpen={() => {}} onOpenAgent={() => {}} onNew={() => {}} />,
    );
  };
  afterEach(() => writePref("shoal-workbench-now-layout", "auto"));
  // jsdom lays nothing out: the list's "keep the picked row in sight" has nothing to move
  Element.prototype.scrollIntoView ??= () => {};

  it("says whose turn a claimed task is on its row and its tile once it stopped", async () => {
    now({
      terminals: [terminal({ activity: "done" })],
      progress: { pull: null },
    });
    // stopped with nothing delivered: yours, in sand, on the row and on the tile beside it
    await waitFor(() =>
      expect(screen.getAllByText("shoal.story.turn.you")).toHaveLength(2),
    );
    for (const turn of screen.getAllByText("shoal.story.turn.you"))
      expect(turn.className).toContain("text-waiting-text");
  });

  it("says no turn where the state's own word does: at work, and waiting for you", async () => {
    const view = now({
      jobs: [
        job(),
        job({ id: "ada-tsp-42", task: "ada/tsp#42", title: "ada/tsp #42" }),
      ],
      terminals: [
        terminal(),
        terminal({
          id: "t2",
          activity: "waiting",
          session: "s2",
          source: { kind: "agent", login: LOGIN, job: "ada-tsp-42" },
        }),
      ],
      progress: { pull: null },
    });
    await screen.findAllByText("shoal.session.state.working");
    await screen.findAllByText("shoal.session.state.waiting");
    await new Promise((settle) => setTimeout(settle, 50));
    expect(view.container.textContent).not.toContain("shoal.story.turn");
  });
});

describe("an agent's page", () => {
  it("lists a project handed over to propose an issue for with what was said in its folder, and says whose turn a stopped job is", async () => {
    shell({
      jobs: [
        job(),
        job({ id: "ada-tsp-42", task: "ada/tsp#42", title: "ada/tsp #42" }),
        job({
          id: "ada-tsp",
          task: "ada/tsp",
          title: "ada/tsp",
          url: "https://shoal.club/ada/tsp",
          branch: "main",
          hand: "propose",
          dir: "/Users/ada/Shoal/ada-tsp",
        }),
      ],
      // said in the project's folder, by a session that went on to the issue it opened
      said: [
        {
          ...line("Opened #44 for the 3-opt idea.", NOW - MIN, "ada/tsp#44"),
          cwd: "/Users/ada/Shoal/ada-tsp",
        },
      ],
      progress: { pull: null },
      marks: [
        {
          session: "s2",
          state: "working",
          at: NOW - MIN,
          cwd: "/Users/ada/Shoal/ada-tsp-42",
          task: "ada/tsp#42",
        },
      ],
    });
    draw(<AgentPage onOpenSpare={() => {}} />);
    const row = async (title: string) =>
      (await screen.findByText(title)).closest("li") as HTMLElement;

    const proposed = await row("ada/tsp");
    await waitFor(() =>
      expect(proposed.textContent).toContain("Opened #44 for the 3-opt idea."),
    );
    // nothing of it is pushed or delivered: neither is said, and the site is not asked how far it got
    expect(proposed.textContent).not.toContain("shoal.agent.notPushed");
    expect(proposed.textContent).not.toContain("shoal.story.turn");
    expect(within(proposed).getByText("shoal.story.receipt.open")).toBeTruthy();

    // stopped with nothing delivered: yours, in sand, before the button that goes on with it
    const stopped = await row("ada/tsp #41: 2-opt times out");
    const turn = await within(stopped).findByText("shoal.story.turn.you");
    expect(turn.className).toContain("text-waiting-text");
    expect(turn.nextElementSibling?.textContent).toBe("shoal.agent.resume");
    // the one at work says so itself
    const working = await row("ada/tsp #42");
    expect(working.textContent).toContain("shoal.agents.working");
    expect(working.textContent).not.toContain("shoal.story.turn");
  });

  it("shows the last thing said on each job, and a stopped job's receipt under its row", async () => {
    const asked = shell({
      jobs: [
        job({ pushed: true }),
        job({ id: "ada-tsp-42", task: "ada/tsp#42", title: "ada/tsp #42" }),
        job({ id: "ada-tsp-43", task: "ada/tsp#43", title: "ada/tsp #43" }),
        // a job of the earlier app's workspace
        job({
          id: "1103-old",
          task: null,
          title: "An earlier job",
          dir: "/Users/ada/Shoal/mbp_shoal_claude/jobs/1103-old",
        }),
      ],
      said: [
        line("Done: 40% faster. The check passed.", NOW - 5 * MIN),
        line("It asks for a faster 2-opt.", NOW - 50 * MIN),
        line("On it.", NOW - 2 * MIN, "ada/tsp#42"),
      ],
      progress: { pull: pull({ checks: "failure" }) },
      // a session is at work on #42 now
      marks: [
        {
          session: "s2",
          state: "working",
          at: NOW - MIN,
          cwd: "/Users/ada/Shoal/ada-tsp-42",
          task: "ada/tsp#42",
        },
      ],
    });
    draw(<AgentPage onOpenSpare={() => {}} />);
    const row = async (title: string) =>
      (await screen.findByText(title)).closest("li") as HTMLElement;

    const done = await row("ada/tsp #41: 2-opt times out");
    await waitFor(() =>
      expect(done.textContent).toContain("Done: 40% faster. The check passed."),
    );
    // the latest only, with how long ago
    expect(done.textContent).not.toContain("It asks for a faster 2-opt.");
    expect(done.textContent).toContain("usage.minutesAgo");

    // at work and not delivered: its latest line, and no receipt yet
    const working = await row("ada/tsp #42");
    await waitFor(() => expect(working.textContent).toContain("On it."));
    expect(within(working).queryByText("shoal.story.receipt.open")).toBeNull();
    // stopped with nothing said: a receipt all the same; the earlier app's job has none
    const silent = await row("ada/tsp #43");
    expect(within(silent).getByText("shoal.story.receipt.open")).toBeTruthy();
    const earlier = await row("An earlier job");
    expect(within(earlier).queryByText("shoal.story.receipt.open")).toBeNull();

    // the receipt opens under the row, and holds the words the row showed
    expect(asked.some((a) => a.command === "shoal_receipt")).toBe(false);
    const toggle = within(done).getByRole("button", {
      name: "shoal.story.receipt.open",
    });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const receipt = within(done).getByRole("region", {
      name: "shoal.story.receipt.open",
    });
    expect(
      within(receipt).getByText("shoal.story.receipt.reported").parentElement
        ?.textContent,
    ).toContain("Done: 40% faster. The check passed.");
    expect(done.textContent?.split("Done: 40% faster.")).toHaveLength(2);
    await waitFor(() =>
      expect(
        within(receipt).getByText("shoal.story.receipt.verified").parentElement
          ?.textContent,
      ).toContain("shoal.verdict.failed"),
    );
    await waitFor(() => expect(receipt.textContent).toContain("42m"));
    expect(asked.find((a) => a.command === "shoal_receipt")?.body).toEqual({
      login: LOGIN,
      job: "ada-tsp-41",
    });

    // one receipt at a time; closing it brings the row's line back
    fireEvent.click(within(silent).getByText("shoal.story.receipt.open"));
    expect(within(done).queryByRole("region")).toBeNull();
    expect(within(silent).getByRole("region")).toBeTruthy();
    fireEvent.click(within(silent).getByText("shoal.story.receipt.open"));
    expect(screen.queryByRole("region")).toBeNull();
    expect(done.textContent).toContain("Done: 40% faster. The check passed.");
  });
});
