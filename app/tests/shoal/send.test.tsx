import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FitsNow, groupTasks, rankTasks } from "@/shoal/SendJob";
import {
  requestSend,
  setPairingOpen,
  takePendingSend,
  usePendingSend,
} from "@/shoal/link";
import type { ShoalTask } from "@/lib/api/shoal";
import { toast } from "@/lib/toast";
import { server } from "../msw/server";
import { fakeShoal, SIGNED_IN, SITE } from "../msw/shoal";
import { createTestQueryClient } from "../utils/testQueryClient";

vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
// whether starting on a client now would use what the person keeps for themselves, as the quota rule says
const keep = vi.hoisted(() => ({ eaten: [] as string[] }));
vi.mock("@/shoal/agents", async (original) => ({
  ...(await original<typeof import("@/shoal/agents")>()),
  eatsIntoKeep: (app: string) => keep.eaten.includes(app),
}));
// the sheet is the same on every system but Windows, where Claude Code's sandbox does not run: these tests run as on
// macOS whatever system runs them, unless one says otherwise
const platform = vi.hoisted(() => ({ windows: false }));
vi.mock("@/lib/platform", async (original) => ({
  ...(await original<typeof import("@/lib/platform")>()),
  isWindows: () => platform.windows,
}));

const TAURI = "http://tauri.local";

const task = (n: number, over: Partial<ShoalTask> = {}): ShoalTask => ({
  repository: "ada/tsp-heuristics",
  number: n,
  title: `task ${n}`,
  standing: "free",
  size: "m",
  working: 0,
  htmlUrl: `https://shoal.club/ada/tsp-heuristics/issues/${n}`,
  ...over,
});

describe("rankTasks", () => {
  it("puts the ones nobody holds first, then the small ones, then the least crowded, and keeps three", () => {
    const ranked = rankTasks([
      task(1, { standing: "held", working: 2, size: "s" }),
      task(2, { size: "l" }),
      task(3, { size: "s" }),
      task(4, { standing: "review" }),
      task(5, { standing: "held", working: 1, size: "s" }),
    ]);
    expect(ranked.map((t) => t.number)).toEqual([3, 2, 5]);
  });
});

describe("groupTasks", () => {
  const hydro = { login: "hydro-lab", role: "admin" };
  const vortex = { login: "vortex", role: "member" };
  const at = (repository: string, n: number) => task(n, { repository });

  it("puts each space's tasks first, in the site's order of spaces, then the public ones", () => {
    const groups = groupTasks(
      [
        at("ada/tsp-heuristics", 1),
        at("vortex/rings", 2),
        at("hydro-lab/flood", 3),
        at("hydro-lab-two/x", 4),
      ],
      [hydro, vortex],
    );
    expect(
      groups.map((g) => [g.space?.login ?? null, g.tasks.map((t) => t.number)]),
    ).toEqual([
      ["hydro-lab", [3]],
      ["vortex", [2]],
      [null, [1, 4]],
    ]);
  });

  it("leaves out a group with no task, and is one public group without spaces", () => {
    const tasks = [at("ada/tsp-heuristics", 1), at("ada/tsp-heuristics", 2)];
    expect(groupTasks(tasks, [hydro]).map((g) => g.space)).toEqual([null]);
    expect(groupTasks(tasks, [])).toEqual([{ space: null, tasks }]);
  });
});

describe("the task list with a team space", () => {
  it("heads each group with its name and marks a task only the space can see", async () => {
    server.use(
      http.post(`${TAURI}/shoal_link`, () =>
        HttpResponse.json({
          site: "https://shoal.club",
          device: "mbp",
          operator: "ada",
          agents: [],
        }),
      ),
      http.post(`${TAURI}/shoal_tasks`, () =>
        HttpResponse.json([
          task(1),
          task(2, { repository: "hydro-lab/flood", private: true }),
          task(3, { repository: "hydro-lab/vortex", private: false }),
        ]),
      ),
      http.post(`${TAURI}/shoal_spaces`, () =>
        HttpResponse.json([{ login: "hydro-lab", role: "admin" }]),
      ),
    );
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <FitsNow spare={null} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("hydro-lab")).toBeInTheDocument();
    expect(screen.getByText("shoal.send.public")).toBeInTheDocument();
    expect(screen.getAllByText("shoal.send.onlySpace")).toHaveLength(1);
  });
});

describe("a task sent from its page on the site", () => {
  const agent = {
    login: "bo-claude",
    app: "claude",
    client: "Claude Code",
    kit: "claude-code",
    workspace: "/Users/ada/Shoal" as string | null,
    key: true,
  };
  const codex = {
    ...agent,
    login: "bo-codex",
    app: "codex",
    client: "Codex",
    kit: "codex",
  };
  const serve = (
    asked: unknown[],
    over: Partial<typeof agent> = {},
    more: (typeof agent)[] = [],
  ) =>
    server.use(
      http.post(`${TAURI}/shoal_link`, () =>
        HttpResponse.json({
          site: "https://shoal.club",
          device: "mbp",
          operator: "bo",
          agents: [{ ...agent, ...over }, ...more],
        }),
      ),
      http.post(`${TAURI}/shoal_tasks`, () => HttpResponse.json([])),
      http.post(`${TAURI}/shoal_spaces`, () => HttpResponse.json([])),
      http.post(`${TAURI}/shoal_workspaces`, () => HttpResponse.json([])),
      // the folder as the backend names it (jobs::next_job_id)
      http.post(`${TAURI}/shoal_job_folder`, () =>
        HttpResponse.json("ada-tsp-heuristics-41"),
      ),
      http.post(`${TAURI}/shoal_task`, async ({ request }) => {
        const asking = (await request.json()) as { number: number };
        asked.push(asking);
        return HttpResponse.json(
          task(asking.number, {
            title:
              asking.number === 41 ? "Check ORCID iDs" : "Clean a glossary",
          }),
        );
      }),
    );
  const send = (number = 41, site = "https://shoal.club") =>
    requestSend({ site, repository: "ada/tsp-heuristics", number });
  const page = () =>
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <FitsNow spare={null} />
      </QueryClientProvider>,
    );

  afterEach(() => {
    takePendingSend();
    vi.clearAllMocks();
    platform.windows = false;
  });

  it("on Windows says that Claude Code's sandbox does not run there, and offers none", async () => {
    platform.windows = true;
    serve([]);
    page();
    act(() => {
      void send(41);
    });
    expect(
      await screen.findByText("shoal.send.sandboxWindows"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
    // Claude Code's folder is trusted by the workbench: nothing is said about trust
    expect(screen.queryByText("shoal.send.copilotTrust")).toBeNull();
  });

  it("for a Copilot CLI agent says that Copilot asks to trust the task's folder itself", async () => {
    serve([], {
      login: "bo-copilot",
      app: "copilot",
      client: "Copilot CLI",
      kit: "copilot",
    });
    page();
    act(() => {
      void send(41);
    });
    expect(
      await screen.findByText("shoal.send.copilotTrust"),
    ).toBeInTheDocument();
  });

  it("opens its confirmation sheet, reading the issue the list did not bring", async () => {
    const asked: unknown[] = [];
    serve(asked);
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <FitsNow spare={null} />
      </QueryClientProvider>,
    );
    act(() => {
      void send();
    });
    expect(await screen.findByText("shoal.send.title")).toBeInTheDocument();
    expect(asked).toEqual([
      { repository: "ada/tsp-heuristics", number: 41, hand: "take" },
    ]);
    // which of the site's three hand-overs it is, in the site's words
    expect(screen.getByText("shoal.send.hand.take")).toBeInTheDocument();
    // where it will run: the folder the backend names, not a guess made here
    expect(
      await screen.findByText("~/Shoal/ada-tsp-heuristics-41"),
    ).toBeInTheDocument();
  });

  /** A task sent with its link, which the sheet has the command check (`shoal open-url --print`) */
  const sendLink = (client?: string) => {
    const url = `shoal://v1/run?site=https://shoal.club&task=ada/tsp-heuristics%2341${client ? `&client=${client}` : ""}`;
    void requestSend({
      site: "https://shoal.club",
      repository: "ada/tsp-heuristics",
      number: 41,
      client: client ?? null,
      url,
    });
    return url;
  };

  it("has the command check the link it came with, and starts with the agent the command names", async () => {
    const asked: unknown[] = [];
    const checked: unknown[] = [];
    serve(asked, {}, [codex]);
    server.use(
      http.post(`${TAURI}/shoal_open_url`, async ({ request }) => {
        checked.push(await request.json());
        return HttpResponse.json({
          kind: "take",
          site: "https://shoal.club",
          task: "ada/tsp-heuristics#41",
          repo: "ada/tsp-heuristics",
          issue: 41,
          client: "codex",
          login: "bo-codex",
          folder: "/Users/ada/Shoal/ada-tsp-heuristics-41",
          page: "https://shoal.club/ada/tsp-heuristics/issues/41",
        });
      }),
    );
    page();
    let url = "";
    act(() => {
      url = sendLink("codex");
    });
    expect(await screen.findByText("shoal.send.title")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: /bo-codex/ })).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
    expect(checked).toEqual([{ link: url }]);
    expect(
      screen.getByText("shoal.send.start").closest("button"),
    ).toBeEnabled();
  });

  it("a link the command does not take says why in its words, and cannot be started", async () => {
    const asked: unknown[] = [];
    serve(asked);
    server.use(
      http.post(
        `${TAURI}/shoal_open_url`,
        () =>
          new HttpResponse("No client cursor here.", {
            status: 500,
          }),
      ),
    );
    page();
    act(() => {
      sendLink();
    });
    expect(
      await screen.findByText("No client cursor here."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("shoal.send.start").closest("button"),
    ).toBeDisabled();
  });

  it("is let go of only once the page took it, so a window closed before reads it again", async () => {
    const asked: unknown[] = [];
    serve(asked);
    let taken = false;
    const sent = send().then(() => {
      taken = true;
    });
    await new Promise((settle) => setTimeout(settle, 20));
    expect(taken).toBe(false);
    page();
    expect(await screen.findByText("shoal.send.title")).toBeInTheDocument();
    await sent;
    expect(taken).toBe(true);
  });

  it("opens nothing for a task on another site, and says why", async () => {
    const asked: unknown[] = [];
    serve(asked);
    page();
    act(() => {
      void send(41, "https://elsewhere.example");
    });
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "shoal.send.otherSite",
        expect.objectContaining({ duration: Infinity }),
      ),
    );
    expect(screen.queryByText("shoal.send.title")).toBeNull();
    expect(asked).toEqual([]);
  });

  it("says why with a message that stays until closed", async () => {
    const asked: unknown[] = [];
    serve(asked);
    server.use(
      http.post(`${TAURI}/shoal_task`, () =>
        HttpResponse.json("shoal.errors.isClosed {}", { status: 500 }),
      ),
    );
    page();
    act(() => {
      void send();
    });
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ duration: Infinity, closeButton: true }),
      ),
    );
  });

  it("waits while no agent has a workspace, and is not dropped", async () => {
    const asked: unknown[] = [];
    serve(asked, { workspace: null });
    page();
    act(() => {
      void send();
    });
    await new Promise((settle) => setTimeout(settle, 50));
    expect(screen.queryByText("shoal.send.title")).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
    expect(takePendingSend()).toMatchObject({ number: 41 });
  });

  it("sent before this computer was connected, opens once the pairing dialog has closed", async () => {
    const asked: unknown[] = [];
    serve(asked);
    const waiting = renderHook(() => usePendingSend());
    act(() => {
      void send();
    });
    expect(waiting.result.current).toMatchObject({ number: 41 });
    // connected meanwhile; the pairing dialog still shows its last page
    act(() => setPairingOpen(true));
    page();
    await new Promise((settle) => setTimeout(settle, 50));
    expect(screen.queryByText("shoal.send.title")).toBeNull();
    expect(waiting.result.current).toMatchObject({ number: 41 });
    act(() => setPairingOpen(false));
    expect(await screen.findByText("shoal.send.title")).toBeInTheDocument();
    expect(waiting.result.current).toBeNull();
  });

  it("gives a task sent while another starts its own sheet, which the first one's start leaves open", async () => {
    const asked: unknown[] = [];
    serve(asked);
    let started: (() => void) | null = null;
    const startedWith: unknown[] = [];
    const launched: unknown[] = [];
    server.use(
      http.post(`${TAURI}/shoal_start_job`, async ({ request }) => {
        startedWith.push(await request.json());
        await new Promise<void>((go) => (started = go));
        return HttpResponse.json({ id: "ada-tsp-heuristics-41" });
      }),
      // the client starts in a terminal in the app, not in another one
      http.post(`${TAURI}/shoal_launch_in_app`, async ({ request }) => {
        launched.push(await request.json());
        return HttpResponse.json({
          id: "t1",
          app: "claude",
          title: "bo-claude",
          startedAt: 1,
        });
      }),
    );
    page();
    act(() => {
      void send(41);
    });
    // an hour at most, in the client's own sandbox: kept with the job, so every start of it has them
    fireEvent.click(await screen.findByRole("radio", { name: /^1h/ }));
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(await screen.findByText("shoal.send.start"));
    await waitFor(() => expect(started).not.toBeNull());
    act(() => {
      void send(42);
    });
    expect(
      await screen.findByText("ada/tsp-heuristics #42 · Clean a glossary"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("shoal.send.start").closest("button"),
    ).toBeEnabled();
    await act(async () => started?.());
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("shoal.send.started"),
    );
    expect(startedWith).toMatchObject([
      { login: "bo-claude", budgetMinutes: 60, sandbox: true },
    ]);
    // the launch names the job alone: a start from the agent page says the same, and gets the same
    expect(launched).toMatchObject([
      { login: "bo-claude", job: "ada-tsp-heuristics-41" },
    ]);
    expect(launched[0]).not.toHaveProperty("sandbox");
    expect(launched[0]).not.toHaveProperty("budgetMinutes");
    expect(
      screen.getByText("ada/tsp-heuristics #42 · Clean a glossary"),
    ).toBeInTheDocument();
  });

  /** What the sheet asked the shell to start, and the folder it asked about */
  const starts = (id: string) => {
    const seen = { started: [] as unknown[], folders: [] as unknown[] };
    server.use(
      http.post(`${TAURI}/shoal_job_folder`, async ({ request }) => {
        seen.folders.push(await request.json());
        return HttpResponse.json(id);
      }),
      http.post(`${TAURI}/shoal_start_job`, async ({ request }) => {
        seen.started.push(await request.json());
        return HttpResponse.json({ id });
      }),
      http.post(`${TAURI}/shoal_launch_in_app`, () =>
        HttpResponse.json({
          id: "t1",
          app: "claude",
          title: "bo-claude",
          startedAt: 1,
        }),
      ),
    );
    return seen;
  };

  it("says a pull request to review as the site does, shows the words that came with it, and starts it with both", async () => {
    const asked: unknown[] = [];
    serve(asked);
    const seen = starts("ada-tsp-heuristics-12");
    // no budget and no sandbox remembered from a start before
    localStorage.clear();
    page();
    act(() => {
      void requestSend({
        site: "https://shoal.club",
        repository: "ada/tsp-heuristics",
        number: 12,
        hand: "review",
        say: "reproduce the 10k run first",
      });
    });
    expect(
      await screen.findByText("shoal.send.hand.review"),
    ).toBeInTheDocument();
    expect(screen.getByText("shoal.send.does.review")).toBeInTheDocument();
    // read as a pull request, not as an issue to take
    expect(asked).toEqual([
      { repository: "ada/tsp-heuristics", number: 12, hand: "review" },
    ]);
    // the same box as beside the hand-over on the site, holding what was written there
    const own = screen.getByLabelText("shoal.send.own");
    expect(own).toHaveValue("reproduce the 10k run first");
    expect(own).toHaveAttribute("maxlength", "600");
    fireEvent.change(own, {
      target: { value: "reproduce the 10k run first, then tell me" },
    });
    // it starts like a taken task: with the time budget and the sandbox the sheet offers
    fireEvent.click(screen.getByRole("radio", { name: /^30m/ }));
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByText("shoal.send.start"));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("shoal.send.started"),
    );
    expect(seen.started).toMatchObject([
      {
        login: "bo-claude",
        task: { repository: "ada/tsp-heuristics", number: 12 },
        hand: "review",
        say: "reproduce the 10k run first, then tell me",
        budgetMinutes: 30,
        sandbox: true,
      },
    ]);
    expect(seen.folders).toMatchObject([{ hand: "review" }]);
  });

  it("hands over a project to propose an issue for: no issue is read, and the project alone names it", async () => {
    const asked: unknown[] = [];
    serve(asked);
    const seen = starts("ada-tsp-heuristics");
    page();
    act(() => {
      void requestSend({
        site: "https://shoal.club",
        repository: "ada/tsp-heuristics",
        number: null,
        hand: "propose",
        say: null,
      });
    });
    expect(
      await screen.findByText("shoal.send.hand.propose"),
    ).toBeInTheDocument();
    expect(screen.getByText("shoal.send.does.propose")).toBeInTheDocument();
    expect(screen.getByText("ada/tsp-heuristics")).toBeInTheDocument();
    expect(
      await screen.findByText("~/Shoal/ada-tsp-heuristics"),
    ).toBeInTheDocument();
    expect(asked).toEqual([]);
    expect(screen.getByLabelText("shoal.send.own")).toHaveValue("");
    fireEvent.click(screen.getByText("shoal.send.start"));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("shoal.send.started"),
    );
    expect(seen.started).toMatchObject([
      {
        task: { repository: "ada/tsp-heuristics", number: 0 },
        hand: "propose",
        say: null,
      },
    ]);
  });

  it("takes a sentence of your own for a task picked in the app, as typed without the spaces around it", async () => {
    const asked: unknown[] = [];
    serve(asked);
    server.use(
      http.post(`${TAURI}/shoal_tasks`, () => HttpResponse.json([task(41)])),
    );
    const seen = starts("ada-tsp-heuristics-41");
    page();
    fireEvent.click(await screen.findByText("shoal.send.to"));
    fireEvent.change(await screen.findByLabelText("shoal.send.own"), {
      target: { value: "  do not change anything yet: tell me first\n" },
    });
    fireEvent.click(screen.getByText("shoal.send.start"));
    await waitFor(() => expect(seen.started).toHaveLength(1));
    expect(seen.started).toMatchObject([
      { hand: "take", say: "do not change anything yet: tell me first" },
    ]);
    // the list brought the task: its issue was not read again
    expect(asked).toEqual([]);
  });

  it("asks before a start that would use what you keep for yourself, and starts on the second press", async () => {
    const asked: unknown[] = [];
    serve(asked, {}, [codex]);
    const seen = starts("ada-tsp-heuristics-41");
    keep.eaten = ["claude"];
    try {
      page();
      act(() => {
        void send();
      });
      fireEvent.click(await screen.findByText("shoal.send.start"));
      expect(
        await screen.findByText("shoal.send.intoKeep"),
      ).toBeInTheDocument();
      expect(seen.started).toEqual([]);
      // another agent's client has its own plan: asked of that one afresh
      fireEvent.click(screen.getByRole("radio", { name: /bo-codex/ }));
      expect(screen.queryByText("shoal.send.intoKeep")).toBeNull();
      fireEvent.click(screen.getByRole("radio", { name: /bo-claude/ }));
      fireEvent.click(screen.getByText("shoal.send.start"));
      fireEvent.click(await screen.findByText("shoal.send.startAnyway"));
      await waitFor(() => expect(seen.started).toHaveLength(1));
      expect(seen.started).toMatchObject([{ login: "bo-claude" }]);
    } finally {
      keep.eaten = [];
    }
  });
});

describe("a hand-over checked by the stand-in command", () => {
  const link = (more: string) =>
    `shoal://v1/send?site=${encodeURIComponent(SITE)}&repo=ada/tsp-heuristics${more}`;
  const sheet = () =>
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <FitsNow spare={null} />
      </QueryClientProvider>,
    );
  const others = () =>
    server.use(
      http.post(`${TAURI}/shoal_tasks`, () => HttpResponse.json([])),
      http.post(`${TAURI}/shoal_spaces`, () => HttpResponse.json([])),
      http.post(`${TAURI}/shoal_workspaces`, () => HttpResponse.json([])),
      http.post(`${TAURI}/shoal_job_folder`, () =>
        HttpResponse.json("ada-tsp-heuristics"),
      ),
    );

  afterEach(() => {
    takePendingSend();
    vi.clearAllMocks();
  });

  it("is checked whole, with its kind and words, and starts on the agent the command names", async () => {
    const shoal = fakeShoal(SIGNED_IN);
    others();
    sheet();
    const url = link("&kind=propose&say=look%20at%20the%20scorer&client=codex");
    act(() => {
      void requestSend({
        site: SITE,
        repository: "ada/tsp-heuristics",
        number: null,
        client: "codex",
        url,
        hand: "propose",
        say: "look at the scorer",
      });
    });
    expect(
      await screen.findByText("shoal.send.hand.propose"),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: /bo-codex/ })).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
    expect(shoal.calls).toContainEqual(["shoal_open_url", { link: url }]);
    expect(screen.getByLabelText("shoal.send.own")).toHaveValue(
      "look at the scorer",
    );
    expect(
      screen.getByText("shoal.send.start").closest("button"),
    ).toBeEnabled();
  });

  it("from another site than this computer's is refused in the command's words", async () => {
    // the page lets it through only when the shell's site matches; the command reads its own files
    const shoal = fakeShoal({ ...SIGNED_IN, site: "https://dev.shoal.club" });
    server.use(
      http.post(`${TAURI}/shoal_link`, () =>
        HttpResponse.json({ ...shoal.link(), site: SITE }),
      ),
    );
    others();
    sheet();
    act(() => {
      void requestSend({
        site: SITE,
        repository: "ada/tsp-heuristics",
        number: null,
        url: link("&kind=propose"),
        hand: "propose",
      });
    });
    expect(
      await screen.findByText(
        "That link is from https://shoal.club; this computer is signed in to https://dev.shoal.club.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("shoal.send.start").closest("button"),
    ).toBeDisabled();
  });
});
