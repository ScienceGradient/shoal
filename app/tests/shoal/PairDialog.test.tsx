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
import { describe, expect, it, vi } from "vitest";
import { PairDialog } from "@/shoal/PairDialog";
import { openPairing } from "@/shoal/link";
import { toast } from "@/lib/toast";
import { server } from "../msw/server";
import { fakeTeam } from "../msw/team";
import { emitTauriEvent } from "../msw/tauriMocks";
import {
  APPROVE,
  CODE,
  fakeShoal,
  kitAgent,
  NOBODY,
  SIGNED_IN,
} from "../msw/shoal";
import { createTestQueryClient } from "../utils/testQueryClient";

vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const TAURI = "http://tauri.local";
/** The dialog asks the command every two seconds while a sign-in waits */
const NEXT_LOOK = { timeout: 4000 };

/** The dialog over a stand-in command, opened as every page opens it */
function show(...args: Parameters<typeof fakeShoal>) {
  const shoal = fakeShoal(...args);
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <PairDialog />
    </QueryClientProvider>,
  );
  act(() => openPairing());
  return shoal;
}

const chip = (name: string) => screen.getByRole("button", { name });

/** nodejs.org's build for a Mac on Apple silicon, as it listed it on 2026-11-30 */
const BUILD = {
  version: "22.23.5",
  file: "node-v22.23.5-darwin-arm64.tar.gz",
  url: "https://nodejs.org/dist/v22.23.5/node-v22.23.5-darwin-arm64.tar.gz",
  sha256: "e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d",
  size: 50_004_868,
};

/** What the shell reads of `~/.shoal-workbench/shoal.json` on a computer the earlier app connected */
const EARLIER = {
  operator: "bo",
  agents: [
    { client: "claude-code", login: "bo-claude" },
    { client: "codex", login: "bo-codex" },
  ],
};
const connect = () =>
  fireEvent.click(screen.getByRole("button", { name: "shoal.pair.start" }));

describe("PairDialog", () => {
  it("not signed in as its person, the app signs in first: that is the one approval, and the agents need none", async () => {
    const shoal = show();
    const team = fakeTeam({ login: null });
    await screen.findByRole("button", { name: "Claude Code" });
    connect();
    // the person's own sign-in comes first: its code, its page opened
    expect(await screen.findByText("WXYZ-1234")).toBeInTheDocument();
    expect(screen.getByText("shoal.pair.personTitle")).toBeInTheDocument();
    const opened = () => team.sent("open_external").map((a: { url: string }) => a.url);
    await waitFor(() => expect(opened()).toEqual(["https://shoal.example/desktop/WXYZ-1234"]));
    expect(shoal.calls.map(([c]) => c)).not.toContain("shoal_kit_login");
    // approved in the browser: the agents are asked for and approved by the app, with no page of their own
    team.signIn = "approved";
    await waitFor(() => expect(team.sent("shoal_person_approve_agents")).toEqual([{ code: CODE }]), { timeout: 8000 });
    expect(opened()).toEqual(["https://shoal.example/desktop/WXYZ-1234"]);
    shoal.approve();
    expect(await screen.findByText("bo-codex", {}, NEXT_LOOK)).toBeInTheDocument();
  }, 15_000);

  it("signed in as its person already, the app approves the agents itself: no page opens", async () => {
    const shoal = show();
    const team = fakeTeam();
    await screen.findByRole("button", { name: "Claude Code" });
    connect();
    await waitFor(() => expect(team.sent("shoal_person_approve_agents")).toEqual([{ code: CODE }]), NEXT_LOOK);
    expect(team.sent("open_external")).toEqual([]);
    expect(shoal.calls.map(([c]) => c)).toContain("shoal_kit_login");
  }, 10_000);

  it("a named approver approves on the site, not the app", async () => {
    show();
    const team = fakeTeam();
    await screen.findByRole("button", { name: "Claude Code" });
    fireEvent.click(screen.getByRole("button", { name: "shoal.connect.onlyOne" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "bo" } });
    connect();
    await waitFor(() => expect(team.sent("open_external")).toEqual([{ url: APPROVE }]));
    expect(team.sent("shoal_person_approve_agents")).toEqual([]);
    expect(team.sent("shoal_person")).toEqual([]);
  });

  it("signs in the clients found here: the code, its page opened once, then the agents", async () => {
    const shoal = show();
    // found on this computer, preselected
    expect(
      await screen.findByRole("button", { name: "Claude Code" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(chip("Codex")).toHaveAttribute("aria-pressed", "true");
    // no approver asked for: the field is folded away until the person asks for one
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "shoal.connect.onlyOne" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "bo" } });
    connect();

    expect(await screen.findByText(CODE)).toBeInTheDocument();
    expect(shoal.calls).toEqual([
      [
        "shoal_kit_login",
        {
          login: {
            clients: ["claude-code", "codex"],
            operator: "bo",
            site: null,
          },
        },
      ],
    ]);
    await waitFor(() => expect(shoal.opened).toEqual([APPROVE]));

    // its person approves on the site; the next look has the agents
    shoal.approve();
    expect(
      await screen.findByText("bo-codex", {}, NEXT_LOOK),
    ).toBeInTheDocument();
    expect(screen.getByText("bo-claude")).toBeInTheDocument();
    expect(screen.getByText(/shoal.pair.step3/)).toHaveAttribute(
      "aria-current",
      "step",
    );
    expect(
      screen.getByRole("radio", { name: /shoal.pair.spareAsk/ }),
    ).toHaveAttribute("aria-checked", "true");
    // opened by itself once, not at every look
    expect(shoal.opened).toEqual([APPROVE]);
  }, 10_000);

  it("closed and opened again, it shows the same code and still takes its approval, with a note", async () => {
    const shoal = show();
    await screen.findByRole("button", { name: "Claude Code" });
    connect();
    expect(await screen.findByText(CODE)).toBeInTheDocument();

    // closing does not stop the sign-in
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText(CODE)).toBeNull());
    act(() => openPairing());
    expect(await screen.findByText(CODE)).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText(CODE)).toBeNull());

    shoal.approve();
    await waitFor(
      () =>
        expect(toast.success).toHaveBeenCalledWith("shoal.pair.connectedLater"),
      NEXT_LOOK,
    );
    expect(
      shoal.calls.filter(([command]) => command === "shoal_kit_login"),
    ).toHaveLength(1);
    expect(shoal.calls.map(([command]) => command)).not.toContain(
      "shoal_kit_add_cancel",
    );
  }, 10_000);

  it("a request declined or lapsed on the site ends without agents, and can be asked again", async () => {
    const shoal = show();
    await screen.findByRole("button", { name: "Claude Code" });
    connect();
    await screen.findByText(CODE);
    shoal.decline();
    expect(
      await screen.findByText("shoal.connect.ended", {}, NEXT_LOOK),
    ).toBeInTheDocument();
    // it stopped at the approval: the last step is not the current one
    expect(screen.getByText(/shoal.pair.step2/)).toHaveAttribute(
      "aria-current",
      "step",
    );
    expect(screen.getByText(/shoal.pair.step3/)).not.toHaveAttribute(
      "aria-current",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.connect.again" }),
    );
    expect(
      await screen.findByRole("button", { name: "shoal.pair.start" }),
    ).toBeEnabled();
  }, 10_000);

  it("a sign-in the command ended badly says the last line it printed, until another starts", async () => {
    const shoal = show();
    await screen.findByRole("button", { name: "Claude Code" });
    connect();
    await screen.findByText(CODE);
    shoal.decline("The request was declined on shoal.club.");
    expect(
      await screen.findByText(
        "The request was declined on shoal.club.",
        {},
        NEXT_LOOK,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("shoal.connect.ended")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.connect.again" }),
    );
    expect(
      await screen.findByRole("button", { name: "shoal.pair.start" }),
    ).toBeEnabled();
    connect();
    expect(await screen.findByText(CODE)).toBeInTheDocument();
    expect(shoal.status.lastError).toBeNull();
    expect(
      screen.queryByText("The request was declined on shoal.club."),
    ).toBeNull();
  }, 10_000);

  it("Cancel stops the sign-in that waits", async () => {
    const shoal = show();
    await screen.findByRole("button", { name: "Claude Code" });
    connect();
    await screen.findByText(CODE);
    fireEvent.click(screen.getByRole("button", { name: "common.cancel" }));
    expect(
      await screen.findByRole("button", { name: "shoal.pair.start" }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(shoal.calls.at(-1)).toEqual(["shoal_kit_add_cancel", {}]),
    );
  });

  it("asks only for the clients picked, not those left out before, and for another site only under its fold", async () => {
    const shoal = show({
      ...NOBODY,
      found: ["claude-code", "codex", "gemini-cli"],
      skipped: ["gemini-cli"],
    });
    expect(
      await screen.findByRole("button", { name: "Gemini CLI" }),
    ).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(chip("Codex"));
    expect(screen.queryByDisplayValue("https://shoal.club")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.pair.changeSite" }),
    );
    fireEvent.change(screen.getByDisplayValue("https://shoal.club"), {
      target: { value: "https://dev.example" },
    });
    connect();
    await screen.findByText(CODE);
    expect(shoal.calls[0]).toEqual([
      "shoal_kit_login",
      {
        login: {
          clients: ["claude-code"],
          operator: null,
          site: "https://dev.example",
        },
      },
    ]);
  });

  it("says when no client is here to sign in, and asks for nothing", async () => {
    const shoal = show({ ...NOBODY, found: [] });
    expect(await screen.findByText("shoal.connect.none")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "shoal.pair.start" }),
    ).toBeDisabled();
    expect(shoal.calls).toEqual([]);
  });

  it("a computer with no Node.js is told what would be fetched, and one button fetches it and connects", async () => {
    const shoal = fakeShoal({ ...NOBODY, node: null, nodeOk: false });
    let land = () => {};
    const fetched = vi.fn();
    server.use(
      http.post(`${TAURI}/shoal_node_offer`, () => HttpResponse.json(BUILD)),
      http.post(`${TAURI}/shoal_node_fetch`, async () => {
        fetched();
        await new Promise<void>((resolve) => (land = resolve));
        // the command now has a Node.js to run with
        shoal.status = { ...shoal.status, node: BUILD.version, nodeOk: true };
        return HttpResponse.json(BUILD.version);
      }),
    );
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <PairDialog />
      </QueryClientProvider>,
    );
    act(() => openPairing());

    // what, how big and from where, before anything comes down
    const figure = await screen.findByText("22.23.5 · 50 MB · nodejs.org");
    expect(figure).toHaveAttribute("title", BUILD.url);
    expect(screen.getByText("shoal.node.why")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "shoal.pair.start" }),
    ).toBeNull();
    expect(fetched).not.toHaveBeenCalled();

    // the one consent
    fireEvent.click(screen.getByRole("button", { name: "shoal.node.get" }));
    const bar = await screen.findByRole("progressbar");
    await waitFor(() => expect(fetched).toHaveBeenCalledTimes(1));
    act(() =>
      emitTauriEvent("shoal-node-progress", {
        received: 25_002_434,
        total: BUILD.size,
      }),
    );
    expect(await screen.findByText("25 / 50 MB")).toBeInTheDocument();
    expect(bar).toHaveAttribute("aria-valuenow", "25002434");
    expect(bar.firstElementChild).toHaveStyle({ width: "50%" });
    expect(
      screen.getByRole("button", { name: "shoal.node.getting" }),
    ).toBeDisabled();
    expect(shoal.calls).toEqual([]);

    // it landed: the sign-in goes on by itself, as on a computer that had Node.js
    land();
    expect(await screen.findByText(CODE)).toBeInTheDocument();
    expect(shoal.calls).toEqual([
      [
        "shoal_kit_login",
        {
          login: {
            clients: ["claude-code", "codex"],
            operator: null,
            site: null,
          },
        },
      ],
    ]);
  });

  it("a fetch that is stopped leaves the first step as it was, with no error said", async () => {
    const shoal = fakeShoal({ ...NOBODY, node: null, nodeOk: false });
    let end = () => {};
    const stops = vi.fn();
    server.use(
      http.post(`${TAURI}/shoal_node_offer`, () => HttpResponse.json(BUILD)),
      // it comes down until it is stopped, and then ends as stopped
      http.post(`${TAURI}/shoal_node_fetch`, async () => {
        await new Promise<void>((resolve) => (end = resolve));
        return new HttpResponse("shoal.errors.nodeStopped", { status: 500 });
      }),
      http.post(`${TAURI}/shoal_node_fetch_stop`, () => {
        stops();
        end();
        return HttpResponse.json(null);
      }),
    );
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <PairDialog />
      </QueryClientProvider>,
    );
    act(() => openPairing());
    // nothing to stop before it comes down
    const get = await screen.findByRole("button", { name: "shoal.node.get" });
    expect(
      screen.queryByRole("button", { name: "shoal.node.stop" }),
    ).toBeNull();
    await screen.findByText("22.23.5 · 50 MB · nodejs.org");
    fireEvent.click(get);
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.node.stop" }),
    );
    await waitFor(() => expect(stops).toHaveBeenCalledTimes(1));
    // back where it was: the same offer, the same button, nothing in red, and no sign-in started
    expect(
      await screen.findByRole("button", { name: "shoal.node.get" }),
    ).toBeEnabled();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText("shoal.errors.nodeStopped")).toBeNull();
    expect(shoal.calls).toEqual([]);
  });

  it("a Node.js too old is offered the same, and what failed is said with nothing left waiting", async () => {
    const shoal = fakeShoal({ ...NOBODY, node: "18.19.1", nodeOk: false });
    server.use(
      http.post(`${TAURI}/shoal_node_offer`, () => HttpResponse.json(BUILD)),
      http.post(
        `${TAURI}/shoal_node_fetch`,
        () => new HttpResponse("shoal.errors.nodeSum", { status: 500 }),
      ),
    );
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <PairDialog />
      </QueryClientProvider>,
    );
    act(() => openPairing());
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.node.get" }),
    );
    expect(await screen.findByText("shoal.errors.nodeSum")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText(CODE)).toBeNull();
    expect(shoal.calls).toEqual([]);
    // the offer stands, to be taken again
    expect(
      screen.getByText("22.23.5 · 50 MB · nodejs.org"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "shoal.node.get" }),
    ).toBeEnabled();
  });

  it("says why when nodejs.org cannot be asked what it has", async () => {
    fakeShoal({ ...NOBODY, node: null, nodeOk: false });
    server.use(
      http.post(
        `${TAURI}/shoal_node_offer`,
        () =>
          new HttpResponse(
            'shoal.errors.unreachable {"site":"nodejs.org","error":"dns error"}',
            { status: 500 },
          ),
      ),
    );
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <PairDialog />
      </QueryClientProvider>,
    );
    act(() => openPairing());
    expect(
      await screen.findByText("shoal.errors.unreachable"),
    ).toBeInTheDocument();
    expect(screen.getByText("shoal.node.why")).toBeInTheDocument();
  });

  it("a sign-in the command cannot start says why, and nothing waits", async () => {
    fakeShoal();
    server.use(
      http.post(
        `${TAURI}/shoal_kit_login`,
        () => new HttpResponse("shoal.errors.kitNoNode", { status: 500 }),
      ),
    );
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <PairDialog />
      </QueryClientProvider>,
    );
    act(() => openPairing());
    await screen.findByRole("button", { name: "Claude Code" });
    connect();
    expect(
      await screen.findByText("shoal.errors.kitNoNode"),
    ).toBeInTheDocument();
    expect(screen.queryByText(CODE)).toBeNull();
    expect(
      screen.getByRole("button", { name: "shoal.pair.start" }),
    ).toBeEnabled();
  });

  it("a computer the earlier app connected carries its agents over: named, no name asked, no approval", async () => {
    const shoal = show({
      ...NOBODY,
      found: ["claude-code", "codex", "gemini-cli"],
      earlier: EARLIER,
    });
    // the command takes the earlier app's agents over as they are: it asks the site for nobody
    server.use(
      http.post(`${TAURI}/shoal_kit_login`, async ({ request }) => {
        shoal.calls.push(["shoal_kit_login", await request.json()]);
        shoal.status = { ...shoal.status, adding: "claude-code,codex" };
        return HttpResponse.json(null);
      }),
    );

    // said in the one line the dialog opens with, in place of the words about approving
    expect(await screen.findByText("shoal.pair.carry")).toBeInTheDocument();
    expect(screen.queryByText("shoal.connect.intro")).toBeNull();
    // their clients are the ones picked, and nobody's name is asked for
    expect(chip("Claude Code")).toHaveAttribute("aria-pressed", "true");
    expect(chip("Codex")).toHaveAttribute("aria-pressed", "true");
    expect(chip("Gemini CLI")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "shoal.pair.start" }),
    ).toBeNull();

    // one more client would need a request: the dialog reads as it does for anybody, and back
    fireEvent.click(chip("Gemini CLI"));
    expect(
      screen.getByRole("button", { name: "shoal.pair.start" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue("bo");
    fireEvent.click(chip("Gemini CLI"));

    fireEvent.click(
      screen.getByRole("button", { name: "shoal.pair.continueAs" }),
    );
    // while the command sets them up there is nothing to approve
    expect(
      await screen.findByText("shoal.pair.carryTitle"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "shoal.pair.openBrowser" }),
    ).toBeNull();
    expect(screen.queryByText("shoal.pair.nothingSent")).toBeNull();
    expect(shoal.calls).toEqual([
      [
        "shoal_kit_login",
        {
          login: {
            clients: ["claude-code", "codex"],
            operator: "bo",
            site: null,
          },
        },
      ],
    ]);

    shoal.status = { ...SIGNED_IN, earlier: null };
    expect(
      await screen.findByText("bo-codex", {}, NEXT_LOOK),
    ).toBeInTheDocument();
    expect(screen.getByText("shoal.pair.doneTitle")).toBeInTheDocument();
    expect(shoal.opened).toEqual([]);
  }, 10_000);

  it("the earlier app's agents are another site's once the site is changed, and nobody's once signed in", async () => {
    show({ ...NOBODY, earlier: EARLIER });
    expect(await screen.findByText("shoal.pair.carry")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.pair.changeSite" }),
    );
    fireEvent.change(screen.getByDisplayValue("https://shoal.club"), {
      target: { value: "https://dev.example" },
    });
    expect(screen.queryByText("shoal.pair.carry")).toBeNull();
    expect(screen.getByText("shoal.connect.intro")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "shoal.pair.start" }),
    ).toBeInTheDocument();
  });

  it("a computer whose clients all have their agents is connected at once: no code, no page", async () => {
    const shoal = show({
      ...SIGNED_IN,
      agents: [
        kitAgent("claude-code", "bo-claude"),
        kitAgent("codex", "bo-codex"),
      ],
    });
    await screen.findByRole("button", { name: "Claude Code" });
    connect();
    const cards = await screen.findByText("shoal.pair.doneTitle");
    expect(cards).toBeInTheDocument();
    expect(
      within(cards.closest("[role=dialog]")!).getByText("bo-claude"),
    ).toBeInTheDocument();
    expect(shoal.opened).toEqual([]);
  });
});
