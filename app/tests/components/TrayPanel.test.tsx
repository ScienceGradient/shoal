import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TrayPanel } from "@/tray-panel/TrayPanel";
import {
  SHOW_EVENT,
  trayPanelApi,
  type PanelPlacement,
  type TrayPanelState,
} from "@/tray-panel/api";
import { shoalApi, type TerminalInfo } from "@/lib/api/shoal";
import { emitTauriEvent } from "../msw/tauriMocks";
import { createTestQueryClient } from "../utils/testQueryClient";

vi.mock("@/tray-panel/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/tray-panel/api")>()),
  trayPanelApi: {
    state: vi.fn(),
    placement: vi.fn(),
    layout: vi.fn().mockResolvedValue(undefined),
    action: vi.fn().mockResolvedValue(undefined),
    hide: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock("@/tray-panel/UsageTab", () => ({ UsageTab: () => <div>Usage</div> }));

const state: TrayPanelState = {
  teamUnread: 0,
  texts: {
    openMain: "Open main window",
    quit: "Quit",
    settings: "Settings",
    configTab: "Configuration",
    usageTab: "Usage",
  },
  apps: [{ app: "claude", name: "Claude Code", quota: null }],
  spare: null,
};

const windows: PanelPlacement = {
  seq: 1,
  platform: "windows",
  scaleFactor: 1,
  side: "left",
  edge: "bottom",
  boundsTop: -1000,
  boundsBottom: 0,
  mainWidth: 320,
  radius: 8,
  layout: "joined",
  glass: "frosted",
};

const frames = new Map<number, FrameRequestCallback>();
let frameId = 0;

async function paint() {
  // two frames: the first paints the DOM, the second lets the native window region show the card
  await act(async () => {
    for (let i = 0; i < 2; i++) {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((callback) => callback(performance.now()));
    }
  });
}

function renderPanel(client = createTestQueryClient()) {
  return render(<TrayPanel />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

async function openPanel(placement: PanelPlacement) {
  vi.mocked(trayPanelApi.placement).mockResolvedValue(placement);
  const view = renderPanel();
  await screen.findByRole("button", { name: "Open main window" });
  await paint();
  return view;
}

describe("TrayPanel window layout", () => {
  beforeEach(() => {
    frames.clear();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    window.localStorage.removeItem("shoal-workbench-tray-tab");
    vi.mocked(trayPanelApi.state).mockResolvedValue(state);
    vi.mocked(trayPanelApi.layout).mockResolvedValue(undefined);
    // jsdom lays nothing out: the card's measured height is given
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.style.height ? Number.parseFloat(this.style.height) : 320;
      },
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        return { top: 0, height: this.offsetHeight } as DOMRect;
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.localStorage.removeItem("shoal-workbench-tray-tab");
    delete document.documentElement.dataset.glass;
    delete document.documentElement.dataset.layout;
  });

  it("clips the first Windows frame without waiting for animation frames in a hidden window", async () => {
    vi.mocked(trayPanelApi.placement).mockResolvedValue(windows);
    renderPanel();
    await screen.findByRole("button", { name: "Open main window" });
    expect(trayPanelApi.layout).toHaveBeenCalledWith(
      expect.objectContaining({
        width: 320,
        height: 760,
        cards: [{ x: 0, y: 440, width: 320, height: 320 }],
      }),
    );
    expect(frames.size).toBe(0);
  });

  it("re-reads settings every time it pops up so changes made in the main window show", async () => {
    const client = createTestQueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    vi.mocked(trayPanelApi.placement).mockResolvedValue(windows);
    renderPanel(client);
    await screen.findByRole("button", { name: "Open main window" });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["settings"] });

    invalidate.mockClear();
    await act(async () => {
      emitTauriEvent(SHOW_EVENT, { ...windows, seq: 2 });
    });
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["settings"] }),
    );
  });

  it.each([1, 1.25, 1.5, 2])(
    "keeps native bounds consistent at %s display scaling with larger WebView text",
    async (scaleFactor) => {
      const ratio = vi.spyOn(window, "devicePixelRatio", "get");
      ratio.mockReturnValue(scaleFactor * 1.1);
      const { container } = await openPanel({ ...windows, scaleFactor });
      const main = container.querySelector<HTMLElement>(".tp-card")!;
      expect(Number.parseFloat(main.style.width)).toBeCloseTo(320 / 1.1);
      expect(Number.parseFloat(main.style.maxHeight)).toBeCloseTo(620 / 1.1);
      const scaled = vi.mocked(trayPanelApi.layout).mock.lastCall![0];
      expect(scaled.width).toBeCloseTo(320);
      expect(scaled.height).toBe(760);
      expect(scaled.offsetX).toBeCloseTo(0);
      expect(scaled.cards[0].width).toBeCloseTo(320);
      expect(scaled.cards[0].height).toBeCloseTo(352);

      // after a move across screens or a zoom, the same lasting WebView measures and clips again
      ratio.mockReturnValue(scaleFactor);
      fireEvent.resize(window);
      await paint();
      expect(main).toHaveStyle({ width: "320px", maxHeight: "620px" });
      expect(trayPanelApi.layout).toHaveBeenLastCalledWith(
        expect.objectContaining({
          cards: [{ x: 0, y: 440, width: 320, height: 320 }],
        }),
      );
    },
  );

  it.each([
    [1, 1.5, 2],
    [2, 1.5, 1],
  ])(
    "updates clipping without resize when DPR arrives after show (%s → %s → %s)",
    async (initialScale, secondScale, thirdScale) => {
      const ratio = vi.spyOn(window, "devicePixelRatio", "get");
      ratio.mockReturnValue(initialScale);
      const mediaQueries: Array<
        EventTarget & { media: string; matches: boolean }
      > = [];
      vi.stubGlobal("matchMedia", (query: string) => {
        const media = Object.assign(new EventTarget(), {
          media: query,
          matches: query === `(resolution: ${window.devicePixelRatio}dppx)`,
        });
        mediaQueries.push(media);
        return media as MediaQueryList;
      });
      const { container } = await openPanel({
        ...windows,
        scaleFactor: initialScale,
      });
      const main = container.querySelector<HTMLElement>(".tp-card")!;

      for (const [index, scaleFactor] of [secondScale, thirdScale].entries()) {
        const seq = index + 2;
        // the native window crosses screens after it got the layout: the show event still reads the old DPR
        await act(async () => {
          emitTauriEvent(SHOW_EVENT, { ...windows, seq, scaleFactor });
        });
        await paint();
        const calls = vi.mocked(trayPanelApi.layout).mock.calls.length;

        // the canvas keeps its size, so there is no resize: only the media queries whose match changed fire
        await act(async () => {
          ratio.mockReturnValue(scaleFactor);
          for (const media of [...mediaQueries]) {
            const matches = media.media === `(resolution: ${scaleFactor}dppx)`;
            if (media.matches !== matches) {
              media.matches = matches;
              media.dispatchEvent(new Event("change"));
            }
          }
        });
        await paint();

        expect(main).toHaveStyle({ width: "320px", maxHeight: "620px" });
        expect(trayPanelApi.layout).toHaveBeenCalledTimes(calls + 1);
        expect(trayPanelApi.layout).toHaveBeenLastCalledWith(
          expect.objectContaining({
            seq,
            width: 320,
            height: 760,
            cards: [{ x: 0, y: 440, width: 320, height: 320 }],
          }),
        );
      }
    },
  );

  it("limits the card to the available height on small scaled displays", async () => {
    const { container } = await openPanel({ ...windows, boundsTop: -180 });
    expect(container.querySelector(".tp-card")).toHaveStyle({
      maxHeight: "180px",
    });
  });

  it("opens Windows top/left taskbars toward the opposite edges", async () => {
    const { container } = await openPanel(windows);
    await act(async () => {
      emitTauriEvent(SHOW_EVENT, {
        ...windows,
        seq: 2,
        side: "right",
        edge: "top",
      });
    });
    const main = container.querySelector<HTMLElement>(".tp-card")!;
    await waitFor(() => expect(main).toHaveStyle({ left: "0px", top: "0px" }));
    expect(main.style.right).toBe("");
    expect(main.style.bottom).toBe("");
  });

  it.each([
    { edge: "top", mainY: 16, offsetY: -16 },
    { edge: "bottom", mainY: 456, offsetY: -776 },
  ] as const)(
    "preserves macOS floating layout for the $edge edge",
    async ({ edge, mainY, offsetY }) => {
      const { container } = await openPanel({
        ...windows,
        platform: "macos",
        layout: "floating",
        glass: "native",
        edge,
        radius: 14,
        boundsTop: edge === "top" ? 0 : -900,
        boundsBottom: edge === "top" ? 900 : 0,
      });
      const main = container.querySelector<HTMLElement>(".tp-card")!;
      expect(main).toHaveStyle({ left: "16px", top: `${mainY}px` });
      expect(trayPanelApi.layout).toHaveBeenLastCalledWith(
        expect.objectContaining({
          width: 352,
          height: 792,
          offsetX: 16,
          offsetY,
          cards: [{ x: 16, y: mainY, width: 320, height: 320 }],
        }),
      );
      expect(window.requestAnimationFrame).not.toHaveBeenCalled();
    },
  );

  it("hides on Escape and on a click outside the card", async () => {
    const { container } = await openPanel(windows);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(trayPanelApi.hide).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(container.firstElementChild!);
    expect(trayPanelApi.hide).toHaveBeenCalledTimes(2);
  });
});

describe("TrayPanel rows", () => {
  beforeEach(() => {
    vi.mocked(trayPanelApi.state).mockResolvedValue(state);
    vi.mocked(trayPanelApi.layout).mockResolvedValue(undefined);
    vi.mocked(trayPanelApi.action).mockClear();
    vi.mocked(trayPanelApi.placement).mockResolvedValue(windows);
  });
  afterEach(() => vi.restoreAllMocks());

  it("lists a session of your own while it waits or works, the waiting one first, and opens it", async () => {
    const session = (over: Partial<TerminalInfo>): TerminalInfo =>
      ({
        app: "claude",
        title: "Claude Code",
        startedAt: Date.now() - 60_000,
        endedAt: null,
        source: { kind: "provider", providerId: "p", skipPermissions: false },
        ...over,
      }) as TerminalInfo;
    vi.spyOn(shoalApi, "terminals").mockResolvedValue([
      session({ id: "t1", name: "Working one", activity: "working" }),
      session({ id: "t2", name: "Waiting one", activity: "waiting" }),
      session({ id: "t3", name: "Idle one", activity: "done" }),
    ]);
    renderPanel();

    const waiting = await screen.findByRole("button", { name: /Waiting one/ });
    const working = screen.getByRole("button", { name: /Working one/ });
    expect(
      waiting.compareDocumentPosition(working) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Idle one/ })).toBeNull();

    fireEvent.click(waiting);
    expect(trayPanelApi.action).toHaveBeenCalledWith("nav:session:t2");
  });

  it("shows what a waiting session asks, and Allow or Deny answers it without opening the session", async () => {
    const waiting = {
      id: "t2",
      app: "claude",
      title: "Claude Code",
      name: "Waiting one",
      startedAt: Date.now() - 60_000,
      endedAt: null,
      activity: "waiting",
      asking: { id: "q1", tool: "Bash", what: "npm test &&\n  rm -rf dist" },
    } as TerminalInfo;
    vi.spyOn(shoalApi, "terminals").mockResolvedValue([
      waiting,
      // one that waits with no question held (the terminal asks it) has no answers here
      { ...waiting, id: "t3", name: "Asked in its terminal", asking: null },
    ]);
    const answer = vi
      .spyOn(shoalApi, "terminalAnswer")
      .mockResolvedValue(undefined);
    renderPanel();

    const row = await screen.findByRole("button", { name: /Waiting one/ });
    const line = await screen.findByText(/npm test && ⏎ rm -rf dist/);
    expect(line).toHaveTextContent("Bash npm test && ⏎ rm -rf dist");
    // the whole of it, as it was asked, on hover
    expect(line).toHaveAttribute("title", "npm test &&\n  rm -rf dist");
    expect(row.parentElement).toContainElement(line);
    const allow = screen.getAllByRole("button", {
      name: "shoal.approvals.allow",
    });
    expect(allow).toHaveLength(1);

    fireEvent.click(allow[0]);
    expect(answer).toHaveBeenCalledWith("t2", "q1", true);
    expect(trayPanelApi.action).not.toHaveBeenCalled();
    // one answer at a time
    expect(
      screen.getByRole("button", { name: "shoal.approvals.deny" }),
    ).toBeDisabled();
  });

  it("opens the main window, Settings, and quits", async () => {
    renderPanel();
    fireEvent.click(
      await screen.findByRole("button", { name: "Open main window" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Quit" }));
    expect(vi.mocked(trayPanelApi.action).mock.calls.map(([id]) => id)).toEqual(
      ["show_main", "nav:settings:general", "quit"],
    );
  });
});

describe("TrayPanel idle time", () => {
  beforeEach(() => {
    vi.mocked(trayPanelApi.layout).mockResolvedValue(undefined);
    vi.mocked(trayPanelApi.action).mockClear();
    vi.mocked(trayPanelApi.placement).mockResolvedValue(windows);
  });

  it("leads with the spare time the backend found and opens the idle page", async () => {
    const soon = new Date(Date.now() + 2 * 3_600_000).toISOString();
    vi.mocked(trayPanelApi.state).mockResolvedValue({
      ...state,
      // the one rule's answer (`shoal_quota::rule::spare_now`): the panel has no rule of its own
      spare: {
        app: "claude",
        window: "five_hour",
        left: 80,
        unused: 60,
        spare: 40,
        resetsAt: soon,
        resetsInMs: 2 * 3_600_000,
      },
    });
    renderPanel();

    const idle = await screen.findByRole("button", {
      name: /shoal\.tray\.idle|Idle time/,
    });
    expect(idle).toHaveTextContent("2h 0m");
    fireEvent.click(idle);
    await waitFor(() =>
      expect(trayPanelApi.action).toHaveBeenCalledWith("nav:page:idle"),
    );
  });

  it("says how many team messages wait for the person and opens the Team tab", async () => {
    vi.mocked(trayPanelApi.state).mockResolvedValue({ ...state, teamUnread: 2 });
    renderPanel();
    const row = await screen.findByRole("button", { name: /shoal\.tray\.team|2 team messages for you/ });
    fireEvent.click(row);
    await waitFor(() => expect(trayPanelApi.action).toHaveBeenCalledWith("nav:page:team"));
  });

  it("finds no spare time of its own: a window with much left that resets soon is not spare unless the rule says so", async () => {
    const soon = new Date(Date.now() + 2 * 3_600_000).toISOString();
    vi.mocked(trayPanelApi.state).mockResolvedValue({
      ...state,
      apps: [
        {
          ...state.apps[0],
          quota: {
            lines: [
              {
                text: "5-hour 80% left",
                left: 80,
                warn: false,
                resetsAt: soon,
              },
            ],
          },
        },
      ],
      spare: null,
    });
    renderPanel();
    await screen.findByRole("button", { name: "Open main window" });
    expect(
      screen.queryByRole("button", { name: /shoal\.tray\.idle|Idle time/ }),
    ).not.toBeInTheDocument();
  });

  it("shows no idle row when nothing resets within a day", async () => {
    vi.mocked(trayPanelApi.state).mockResolvedValue(state);
    renderPanel();
    await screen.findByRole("button", { name: "Open main window" });
    expect(
      screen.queryByRole("button", { name: /shoal\.tray\.idle|Idle time/ }),
    ).not.toBeInTheDocument();
  });
});
