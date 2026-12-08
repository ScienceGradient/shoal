import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import i18n from "i18next";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { en, zh } from "@/i18n/locales";
import type { TerminalInfo } from "@/lib/api/shoal";
import {
  countStops,
  defaultUpTo,
  estimateOf,
  itemStop,
  ownWords,
  ranLastNight,
  shareOf,
  shiftErrorText,
  stopsAt,
  tightest,
  verdictParts,
  waitsForYou,
  wakeLine,
  whyText,
  windowParts,
  WHY_CODES,
  type Shift,
} from "@/shoal/shift";
import { ShiftBoard, ShiftRules } from "@/shoal/ShiftBoard";
import { ShiftCard } from "@/shoal/ShiftCard";
import {
  CARD_IDEAS,
  CARD_SHAPES,
  CARD_SIZE,
  cardFacts,
  cardName,
  drawShiftCard,
  type CardOptions,
} from "@/shoal/shiftCardDraw";
import { ShiftLine } from "@/tray-panel/ShiftLine";
import { emitTauriEvent } from "../msw/tauriMocks";
import { ORDER_KEY, type OrderStart } from "@/shoal/ShiftOrder";
import { ShiftPage } from "@/shoal/ShiftPage";
import { SparePage } from "@/shoal/SparePage";
import { server } from "../msw/server";
import { aShift, anItem, fakeShift } from "../msw/shift";
import { createTestQueryClient } from "../utils/testQueryClient";

vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
// a terminal is drawn by xterm, which jsdom cannot lay out: the page's use of it is what is tested here
vi.mock("@/shoal/TerminalView", () => ({
  TerminalView: ({ id }: { id: string }) => (
    <div data-testid="terminal" data-id={id} />
  ),
}));

const TAURI = "http://tauri.local";
const SITE = "https://shoal.club";

/** A session of the app, as the shift's backend starts them */
const session = (
  id: string,
  over: Partial<TerminalInfo> = {},
): TerminalInfo => ({
  id,
  app: "claude",
  title: "ada-claude",
  startedAt: Date.now() - 120_000,
  activity: "working",
  ...over,
});

/** What the pages around a shift ask: who is signed in, and what Claude Code's plan has left */
function around({ paired = true, weekly = false, read = true } = {}) {
  const opened: string[] = [];
  server.use(
    http.post(`${TAURI}/shoal_link`, () =>
      HttpResponse.json({
        site: SITE,
        device: "mbp",
        operator: "ada",
        agents: paired
          ? [
              {
                login: "ada-claude",
                app: "claude",
                client: "Claude Code",
                kit: "claude-code",
                workspace: "/Users/ada/Shoal",
                key: true,
              },
            ]
          : [],
      }),
    ),
    http.post(`${TAURI}/get_subscription_quota`, async ({ request }) => {
      const { tool } = (await request.json()) as { tool: string };
      return HttpResponse.json({
        tool,
        credentialStatus: "valid",
        credentialMessage: null,
        success: tool === "claude",
        tiers:
          tool === "claude"
            ? [
                {
                  name: "five_hour",
                  utilization: 31,
                  resetsAt: new Date(Date.now() + 61 * 60_000).toISOString(),
                },
                // 46 used, 36 will be left at this pace when it resets in 47 hours: 16 to spare beside the 20 kept
                ...(weekly
                  ? [
                      {
                        name: "seven_day",
                        utilization: 46,
                        resetsAt: new Date(
                          Date.now() + 47.26 * 3_600_000,
                        ).toISOString(),
                      },
                    ]
                  : []),
              ].slice(read ? 0 : 9)
            : [],
        extraUsage: null,
        error: null,
        queriedAt: Date.now(),
      });
    }),
    http.post(`${TAURI}/quota_history`, () => HttpResponse.json({})),
    http.post(`${TAURI}/shoal_spaces`, () => HttpResponse.json([])),
    http.post(`${TAURI}/shoal_workspaces`, () => HttpResponse.json([])),
    http.post(`${TAURI}/shoal_tasks`, () =>
      HttpResponse.json(
        [
          ["shoal/goldbach", 41],
          ["shoal/goldbach", 38],
          ["shoal/kepler", 17],
        ].map(([repository, number]) => ({
          repository,
          number,
          title: `task ${number}`,
          working: 0,
          htmlUrl: `${SITE}/${repository}/issues/${number}`,
        })),
      ),
    ),
    http.post(`${TAURI}/pick_directory`, () =>
      HttpResponse.json("/Users/ada/code/tidytext"),
    ),
    http.post(`${TAURI}/local_mas_projects`, () =>
      HttpResponse.json([
        {
          id: "thesis",
          dir: "/Users/ada/code/thesis",
          title: "thesis-experiments",
          done: ["all three runs finish"],
          verify: "check",
          check: "sh check.sh",
          routes: [],
        },
      ]),
    ),
    http.post(`${TAURI}/open_external`, async ({ request }) => {
      opened.push(((await request.json()) as { url: string }).url);
      return HttpResponse.json(true);
    }),
  );
  return opened;
}

function page({
  onOpenSession = vi.fn(),
  onOpenProject = vi.fn(),
  onNewProject = vi.fn(),
  initial = null as OrderStart | null,
  apps = ["claude"] as ("claude" | "codex")[],
} = {}) {
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ShiftPage
        apps={apps}
        initial={initial}
        onOpenSession={onOpenSession}
        onOpenProject={onOpenProject}
        onNewProject={onNewProject}
      />
    </QueryClientProvider>,
  );
  return { onOpenSession, onOpenProject, onNewProject };
}

/** The page's words as people read them, in one language */
async function words(lng: "en" | "zh") {
  const instance = i18n.createInstance();
  await instance.init({
    lng,
    resources: { [lng]: { translation: lng === "en" ? en : zh } },
    interpolation: { escapeValue: false },
  });
  return instance.t;
}

/** Every string under a part of the locale, with where it is */
function strings(tree: unknown, at = ""): [string, string][] {
  if (typeof tree === "string") return [[at, tree]];
  return Object.entries(tree as Record<string, unknown>).flatMap(
    ([key, value]) => strings(value, at ? `${at}.${key}` : key),
  );
}

beforeEach(() => localStorage.clear());

describe("what the views of a shift share", () => {
  it("puts a piece on the four stops by its state, a stuck one where it got stuck", () => {
    const at = (
      state: Parameters<typeof anItem>[1],
      pull: number | null = null,
    ) => itemStop(anItem(1, state, { pull }));
    expect(at("ready")).toEqual({ reached: -1, current: 0 });
    expect(at("blocked")).toEqual({ reached: -1, current: -1 });
    expect(at("running")).toEqual({ reached: 0, current: 1 });
    expect(at("changes")).toEqual({ reached: 0, current: 1 });
    expect(at("delivered", 5)).toEqual({ reached: 1, current: 2 });
    expect(at("stuck")).toEqual({ reached: 0, current: 1 });
    expect(at("stuck", 5)).toEqual({ reached: 1, current: 2 });
    expect(at("merged", 5)).toEqual({ reached: 3, current: 3 });
    expect(at("dropped")).toEqual({ reached: -1, current: -1 });
  });

  it("counts the board by stop, a blocked piece with those not started and a dropped one nowhere", () => {
    expect(
      countStops([
        anItem(1, "ready"),
        anItem(2, "blocked"),
        anItem(3, "running"),
        anItem(4, "changes"),
        anItem(5, "delivered"),
        anItem(6, "merged"),
        anItem(7, "dropped"),
        anItem(8, "stuck"),
      ]),
    ).toEqual([2, 3, 1, 1]);
  });

  it("splits a watched window into what was used before, the shift's part and the room up to the mark", () => {
    const window = aShift().spent.windows[0];
    expect(windowParts(window)).toEqual({
      before: 31,
      shift: 8,
      room: 31,
      mark: 70,
      keepAt: 80,
    });
    // past its mark it has no room, and a reading under where it began is no negative part
    expect(windowParts({ ...window, now: 74 }).room).toBe(0);
    expect(windowParts({ ...window, now: 20 }).shift).toBe(0);
  });

  it("marks a new shift at what would go unused, short of the keep line", () => {
    // 31 used, 61 will be left at the reset, 20 kept: 41 to spare, in steps of five
    expect(defaultUpTo(31, 61, 20)).toBe(70);
    // nothing to spare: no further than what is used
    expect(defaultUpTo(31, 10, 20)).toBe(35);
    // no pace known: half the room before the keep line
    expect(defaultUpTo(20, null, 20)).toBe(50);
    // never into what is kept
    expect(defaultUpTo(70, 30, 20)).toBe(80);
  });

  it("reads a line for the lead apart, and a verdict's word from what follows it", () => {
    expect(wakeLine("[shift] delivered #3 → pull request #5 by ada")).toEqual({
      who: "shift",
      kind: "delivered",
      text: "#3 → pull request #5 by ada",
    });
    expect(wakeLine("[shift] picks low: 1 issue is ready")).toMatchObject({
      kind: "picks low",
      text: "1 issue is ready",
    });
    expect(wakeLine("[person] leave the CLI one out")).toEqual({
      who: "person",
      kind: null,
      text: "leave the CLI one out",
    });
    expect(verdictParts("ready")).toEqual({ word: "ready", text: "" });
    expect(verdictParts("changes needed: pin it with a test")).toEqual({
      word: "changes",
      text: "pin it with a test",
    });
    expect(verdictParts("not taken: out of budget")).toEqual({
      word: "notTaken",
      text: "out of budget",
    });
    expect(verdictParts(null)).toEqual({ word: null, text: "" });
  });

  it("says an error of the back end in the page's own words, a shift's state and a client included", async () => {
    const paused = 'shoal.errors.shiftState {"state":"paused"}';
    expect(shiftErrorText(await words("en"), new Error(paused))).toBe(
      "The shift is paused: that cannot be done now.",
    );
    // no English inside the Chinese sentence, for any of the states
    const zhT = await words("zh");
    expect(shiftErrorText(zhT, paused)).toBe(
      "这次托管已暂停，这一步现在做不了。",
    );
    for (const state of [
      "armed",
      "planning",
      "confirm",
      "running",
      "paused",
      "ended",
    ])
      expect(
        shiftErrorText(zhT, `shoal.errors.shiftState {"state":"${state}"}`),
      ).not.toMatch(/[A-Za-z]/);
    // a client is named as the app names it
    expect(
      shiftErrorText(
        await words("en"),
        'shoal.errors.shiftClientNotYet {"client":"codex"}',
      ),
    ).toBe("A shift cannot use Codex yet: only Claude Code in this version.");
    // every other error is said as the app says its errors
    expect(shiftErrorText(zhT, "shoal.errors.shiftRunning")).toBe(
      zh.shoal.errors.shiftRunning,
    );
    expect(shiftErrorText(zhT, new Error("disk full"))).toBe("disk full");
  });

  it("has words in both languages for every error the back end returns, with its arguments", () => {
    const returned: Record<string, string[]> = {
      shiftNoAsk: [],
      shiftClients: [],
      shiftClientNotYet: ["client"],
      shiftRunning: [],
      shiftState: ["state"],
      shiftNotOwn: [],
      shiftNotFound: [],
      shiftNoReading: [],
      shiftOverBudget: ["why"],
      shiftNoTrigger: [],
      shiftBadTime: ["from", "to"],
      shiftNoBranch: ["branch"],
      shiftNoCommit: ["folder"],
      shiftNoProject: ["folder"],
      shiftNoWorker: ["n"],
      shiftCardNotPng: [],
      shiftCardTooBig: ["max"],
      shiftCardTooMany: [],
    };
    for (const locale of [en, zh]) {
      const errors = locale.shoal.errors as Record<string, string>;
      for (const [key, args] of Object.entries(returned)) {
        expect(errors[key], key).toBeTruthy();
        for (const arg of args) expect(errors[key]).toContain(`{{${arg}}}`);
      }
    }
  });

  it("says every reason the back end gives by code in both languages, and its English one where it gives no code", async () => {
    const samples: Record<
      (typeof WHY_CODES)[number],
      Record<string, unknown>
    > = {
      "budget-window": {
        client: "claude",
        window: "seven_day",
        used: 62,
        at: 62,
      },
      "budget-minutes": { minutes: 40, ahead: true },
      "budget-tokens": { tokens: 2_000_000 },
      "nothing-left": {},
      "ended-by-person": {},
      "paused-by-person": {},
      "waits-idle": { minutes: 10 },
      "waits-night": { from: "0:00", to: "8:00" },
      "waits-reset": { reset: true },
      "waits-any": { minutes: 10, from: "0:00", to: "8:00", reset: true },
      "gave-way-person": { minutes: 10, from: "0:00", to: "8:00" },
      "gave-way-night": { to: "8:00", minutes: 10 },
      "no-reading": { client: "claude", window: "five_hour" },
      "over-budget": { cause: "budget-minutes", minutes: 40 },
      error: { message: "disk full" },
    };
    const [enT, zhT] = [await words("en"), await words("zh")];
    for (const code of WHY_CODES) {
      const reason = { why: "FALLBACK", whyCode: code, whyArgs: samples[code] };
      for (const t of [enT, zhT]) {
        const said = whyText(t, reason);
        expect(said, code).toBeTruthy();
        expect(said, code).not.toContain("FALLBACK");
        expect(said, code).not.toMatch(/\{\{|shoal\.shift/);
      }
      // no English left in the Chinese one, but a client's own name, a unit and what an error itself says
      if (code !== "error")
        expect(
          whyText(zhT, reason)!.replace(/Claude Code|token/g, ""),
          code,
        ).not.toMatch(/[A-Za-z]{2,}/);
    }
    expect(
      whyText(enT, {
        why: "x",
        whyCode: "waits-any",
        whyArgs: samples["waits-any"],
      }),
    ).toBe(
      "waits for you to be away 10 minutes, or for the night (0:00–8:00), or for a window about to reset with quota to spare",
    );
    expect(
      whyText(zhT, {
        why: "x",
        whyCode: "gave-way-person",
        whyArgs: samples["gave-way-person"],
      }),
    ).toBe(
      "你回来用电脑了，它让出；在等你离开电脑 10 分钟，或夜里（0:00–8:00）",
    );
    expect(
      whyText(zhT, {
        why: "x",
        whyCode: "budget-window",
        whyArgs: samples["budget-window"],
      }),
    ).toBe("Claude Code 每周窗口用到了 62%");
    // no code, or one this version does not know: the back end's own sentence
    expect(whyText(zhT, { why: "you paused it" })).toBe("you paused it");
    expect(
      whyText(zhT, { why: "something new", whyCode: "not-yet-known" }),
    ).toBe("something new");
  });

  it("leaves none of the earlier names in what people read: no 值班, no 维护者 or Maintainer for the lead", () => {
    for (const locale of [en, zh]) {
      const read = [
        ...strings(locale.shoal.shift, "shift"),
        ...strings(locale.shoal.errors, "errors").filter(([at]) =>
          at.startsWith("errors.shift"),
        ),
      ];
      expect(read.length).toBeGreaterThan(100);
      for (const [at, said] of read) {
        expect(said, at).not.toMatch(/值班|worker|issue/i);
        // the site's own maintainers keep their name, on the rows of work from Shoal
        if (!/(review\.(by|row|means)|plan\.check)\.site$/.test(at))
          expect(said, at).not.toMatch(/维护者|maintainer/i);
      }
    }
    // and the names the push uses are the ones there
    expect(zh.shoal.shift.title).toBe("托管");
    expect(zh.shoal.shift.keeper.title).toBe("领班");
    expect(zh.shoal.shift.order.title).toBe("托管单");
    expect(zh.shoal.shift.summary.list).toBe("小结");
    expect(en.shoal.shift.title).toBe("Shifts");
    expect(en.shoal.shift.keeper.title).toBe("The lead");
  });

  it("says of a reading that stopped coming that it is old, not that none came", async () => {
    const zhT = await words("zh");
    const why = (stale: boolean) =>
      whyText(zhT, {
        why: "FALLBACK",
        whyCode: "no-reading",
        whyArgs: { client: "claude", window: "seven_day", stale },
      });
    expect(why(true)).toContain("太久没更新");
    expect(why(false)).toContain("还没读到");
  });

  it("counts a shift's share on the window that stops it soonest, as the tray does", () => {
    const week = {
      client: "claude",
      window: "seven_day",
      from: 46,
      now: 52.4,
      upTo: 62,
      keep: 20,
      resetsAt: null,
      readAt: 1,
    };
    const hours = { ...week, window: "five_hour", from: 31, now: 40, upTo: 90 };
    const shift = aShift();
    shift.spent.windows = [hours, week];
    expect(tightest(shift)?.window).toBe("seven_day");
    expect(shareOf(week).given).toBe(16);
    expect(shareOf(week).used).toBeCloseTo(6.4);
    // a ceiling past what the person keeps stops at the keep line
    expect(shareOf(hours).given).toBe(49);
    // a window never read stops nothing yet
    shift.spent.windows = [{ ...week, readAt: null }, hours];
    expect(tightest(shift)?.window).toBe("five_hour");
  });

  it("knows when a shift stops by the clock: its time limit, or the end of the night it started in", () => {
    const at = (hour: number, minute = 0) =>
      new Date(2026, 11, 6, hour, minute).getTime();
    const shift = (startedAt: number, minutes: number, night = false) => ({
      startedAt,
      budget: {
        ...aShift().budget,
        minutes,
        when: {
          now: !night,
          idleMinutes: null,
          nightly: night ? { from: "0:00", to: "8:00" } : null,
          beforeReset: false,
        },
      },
    });
    expect(stopsAt(shift(at(14), 0))).toBeNull();
    expect(stopsAt(shift(at(14), 40))).toBe(at(14, 40));
    expect(stopsAt(shift(at(0, 10), 0, true))).toBe(at(8));
    // started outside its night (the person was away in the afternoon): the night's end is not its stop
    expect(stopsAt(shift(at(14), 0, true))).toBeNull();
    // whichever comes first
    expect(stopsAt(shift(at(7, 30), 60, true))).toBe(at(8));
  });

  it("calls a summary last night's only once that night is over", () => {
    const at = (day: number, hour: number, minute = 0) =>
      new Date(2026, 11, day, hour, minute).getTime();
    const night = { startedAt: at(6, 0, 10), endedAt: at(6, 1, 2) };
    expect(ranLastNight(night, at(6, 8, 20))).toBe(true);
    expect(ranLastNight(night, at(6, 1, 5))).toBe(false);
    expect(ranLastNight(night, at(7, 8, 20))).toBe(false);
    const evening = { startedAt: at(5, 22), endedAt: at(6, 2) };
    expect(ranLastNight(evening, at(6, 9))).toBe(true);
    expect(ranLastNight(evening, at(5, 23))).toBe(false);
    const afternoon = { startedAt: at(6, 14), endedAt: at(6, 14, 13) };
    expect(ranLastNight(afternoon, at(6, 14, 20))).toBe(false);
  });

  it("says of an estimate only what is known: a share first, else minutes, else nothing", () => {
    const of = (estimate: Shift["board"][number]["estimate"]) =>
      estimateOf(anItem(1, "ready", { estimate }));
    expect(of({ tokens: 1, minutes: 3, share: 0.2 })).toEqual({ share: 0.2 });
    expect(of({ tokens: 1, minutes: 3, share: null })).toEqual({ minutes: 3 });
    expect(of({ tokens: null, minutes: null, share: null })).toBeNull();
    expect(of(null)).toBeNull();
  });

  it("tells a person's own sentence from an ask that is only the scope's words", () => {
    const shoal = (asked: string, scope: string[]) =>
      aShift({ asked, source: { kind: "shoal", site: SITE, scope } });
    expect(ownWords(shoal("", []))).toBeNull();
    expect(ownWords(shoal("  ", ["Millennium Prize Problems"]))).toBeNull();
    expect(ownWords(shoal("reading only", []))).toBe("reading only");
    expect(ownWords(aShift({ asked: "fix it\nmind the tests" }))).toBe(
      "fix it",
    );
  });

  it("says a shift waits for the person when its plan does, its lead does or a helper asks", () => {
    const running = aShift({
      board: [anItem(2, "running", { terminal: "w2" })],
    });
    expect(waitsForYou(running, [session("w2")])).toBe(false);
    expect(waitsForYou(running, [session("w2", { activity: "waiting" })])).toBe(
      true,
    );
    expect(waitsForYou(aShift({ state: "confirm" }), [])).toBe(true);
    expect(
      waitsForYou(
        aShift({
          keeper: { terminal: "k", state: "waiting", doing: null, said: null },
        }),
        [],
      ),
    ).toBe(true);
    expect(waitsForYou(aShift({ state: "ended" }), [])).toBe(false);
  });
});

describe("the board", () => {
  const board = [
    anItem(1, "ready", { estimate: { tokens: 1, minutes: 3, share: 0.2 } }),
    anItem(2, "blocked", {
      after: [1],
      estimate: { tokens: 1, minutes: 3, share: null },
    }),
    anItem(3, "running", { terminal: "w3", branch: "i3-table", tries: 1 }),
    anItem(4, "delivered", { pull: 9, check: "failed", review: "fresh" }),
    anItem(5, "changes", {
      pull: 10,
      check: "passed",
      tries: 2,
      verdict: "changes needed: pin it with a test",
    }),
    anItem(6, "merged", {
      pull: 11,
      check: "passed",
      verdict: "ready",
      estimate: { tokens: 1, minutes: 3, share: 0.2 },
      spent: { usd: 0.44, tokens: 480_000, ms: 124_000 },
    }),
    anItem(7, "dropped", {
      verdict: "not taken: out of budget",
      estimate: { tokens: 1, minutes: 3, share: 0.2 },
    }),
    anItem(8, "stuck"),
  ];

  function draw(
    shift: Shift,
    onOpenSession = vi.fn(),
    mode: "plan" | "run" | "done" = "run",
  ) {
    const opened = around();
    const view = render(
      <QueryClientProvider client={createTestQueryClient()}>
        <ShiftBoard shift={shift} mode={mode} onOpenSession={onOpenSession} />
      </QueryClientProvider>,
    );
    const row = (state: string) =>
      view.container.querySelector<HTMLElement>(`tr[data-state="${state}"]`)!;
    return { ...view, row, onOpenSession, opened };
  }

  it("draws a row for every state, each saying its own once in words", async () => {
    const backend = fakeShift();
    backend.terminals = [session("w3")];
    const { row } = draw(aShift({ board }));

    // queued; one that waits for another says which
    expect(row("ready")).toHaveTextContent("shoal.shift.state.ready");
    expect(row("blocked")).toHaveTextContent("shoal.shift.board.after");
    // at work once its helper is among the app's sessions, with who that is
    await waitFor(() =>
      expect(row("running")).toHaveTextContent("shoal.shift.state.running"),
    );
    await waitFor(() => expect(row("running")).toHaveTextContent("ada-claude"));
    // being checked: its check's word (red only for one that failed) and who verifies, where that is not the lead
    expect(row("delivered")).toHaveTextContent("shoal.shift.state.delivered");
    expect(row("delivered")).toHaveTextContent("shoal.verdict.failed");
    expect(row("delivered")).toHaveTextContent("shoal.shift.review.row.fresh");
    expect(row("changes")).toHaveTextContent("shoal.shift.says.changes");
    expect(row("changes")).toHaveTextContent("pin it with a test");
    expect(row("changes")).toHaveTextContent("shoal.shift.board.tries");
    expect(row("merged")).toHaveTextContent("shoal.shift.state.merged");
    // put down, and why; stuck, and why (here: its helper ended with nothing delivered)
    expect(row("dropped")).toHaveTextContent("shoal.shift.says.notTaken");
    expect(row("dropped")).toHaveTextContent("out of budget");
    expect(row("stuck")).toHaveTextContent("shoal.shift.says.stuck");
    expect(row("stuck")).toHaveTextContent("shoal.shift.board.stuckSession");
    // the tally over the rows: by stop, the dropped one nowhere
    expect(
      screen.getByText(/shoal\.shift\.board\.dropped/),
    ).toBeInTheDocument();
    expect(screen.getByText("shoal.shift.board.stuck")).toBeInTheDocument();
  });

  it("says what a piece is expected to cost only where that is known, beside what it really cost once done", () => {
    fakeShift();
    const { row } = draw(aShift({ board }));
    // a share where this computer has evidence, minutes where it has not, nothing where nothing is known
    expect(row("ready")).toHaveTextContent("shoal.shift.board.share");
    expect(row("blocked")).toHaveTextContent("shoal.shift.board.minutes");
    expect(row("blocked")).not.toHaveTextContent("shoal.shift.board.share");
    expect(row("stuck")).not.toHaveTextContent("shoal.shift.board.share");
    expect(row("stuck")).not.toHaveTextContent("shoal.shift.board.minutes");
    // done, with its cost known only in money: the cost alone, one unit a row
    expect(row("merged")).toHaveTextContent("≈$0.44");
    expect(row("merged")).not.toHaveTextContent("shoal.shift.board.share");
    // a piece put down says no estimate any more
    expect(row("dropped")).not.toHaveTextContent("shoal.shift.board.share");
  });

  it("sets a finished piece's estimate beside its real cost once both are shares of the window", () => {
    fakeShift();
    const { row } = draw(
      aShift({
        board: [
          anItem(6, "merged", {
            estimate: { tokens: 1, minutes: 3, share: 0.2 },
            spent: { usd: 0.44, tokens: 480_000, ms: 124_000, share: 0.3 },
          }),
        ],
      }),
    );
    expect(row("merged")).toHaveTextContent("shoal.shift.board.share");
    expect(row("merged")).toHaveTextContent("0.3%");
    expect(row("merged")).not.toHaveTextContent("≈$0.44");
  });

  it("says when a merged piece went in, where the record has the time", () => {
    fakeShift();
    const mergedAt = new Date(2026, 11, 6, 14, 19).getTime();
    const { row } = draw(
      aShift({
        board: [anItem(1, "merged", { mergedAt }), anItem(2, "merged")],
      }),
    );
    expect(row("merged").querySelector("time")).toHaveTextContent("14:19");
    expect(document.querySelectorAll("time")).toHaveLength(1);
  });

  it("names who did a piece by the helper the back end says, where it says one", async () => {
    fakeShift();
    const { row } = draw(
      aShift({
        state: "ended",
        board: [anItem(1, "merged", { by: "ada-helper-2" })],
      }),
      vi.fn(),
      "done",
    );
    await waitFor(() =>
      expect(row("merged")).toHaveTextContent("ada-helper-2"),
    );
  });

  it("leads from a row at work to its helper's session", async () => {
    const backend = fakeShift();
    backend.terminals = [session("w3")];
    const { onOpenSession } = draw(aShift({ board }));
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.shift.board.open" }),
    );
    expect(onOpenSession).toHaveBeenCalledWith("w3");
  });

  it("says a helper waits for the person, with what it asks", async () => {
    const backend = fakeShift();
    backend.terminals = [
      session("w3", {
        activity: "waiting",
        asking: { id: "q1", tool: "Bash", what: "rm -rf build" },
      }),
    ];
    const { row } = draw(aShift({ board }));
    await waitFor(() =>
      expect(row("running")).toHaveTextContent("shoal.session.state.waiting"),
    );
    expect(row("running")).toHaveClass("shoal-haze");
    // what it asks stands on the line under its row
    expect(row("running").nextElementSibling).toHaveTextContent("rm -rf build");
  });

  it("links work from Shoal to the site in words, and says once that its projects' maintainers verify", async () => {
    fakeShift();
    const { row, opened } = draw(
      aShift({
        source: { kind: "shoal", site: SITE, scope: [] },
        board: [
          anItem(17, "merged", {
            repo: "shoal/goldbach",
            review: "site",
            url: `${SITE}/shoal/goldbach/issues/17`,
          }),
          anItem(12, "delivered", {
            repo: "shoal/hodge",
            review: "site",
            check: "pending",
            url: `${SITE}/shoal/hodge/issues/12`,
          }),
        ],
      }),
    );
    expect(screen.getAllByText(/shoal\.shift\.review\.by\.site/)).toHaveLength(
      1,
    );
    expect(screen.queryByText("shoal.shift.review.row.site")).toBeNull();
    // each row says whose project it is; one delivered waits for the site's own check
    expect(row("merged")).toHaveTextContent("shoal/goldbach");
    expect(row("delivered")).toHaveTextContent("shoal.shift.board.waitsSite");
    fireEvent.click(
      within(row("merged")).getByRole("button", {
        name: "shoal.shift.board.onSite",
      }),
    );
    await waitFor(() =>
      expect(opened).toEqual([`${SITE}/shoal/goldbach/issues/17`]),
    );
  });

  it("says once, at its head, that a window has no reading yet, and not on every row", () => {
    fakeShift();
    const shift = aShift({
      board: [anItem(1, "blocked"), anItem(2, "blocked")],
    });
    shift.spent.windows[0].readAt = null;
    const { row } = draw(shift);
    expect(screen.getAllByText("shoal.shift.board.unread")).toHaveLength(1);
    // a piece held back by that waits for no other piece: it is queued, and says no more
    expect(row("blocked")).toHaveTextContent("shoal.shift.state.ready");
    expect(row("blocked")).not.toHaveTextContent("shoal.shift.board.after");
  });

  it("lists the stop rules in force under their name, a rule a line", () => {
    render(
      <ShiftRules
        shift={aShift({
          rules: ["stops at 62% of the weekly window", "stops at 8:00"],
        })}
      />,
    );
    expect(screen.getByText("shoal.shift.board.rules")).toBeInTheDocument();
    expect(
      screen.getAllByRole("listitem").map((item) => item.textContent),
    ).toEqual(["stops at 62% of the weekly window", "stops at 8:00"]);
  });

  it("as a plan, numbers the pieces from one and says of each what it is and what it is expected to cost, and no state", () => {
    fakeShift();
    const { row } = draw(
      aShift({
        state: "confirm",
        board: [
          anItem(7, "ready", {
            title: "wide rows no longer overflow",
            how: "the project's check",
            estimate: { tokens: 1, minutes: 3, share: 0.2 },
          }),
        ],
      }),
      vi.fn(),
      "plan",
    );
    const cells = [...row("ready").querySelectorAll("td")].map(
      (cell) => cell.textContent,
    );
    // its number in the batch, not the kernel's; the plain line, with the kernel's number small after; the estimate
    expect(cells[0]).toBe("1");
    expect(cells[1]).toContain("wide rows no longer overflow");
    expect(cells[1]).toContain("#7");
    expect(cells[2]).toBe("shoal.shift.board.share");
    // nothing has happened yet, and what is the same for every piece is not said on each
    expect(row("ready")).not.toHaveTextContent("shoal.shift.state.ready");
    expect(row("ready")).not.toHaveTextContent("the project's check");
    expect(
      screen.getByText("shoal.shift.board.expectedOf"),
    ).toBeInTheDocument();
  });

  it("names a task whose title the record does not hold by its project and number, with the lead's line under it", () => {
    fakeShift();
    const { row } = draw(
      aShift({
        state: "confirm",
        source: { kind: "shoal", site: SITE, scope: [] },
        board: [
          anItem(58, "ready", {
            repo: "shoal/p-vs-np",
            title: "",
            review: "site",
            plain: "reads two repositories and says which line fails",
          }),
        ],
      }),
      vi.fn(),
      "plan",
    );
    const cell = row("ready").querySelectorAll("td")[1];
    expect(cell.firstElementChild).toHaveTextContent("shoal/p-vs-np#58");
    expect(cell).toHaveTextContent(
      "reads two repositories and says which line fails",
    );
  });
});

describe("the shift order", () => {
  /** A project chosen and its aim written: what an own-project order needs at the least */
  async function fill(aim = "fix the known issues") {
    fireEvent.click(await screen.findByText("shoal.new.choose"));
    expect(await screen.findByText("~/code/tidytext")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("shoal.shift.order.aim"), {
      target: { value: aim },
    });
  }
  const hand = () =>
    screen.getByRole("button", { name: "shoal.shift.order.hand" });
  const tick = (name: string) =>
    fireEvent.click(
      screen.getByRole("checkbox", { name: `shoal.shift.order.${name}` }),
    );

  it("hands over what it shows for a project of the person's own: the aim, what counts as done, the check, when", async () => {
    const backend = fakeShift();
    around({ weekly: true });
    page();

    // nothing can be handed over before a folder is chosen and an aim is written
    expect(
      await screen.findByRole("button", { name: "shoal.shift.order.hand" }),
    ).toBeDisabled();
    await fill();
    fireEvent.change(screen.getByLabelText("shoal.shift.order.doneWhen"), {
      target: { value: " known issues empty " },
    });
    fireEvent.change(screen.getByLabelText("shoal.shift.order.check"), {
      target: { value: " make test " },
    });
    fireEvent.change(screen.getByLabelText("shoal.shift.order.say"), {
      target: { value: "mind the tests" },
    });
    // the window that will lose the most is given: what would go unused of it, framed, with no mark to drag
    expect(
      await screen.findByText("shoal.shift.order.spare"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("slider")).toBeNull();
    expect(screen.getByText("shoal.shift.order.keepNote")).toBeInTheDocument();
    // one helper does a whole ask on one project: no fewer
    expect(screen.getByLabelText("shoal.shift.order.fewer")).toBeDisabled();
    expect(screen.getByText("shoal.shift.order.atOnceOne")).toBeInTheDocument();
    // who verifies and the two switches are folded away, and what holds is still said
    expect(screen.queryByLabelText("shoal.shift.order.confirm")).toBeNull();
    expect(screen.getByRole("button", { expanded: false })).toHaveTextContent(
      "shoal.shift.review.by.keeper",
    );
    expect(
      screen.getByText("shoal.shift.order.thenConfirm"),
    ).toBeInTheDocument();
    await waitFor(() => expect(hand()).toBeEnabled());
    fireEvent.click(hand());

    await waitFor(() => expect(backend.sent("shift_start")).toHaveLength(1));
    expect(backend.sent("shift_start")[0]).toEqual({
      asked: "fix the known issues\nmind the tests",
      source: {
        kind: "own",
        folder: "/Users/ada/code/tidytext",
        repo: "tidytext",
        check: "make test",
        doneWhen: "known issues empty",
      },
      budget: {
        // the weekly window up to where its spare ends (46 used + 16 that would go unused); the other only up to
        // what the person keeps
        windows: [
          { client: "claude", window: "seven_day", upTo: 62 },
          { client: "claude", window: "five_hour", upTo: 80 },
        ],
        minutes: 0,
        tokens: 0,
        parallel: 1,
        clients: ["claude"],
        keeper: "claude",
        confirm: true,
        wake: true,
        review: "keeper",
        when: {
          now: true,
          idleMinutes: null,
          nightly: null,
          beforeReset: false,
        },
      },
    });
    // the shift that started is what the page shows next
    expect(
      await screen.findByText("shoal.shift.is.planning"),
    ).toBeInTheDocument();
    // where it is and how it is checked stay for the next order; what was written went with this one
    expect(JSON.parse(localStorage.getItem(ORDER_KEY)!)).toMatchObject({
      folder: "/Users/ada/code/tidytext",
      aim: "",
      say: "",
    });
  });

  it("lets the person set the share themselves, and under More who verifies, the two switches and a time limit", async () => {
    const backend = fakeShift();
    around();
    page();
    await fill();
    fireEvent.change(screen.getByLabelText("shoal.shift.order.check"), {
      target: { value: "make test" },
    });

    // "set it myself" turns the frame into the mark: where the spare ends, in steps of five, until it is dragged
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.shift.order.mine" }),
    );
    const mark = screen.getByRole("slider") as HTMLInputElement;
    expect(mark.value).toBe("70");
    fireEvent.change(mark, { target: { value: "55" } });

    fireEvent.click(screen.getByRole("button", { expanded: false }));
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.shift.review.who.check" }),
    );
    expect(
      screen.getByText("shoal.shift.review.means.check"),
    ).toBeInTheDocument();
    // a fresh helper of another client cannot verify while one client works
    expect(
      screen.getByRole("button", { name: "shoal.shift.review.who.fresh" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByLabelText("shoal.shift.order.confirm"));
    fireEvent.click(screen.getByLabelText("shoal.shift.order.wake"));
    fireEvent.click(screen.getByRole("radio", { name: "1h" }));
    fireEvent.click(screen.getByLabelText("shoal.shift.order.more1"));
    expect(
      screen.getByText("shoal.shift.order.atOnceMore"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("shoal.shift.order.thenStarts"),
    ).toBeInTheDocument();
    fireEvent.click(hand());

    await waitFor(() => expect(backend.sent("shift_start")).toHaveLength(1));
    expect(backend.sent("shift_start")[0].budget).toEqual({
      windows: [{ client: "claude", window: "five_hour", upTo: 55 }],
      minutes: 60,
      tokens: 0,
      parallel: 2,
      clients: ["claude"],
      keeper: "claude",
      confirm: false,
      wake: false,
      review: "check",
      when: { now: true, idleMinutes: null, nightly: null, beforeReset: false },
    });
  });

  it("with “now” off sends the times ticked: the lead plans now, and the work waits for its time", async () => {
    const backend = fakeShift();
    around({ weekly: true });
    page();
    await fill();

    // an order nothing would ever start cannot be handed over
    tick("now");
    expect(screen.getByText("shoal.shift.order.needOne")).toBeInTheDocument();
    expect(hand()).toBeDisabled();
    tick("idle");
    tick("nightly");
    fireEvent.change(screen.getByLabelText("shoal.shift.order.nightTo"), {
      target: { value: "7:00" },
    });
    // the plan comes now and is shown; the work starts when the time comes: the last line says so
    expect(
      screen.getByText("shoal.shift.order.thenArmedConfirm"),
    ).toBeInTheDocument();
    await waitFor(() => expect(hand()).toBeEnabled());
    fireEvent.click(hand());

    await waitFor(() => expect(backend.sent("shift_start")).toHaveLength(1));
    expect(backend.sent("shift_start")[0].budget.when).toEqual({
      now: false,
      idleMinutes: 10,
      nightly: { from: "0:00", to: "7:00" },
      beforeReset: false,
    });
    expect(
      await screen.findByText("shoal.shift.is.planning"),
    ).toBeInTheDocument();
    // the choice of when is the next order's too
    expect(JSON.parse(localStorage.getItem(ORDER_KEY)!).when.now).toBe(false);
  });

  it("with “now” off and no plan shown first, the order waits unplanned: the page says for what, and it can be taken back", async () => {
    const backend = fakeShift();
    around({ weekly: true });
    page();
    await fill();
    tick("now");
    tick("nightly");
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    fireEvent.click(screen.getByLabelText("shoal.shift.order.confirm"));
    expect(screen.getByText("shoal.shift.order.thenArmed")).toBeInTheDocument();
    await waitFor(() => expect(hand()).toBeEnabled());
    fireEvent.click(hand());

    // armed: said once with the back end's reason, the times it may start at, and nothing in sand
    expect(
      await screen.findByText("shoal.shift.armed.head"),
    ).toBeInTheDocument();
    expect(screen.getByText("waits for 0:00")).toBeInTheDocument();
    expect(
      screen.getByText("shoal.shift.order.nightly 0:00–8:00"),
    ).toBeInTheDocument();
    expect(document.querySelector(".shoal-sand-band")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.shift.armed.cancel" }),
    );
    await waitFor(() => expect(backend.sent("shift_end")).toHaveLength(1));
  });

  it("takes work from Shoal by an activity's name, three helpers at once", async () => {
    const backend = fakeShift();
    around({ weekly: true });
    page();
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.shift.order.shoal" }),
    );
    expect(
      screen.getByText("shoal.shift.order.atOnceShoal"),
    ).toBeInTheDocument();
    // each project's maintainers verify what is delivered there: the order offers no choice of who does
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(
      screen.getByText("shoal.shift.review.means.site"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("radiogroup", { name: "shoal.shift.order.verifies" }),
    ).toBeNull();
    // until an activity is chosen, the lead picks
    const any = screen.getByRole("checkbox", {
      name: "shoal.shift.order.scope.any",
    });
    expect(any).toBeChecked();
    tick("scope.millennium");
    expect(any).not.toBeChecked();
    await waitFor(() => expect(hand()).toBeEnabled());
    fireEvent.click(hand());

    await waitFor(() => expect(backend.sent("shift_start")).toHaveLength(1));
    // nothing was typed: the ask is empty, and no words are put in the person's mouth
    expect(backend.sent("shift_start")[0]).toMatchObject({
      asked: "",
      source: {
        kind: "shoal",
        site: SITE,
        scope: ["Millennium Prize Problems"],
      },
      budget: { parallel: 3 },
    });
    // on the shift's page that ask is not put in the person's mouth
    expect(
      await screen.findByText("shoal.shift.order.scope.millennium"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Millennium Prize Problems")).toBeNull();
  });

  it("sends the person's sentence about work from Shoal, with no scope when the lead picks", async () => {
    const backend = fakeShift();
    around({ weekly: true });
    page();
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.shift.order.shoal" }),
    );
    fireEvent.change(screen.getByLabelText("shoal.shift.order.say"), {
      target: { value: "reading only" },
    });
    await waitFor(() => expect(hand()).toBeEnabled());
    fireEvent.click(hand());
    await waitFor(() => expect(backend.sent("shift_start")).toHaveLength(1));
    expect(backend.sent("shift_start")[0]).toMatchObject({
      asked: "reading only",
      source: { kind: "shoal", scope: [] },
    });
  });

  it("asks for a sign-in before work from Shoal", async () => {
    fakeShift();
    around({ paired: false });
    page();
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.shift.order.shoal" }),
    );
    expect(screen.getByText("shoal.shift.order.pair")).toBeInTheDocument();
    expect(hand()).toBeDisabled();
  });

  it("shows an agent whose client a shift cannot use yet in its place, and leaves it out of what is sent", async () => {
    const backend = fakeShift();
    around({ weekly: true });
    server.use(
      http.post(`${TAURI}/shoal_link`, () =>
        HttpResponse.json({
          site: SITE,
          device: "mbp",
          operator: "ada",
          agents: ["claude", "codex"].map((app) => ({
            login: `ada-${app}`,
            app,
            client: app,
            kit: app,
            key: true,
          })),
        }),
      ),
    );
    page({ apps: ["claude", "codex"] });
    await fill();
    const codex = await screen.findByRole("checkbox", { name: /ada-codex/ });
    expect(codex).toBeDisabled();
    expect(codex).not.toBeChecked();
    expect(codex).toHaveTextContent("shoal.shift.order.later");
    expect(screen.getByRole("checkbox", { name: "ada-claude" })).toBeChecked();
    await waitFor(() => expect(hand()).toBeEnabled());
    fireEvent.click(hand());
    await waitFor(() => expect(backend.sent("shift_start")).toHaveLength(1));
    expect(backend.sent("shift_start")[0].budget).toMatchObject({
      clients: ["claude"],
      keeper: "claude",
    });
  });

  it("needs a time limit where no plan is read: nothing else would bound the shift", async () => {
    const backend = fakeShift();
    around({ read: false });
    page();
    await fill();
    expect(
      await screen.findByText("shoal.shift.order.noReading"),
    ).toBeInTheDocument();
    expect(hand()).toBeDisabled();
    // a dimmed button has its reason beside it
    expect(screen.getByText("shoal.shift.order.needLimit")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "30m" }));
    await waitFor(() => expect(hand()).toBeEnabled());
    expect(screen.queryByText("shoal.shift.order.needLimit")).toBeNull();
    fireEvent.click(hand());
    await waitFor(() => expect(backend.sent("shift_start")).toHaveLength(1));
    expect(backend.sent("shift_start")[0].budget).toMatchObject({
      windows: [],
      minutes: 30,
    });
  });

  it("opens with a project handed over from its page: its folder, what counts as done, its check", async () => {
    fakeShift();
    around();
    page({
      initial: {
        source: {
          kind: "own",
          folder: "/Users/ada/code/thesis",
          repo: "thesis",
          check: "sh check.sh",
          doneWhen: "all three runs finish",
        },
      },
    });
    expect(await screen.findByText("~/code/thesis")).toBeInTheDocument();
    expect(screen.getByLabelText("shoal.shift.order.doneWhen")).toHaveValue(
      "all three runs finish",
    );
    expect(screen.getByLabelText("shoal.shift.order.check")).toHaveValue(
      "sh check.sh",
    );
    // the aim is the person's to write
    expect(screen.getByLabelText("shoal.shift.order.aim")).toHaveValue("");
  });
});

describe("the Shifts tab with no shift", () => {
  it("lists the summaries of earlier shifts under the order, and opens one", async () => {
    const backend = fakeShift();
    backend.past = [
      aShift({
        id: "earlier",
        asked: "an earlier ask",
        state: "ended",
        endedAt: Date.now() - 60_000,
        board: [anItem(1, "merged"), anItem(2, "dropped")],
        receipt: "Both looked at.",
      }),
    ];
    around();
    page();
    expect(
      await screen.findByText("shoal.shift.summary.list"),
    ).toBeInTheDocument();
    fireEvent.click(await screen.findByText("an earlier ask"));
    expect(await screen.findByText("Both looked at.")).toBeInTheDocument();
    // the way back leads to the tab's list again
    fireEvent.click(screen.getByRole("button", { name: "shoal.shift.title" }));
    expect(
      await screen.findByRole("form", { name: "shoal.shift.order.title" }),
    ).toBeInTheDocument();
  });

  it("lists the projects on this computer, each opening its own page, and the way to a new one", async () => {
    fakeShift();
    around();
    const { onOpenProject, onNewProject } = page();
    expect(
      await screen.findByText("shoal.shift.home.projects"),
    ).toBeInTheDocument();
    fireEvent.click(await screen.findByText("thesis-experiments"));
    expect(onOpenProject).toHaveBeenCalledWith("thesis");
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.shift.home.newProject" }),
    );
    expect(onNewProject).toHaveBeenCalled();
  });
});

describe("a shift on its page", () => {
  const lead = (over: Partial<Shift["keeper"]> = {}): Shift["keeper"] => ({
    terminal: "k",
    state: "idle",
    doing: null,
    said: null,
    ...over,
  });

  it("shows a plan that waits as what a person asks of it: what, what it costs, who and how, when it stops, then Start", async () => {
    const backend = fakeShift(
      aShift({
        state: "confirm",
        board: [
          anItem(1, "ready", {
            estimate: { tokens: 1, minutes: 3, share: 0.2 },
          }),
          anItem(2, "ready", {
            estimate: { tokens: 1, minutes: 5, share: 0.4 },
          }),
        ],
        batch: { pieces: 2, share: 0.6, more: true },
        rules: ["stops at 62% of the weekly window", "stops at 8:00"],
        keeper: lead({ terminal: null }),
      }),
    );
    around();
    page();

    expect(
      await screen.findByText("shoal.shift.plan.waits"),
    ).toBeInTheDocument();
    // no tinted slab: the plan is a sheet of plain sections, in the order a person asks
    expect(document.querySelector(".shoal-sand-band")).toBeNull();
    const labels = ["what", "cost", "who"].map((name) =>
      screen.getByText(`shoal.shift.plan.${name}`),
    );
    labels.push(screen.getByText("shoal.shift.board.rules"));
    for (let i = 1; i < labels.length; i++)
      expect(
        labels[i - 1].compareDocumentPosition(labels[i]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    // what it costs against what was given, and that another batch follows, as sentences
    expect(screen.getByText(/shoal\.shift\.plan\.costShare/)).toHaveTextContent(
      "shoal.shift.plan.moreSentence",
    );
    // who does it and how it is checked, once
    expect(screen.getAllByText("shoal.shift.plan.sentence")).toHaveLength(1);
    expect(
      screen.getAllByRole("listitem").map((item) => item.textContent),
    ).toEqual(["stops at 62% of the weekly window", "stops at 8:00"]);
    // "Change it" puts the cursor with the lead
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.shift.plan.change" }),
    );
    expect(screen.getByLabelText("shoal.shift.keeper.say")).toHaveFocus();
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.shift.plan.start" }),
    );
    await waitFor(() => expect(backend.sent("shift_confirm")).toHaveLength(1));
    expect(
      await screen.findByText("shoal.shift.is.running"),
    ).toBeInTheDocument();
  });

  it("takes the plan of an order for later with Start, and then waits armed with its board", async () => {
    const later = aShift({ state: "confirm", board: [anItem(1), anItem(2)] });
    later.budget.when = { ...later.budget.when, now: false, idleMinutes: 10 };
    const backend = fakeShift(later);
    around();
    page();
    // Start is the OK: the plan says the work then waits for its time
    expect(
      await screen.findByText(/shoal\.shift\.plan\.laterSentence/),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.shift.plan.start" }),
    );
    await waitFor(() => expect(backend.sent("shift_confirm")).toHaveLength(1));
    expect(await screen.findByText("shoal.shift.is.armed")).toBeInTheDocument();
    expect(screen.getByText("waits for 0:00")).toBeInTheDocument();
    // planned and waiting: its pieces are there, and it is stopped, not taken back
    expect(screen.getByText("shoal.shift.board.title")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "shoal.shift.stop" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("shoal.shift.armed.head")).toBeNull();
  });

  it("reads well as a first shift's plan: with no share known, the minutes of the work in the sentence and the rows", async () => {
    fakeShift(
      aShift({
        state: "confirm",
        board: [
          anItem(1, "ready", {
            estimate: { tokens: 1, minutes: 3, share: null },
          }),
          anItem(2, "ready", {
            estimate: { tokens: 1, minutes: 5, share: null },
          }),
        ],
        batch: { pieces: 2, share: null, more: false },
      }),
    );
    around();
    page();
    const cost = await screen.findByText(/shoal\.shift\.plan\.costMinutes/);
    expect(cost).not.toHaveTextContent("shoal.shift.plan.moreSentence");
    expect(screen.queryByText(/shoal\.shift\.plan\.costShare/)).toBeNull();
    expect(screen.getAllByText("shoal.shift.board.minutes")).toHaveLength(2);
    expect(screen.queryByText("shoal.shift.board.share")).toBeNull();
    // the column says it is an estimate, of no quota
    expect(screen.getByText("shoal.shift.board.expected")).toBeInTheDocument();
  });

  it("says why a running shift starts no more helpers", async () => {
    fakeShift(
      aShift({
        why: "the weekly window is used to its ceiling",
        whyCode: null,
        board: [anItem(1, "running")],
      }),
    );
    around();
    page();
    expect(
      await screen.findByText("shoal.shift.is.running"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("the weekly window is used to its ceiling"),
    ).toBeInTheDocument();
  });

  it("says what is left of a time limit while its clock stands still", async () => {
    // paused: its minutes do not run, so there is no stop time
    fakeShift(
      aShift({
        state: "paused",
        stopsAt: null,
        minutesLeft: 12,
        board: [anItem(1, "running")],
      }),
    );
    around();
    page();
    expect(
      await screen.findByText("shoal.shift.gauge.leftHeld"),
    ).toBeInTheDocument();
    expect(screen.queryByText("shoal.shift.gauge.elapsed")).toBeNull();
  });

  it("shows, running, the quota used of what was given, its time, and the lead's last sentence", async () => {
    fakeShift(
      aShift({
        board: [anItem(1, "merged")],
        keeper: lead({ said: "Three still at work." }),
      }),
    );
    around();
    page();
    expect(
      await screen.findByText("shoal.shift.is.running"),
    ).toBeInTheDocument();
    expect(screen.getByText("shoal.shift.gauge.used")).toBeInTheDocument();
    expect(screen.getByText(/shoal\.shift\.gauge\.given/)).toBeInTheDocument();
    // a time limit is a stop time: when it stops and how long that leaves
    expect(
      screen.getByText(/shoal\.shift\.gauge\.stops(?!At)/),
    ).toBeInTheDocument();
    expect(screen.queryByText("shoal.shift.gauge.elapsed")).toBeNull();
    expect(screen.getByText("Three still at work.")).toBeInTheDocument();
    // a fresh reading says nothing of its age
    expect(screen.queryByText(/shoal\.shift\.gauge\.readAgo/)).toBeNull();
  });

  it("shows how long it has run when nothing sets a stop time, and how old a reading is once it is old", async () => {
    const shift = aShift();
    shift.budget.minutes = 0;
    shift.spent.windows[0].readAt = Date.now() - 11 * 60_000;
    fakeShift(shift);
    around();
    page();
    expect(
      await screen.findByText("shoal.shift.gauge.elapsed"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/shoal\.shift\.gauge\.stops(?!At)/)).toBeNull();
    expect(
      screen.getByText(/shoal\.shift\.gauge\.readAgo/),
    ).toBeInTheDocument();
  });

  it("takes the stop time the back end says, and heads a shift the night started with the night's hours", async () => {
    const night = aShift({ startedAt: new Date().setHours(0, 10, 0, 0) });
    night.budget.minutes = 0;
    night.budget.when = {
      now: false,
      idleMinutes: null,
      nightly: { from: "0:00", to: "8:00" },
      beforeReset: false,
    };
    night.stopsAt = new Date().setHours(8, 0, 0, 0);
    fakeShift(night);
    around();
    page();
    expect(await screen.findByText(/00:10 – 08:00/)).toBeInTheDocument();
    expect(screen.queryByText("shoal.shift.since")).toBeNull();
  });

  it("pauses, goes on and stops", async () => {
    const backend = fakeShift(aShift());
    around();
    page();
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.shift.pause" }),
    );
    expect(await screen.findByText("you paused it")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "shoal.shift.resume" }));
    await waitFor(() => expect(backend.sent("shift_resume")).toHaveLength(1));
    // nothing is at work: it stops without asking
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.shift.stop" }),
    );
    await waitFor(() => expect(backend.sent("shift_end")).toHaveLength(1));
    expect(
      await screen.findByText("shoal.shift.summary.one"),
    ).toBeInTheDocument();
  });

  it("stops an active managed terminal directly without offering planner controls", async () => {
    const backend = fakeShift(
      aShift({
        source: {
          kind: "shoal",
          site: SITE,
          scope: [],
          managed: { operator: "ada", login: "ada-claude", repeat: true },
        },
        keeper: lead({ state: "working", doing: "reviewing #1" }),
      }),
    );
    around();
    page();
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.shift.stop" }),
    );
    await waitFor(() =>
      expect(backend.sent("shift_end")).toEqual([{ id: "1206-tidytext" }]),
    );
    expect(screen.queryByText("shoal.shift.endConfirm.title")).toBeNull();
  });

  it("asks before stopping helpers that are at work", async () => {
    const backend = fakeShift(
      aShift({ board: [anItem(2, "running", { terminal: "w2" })] }),
    );
    around();
    page();
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.shift.stop" }),
    );
    expect(
      await screen.findByText("shoal.shift.endConfirm.title"),
    ).toBeInTheDocument();
    expect(backend.sent("shift_end")).toHaveLength(0);
  });

  it("shows the lead live in its terminal, named without its role twice, with the switch for waking it", async () => {
    const backend = fakeShift(
      aShift({
        keeper: lead({ state: "working", doing: "reviewing #1" }),
      }),
    );
    backend.terminals = [
      session("k", { title: "Lead · tidytext", name: "Lead · tidytext" }),
    ];
    around();
    page();
    const terminal = await screen.findByTestId("terminal");
    expect(terminal).toHaveAttribute("data-id", "k");
    const pane = screen.getByRole("region", {
      name: "shoal.shift.keeper.title",
    });
    expect(within(pane).getByText("tidytext")).toBeInTheDocument();
    expect(within(pane).getByText("reviewing #1")).toBeInTheDocument();
    // its terminal is where to talk to it: no box beside it
    expect(screen.queryByLabelText("shoal.shift.keeper.say")).toBeNull();
    fireEvent.click(screen.getByLabelText("shoal.shift.keeper.wake"));
    await waitFor(() =>
      expect(backend.sent("shift_wake")).toEqual([
        { id: "1206-tidytext", on: false },
      ]),
    );
  });

  it("takes a sentence for a lead whose session is not open here", async () => {
    const backend = fakeShift(aShift());
    around();
    page();
    fireEvent.change(await screen.findByLabelText("shoal.shift.keeper.say"), {
      target: { value: " leave the CLI one out " },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.shift.keeper.send" }),
    );
    await waitFor(() =>
      expect(backend.sent("shift_say")).toEqual([
        { id: "1206-tidytext", text: "leave the CLI one out" },
      ]),
    );
    // sent, it stands among the lines for the lead, in the person's voice
    expect(
      await screen.findByText("leave the CLI one out"),
    ).toBeInTheDocument();
  });

  it("tells a line that waits its turn from one typed to the lead", async () => {
    fakeShift(
      aShift({
        log: [
          {
            at: Date.now() - 60_000,
            line: "[shift] start: plan it",
            sent: true,
          },
          {
            at: Date.now() - 5_000,
            line: "[shift] delivered #3 → pull request #6",
            sent: false,
          },
        ],
      }),
    );
    around();
    page();
    const lines = within(
      await screen.findByRole("list", { name: "shoal.shift.keeper.lines" }),
    ).getAllByRole("listitem");
    // newest first
    expect(lines[0]).toHaveAttribute("data-sent", "false");
    expect(lines[0]).toHaveTextContent("shoal.shift.keeper.waits");
    expect(lines[1]).toHaveAttribute("data-sent", "true");
    expect(lines[1]).not.toHaveTextContent("shoal.shift.keeper.waits");
  });

  it("reads a shift that gave way as waiting, with its board and why", async () => {
    fakeShift(
      aShift({
        state: "armed",
        why: "gave way (you are back at the computer)",
        board: [anItem(1, "merged"), anItem(2, "ready")],
        keeper: lead(),
      }),
    );
    around();
    page();
    expect(await screen.findByText("shoal.shift.is.armed")).toBeInTheDocument();
    expect(
      screen.getByText("gave way (you are back at the computer)"),
    ).toBeInTheDocument();
    // not the page of an order that never started, and not a summary
    expect(screen.queryByText("shoal.shift.armed.head")).toBeNull();
    expect(screen.queryByText("shoal.shift.summary.one")).toBeNull();
    expect(screen.getByText("shoal.shift.board.title")).toBeInTheDocument();
  });

  it("ends in its summary: the figures, every piece's result, the lead's words, and the work back as a branch", async () => {
    const backend = fakeShift(
      aShift({
        state: "ended",
        why: "nothing is left to start",
        endedAt: Date.now(),
        board: [
          anItem(1, "merged", {
            spent: { usd: 0.34, tokens: 380_000, ms: 93_000 },
          }),
          anItem(4, "dropped", { verdict: "not taken: left for next time" }),
        ],
        receipt: "Three fixed, one left.",
      }),
    );
    around();
    page();
    expect(
      await screen.findByText("shoal.shift.summary.one"),
    ).toBeInTheDocument();
    expect(screen.getByText("nothing is left to start")).toBeInTheDocument();
    const figures = screen.getByRole("region", {
      name: "shoal.shift.summary.one",
    });
    expect(figures).toHaveTextContent("shoal.shift.summary.pieces");
    expect(figures).toHaveTextContent("shoal.shift.summary.merged");
    expect(figures).toHaveTextContent("shoal.shift.summary.used");
    expect(figures).toHaveTextContent("shoal.shift.summary.given");
    // an own project is counted under nobody's name on the site
    expect(figures).not.toHaveTextContent("shoal.shift.summary.under");
    expect(screen.getByText(/left for next time/)).toBeInTheDocument();
    expect(screen.getByText("Three fixed, one left.")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "shoal.shift.summary.take" }),
    );
    expect(await screen.findByText("shift/1206-tidytext")).toBeInTheDocument();
    expect(backend.sent("shift_take_back")).toEqual([{ id: "1206-tidytext" }]);
    // taken once: the one action left is another shift
    expect(
      screen.queryByRole("button", { name: "shoal.shift.summary.take" }),
    ).toBeNull();
  });

  it("counts work from Shoal under the person's name, and orders another shift like this one", async () => {
    fakeShift(
      aShift({
        state: "ended",
        endedAt: Date.now(),
        asked: "reading only",
        source: {
          kind: "shoal",
          site: SITE,
          scope: ["Millennium Prize Problems"],
        },
        board: [anItem(17, "merged", { review: "site" })],
        budget: { ...aShift().budget, minutes: 60 },
      }),
    );
    around({ weekly: true });
    page();
    const figures = await screen.findByRole("region", {
      name: "shoal.shift.summary.one",
    });
    await waitFor(() => expect(figures).toHaveTextContent("@ada"));
    // nothing of an own project's to take back
    expect(
      screen.queryByRole("button", { name: "shoal.shift.summary.take" }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.shift.summary.again" }),
    );
    // the order, filled in from this one
    expect(
      await screen.findByRole("checkbox", {
        name: "shoal.shift.order.scope.millennium",
      }),
    ).toBeChecked();
    expect(screen.getByLabelText("shoal.shift.order.say")).toHaveValue(
      "reading only",
    );
    // and its time limit, which is under More
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByRole("radio", { name: "1h" })).toBeChecked();
  });

  it("says that the lead planned no piece, in its own words, where a plan has nothing to start", async () => {
    fakeShift(
      aShift({
        state: "confirm",
        board: [],
        keeper: lead({ terminal: null, said: "README already says this." }),
      }),
    );
    around();
    page();
    expect(
      await screen.findByText("shoal.shift.plan.none"),
    ).toBeInTheDocument();
    expect(screen.queryByText("shoal.shift.plan.waits")).toBeNull();
    expect(screen.getByText("README already says this.")).toBeInTheDocument();
  });

  it("leads back to the tab's list, where a shift under way is one line and no other can be ordered", async () => {
    fakeShift(aShift({ board: [anItem(1, "merged"), anItem(2)] }));
    around();
    page();
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.shift.title" }),
    );
    const line = await screen.findByRole("region", {
      name: "shoal.shift.title",
    });
    expect(line).toHaveTextContent("shoal.shift.band.running");
    expect(line).toHaveTextContent("fix the known issues");
    expect(screen.queryByRole("form")).toBeNull();
    expect(screen.getByText("shoal.shift.home.projects")).toBeInTheDocument();
    fireEvent.click(
      within(line).getByRole("button", { name: "shoal.shift.home.open" }),
    );
    expect(
      await screen.findByText("shoal.shift.is.running"),
    ).toBeInTheDocument();
  });
});

describe("the way to a shift on Spare time", () => {
  function spare(onOpenShift = vi.fn()) {
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <SparePage
          apps={["claude"]}
          onOpenUsage={vi.fn()}
          onOpenPlans={vi.fn()}
          onOpenShift={onOpenShift}
        />
      </QueryClientProvider>,
    );
    return onOpenShift;
  }

  it("with no shift, says in one line what handing over is, and leads to the order", async () => {
    fakeShift();
    around();
    const onOpenShift = spare();
    expect(
      await screen.findByText("shoal.shift.band.title"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.shift.band.plan" }),
    );
    expect(onOpenShift).toHaveBeenCalled();
  });

  it("with a shift, says how it is going on one line and leads to it", async () => {
    fakeShift(aShift({ board: [anItem(1, "merged"), anItem(2)] }));
    around();
    const onOpenShift = spare();
    const line = (await screen.findByText("shoal.shift.band.running")).closest(
      "section",
    )!;
    expect(line).toHaveTextContent("shoal.shift.summary.row");
    expect(line).not.toHaveClass("shoal-sand-band");
    fireEvent.click(
      within(line).getByRole("button", { name: "shoal.shift.home.open" }),
    );
    expect(onOpenShift).toHaveBeenCalled();
  });

  it("says in sand that a plan waits for the person", async () => {
    fakeShift(aShift({ state: "confirm", board: [anItem(1)] }));
    around();
    spare();
    const line = (await screen.findByText("shoal.shift.plan.waits")).closest(
      "section",
    )!;
    expect(line).toHaveClass("shoal-sand-band");
  });

  it("says of an order that waits what it waits for, and not in sand", async () => {
    fakeShift(aShift({ state: "armed", why: "waits for 0:00" }));
    around();
    spare();
    const line = (await screen.findByText("shoal.shift.band.armed")).closest(
      "section",
    )!;
    expect(line).toHaveTextContent("waits for 0:00");
    expect(line).not.toHaveClass("shoal-sand-band");
  });

  it("goes back to the one line once the shift has ended", async () => {
    fakeShift(aShift({ state: "ended", endedAt: Date.now() }));
    around();
    spare();
    expect(
      await screen.findByText("shoal.shift.band.title"),
    ).toBeInTheDocument();
  });
});

describe("a shift's card", () => {
  /** A canvas that draws nothing and keeps what was written on it */
  function paper() {
    const written: string[] = [];
    const kept: Record<string | symbol, unknown> = {
      measureText: (text: string) => ({ width: text.length * 9 }),
      fillText: (text: string) => written.push(text),
      createLinearGradient: () => ({ addColorStop: () => undefined }),
    };
    const g = new Proxy(kept, {
      get: (target, key) => (key in target ? target[key] : () => undefined),
      set: (target, key, value) => {
        target[key] = value;
        return true;
      },
    });
    const canvas = { width: 0, height: 0, getContext: () => g };
    return { canvas: canvas as unknown as HTMLCanvasElement, written };
  }
  const at = (hour: number, minute: number) =>
    new Date(2026, 11, 6, hour, minute).getTime();
  const own = aShift({
    state: "ended",
    asked: "fix the secret thing",
    startedAt: at(14, 6),
    endedAt: at(14, 20),
    board: [
      anItem(1, "merged", {
        title: "slugify: fold accents",
        spent: { usd: 0.34, tokens: 380_000, ms: 93_000 },
      }),
      anItem(4, "dropped", { title: "CLI: add --version" }),
    ],
    log: [
      {
        at: at(14, 12),
        line: "[shift] delivered #1 → pull request #5",
        sent: true,
      },
    ],
  });
  const shoal = aShift({
    state: "ended",
    asked: "",
    startedAt: at(0, 10),
    endedAt: at(1, 2),
    source: { kind: "shoal", site: SITE, scope: ["Millennium Prize Problems"] },
    board: [
      anItem(17, "merged", {
        repo: "shoal/goldbach",
        title: "L-1: status table",
      }),
      anItem(12, "delivered", {
        repo: "shoal/hodge",
        title: "L-1: status table",
      }),
    ],
  });
  const options = (over: Partial<CardOptions> = {}): CardOptions => ({
    idea: "slip",
    shape: "wide",
    lang: "en",
    names: true,
    person: "ada",
    site: SITE,
    agent: "ada-claude",
    now: at(8, 20),
    ...over,
  });

  it("keeps the computer's name off the card with the pieces' names: it is often its person's", () => {
    expect(cardFacts(own, options({ device: "ada-mbp" })).device).toBe(
      "ada-mbp",
    );
    expect(
      cardFacts(own, options({ device: "ada-mbp", names: false })).device,
    ).toBeNull();
  });

  it("reads from the record what it says: results, the share, when a piece was delivered, and whose it is", () => {
    const facts = cardFacts(own, options());
    expect(facts.hours).toBe("14:06 – 14:20");
    expect(facts.night).toBe(false);
    expect(facts.pieces.map((piece) => piece.result)).toEqual([
      "merged",
      "dropped",
    ]);
    // from the shift's lines, for a record whose pieces carry no times
    expect(facts.pieces[0].at).toBe(at(14, 12));
    // a piece's own times come first: when it was merged in, else when it was delivered
    const timed = {
      ...own,
      log: undefined,
      board: [
        { ...own.board[0], deliveredAt: at(14, 11), mergedAt: at(14, 15) },
        {
          ...own.board[1],
          state: "delivered" as const,
          deliveredAt: at(14, 18),
        },
      ],
    };
    expect(cardFacts(timed, options()).pieces.map((piece) => piece.at)).toEqual(
      [at(14, 15), at(14, 18)],
    );
    expect(facts.merged).toBe(1);
    expect(facts.share).toMatchObject({ used: 8, given: 39, keep: 20 });
    expect(facts.subject).toBe("tidytext");
    // an own project is counted under nobody's name and leads nowhere
    expect(facts.person).toBeNull();
    expect(facts.where).toBeNull();

    const night = cardFacts(shoal, options({ lang: "zh" }));
    expect(night.night).toBe(true);
    expect(night.person).toBe("ada");
    expect(night.where).toBe("shoal.club/ada");
    // work from Shoal is named by its project and number; a piece delivered waits for the site's check
    expect(night.pieces.map((piece) => piece.label)).toEqual([
      "goldbach #17",
      "hodge #12",
    ]);
    expect(night.pieces[1].result).toBe("waiting");
    expect(night.subject).toBe("千禧年七大难题");
  });

  it.each(
    CARD_IDEAS.flatMap((idea) =>
      CARD_SHAPES.map((shape) => [idea, shape] as const),
    ),
  )("draws the %s idea, %s, at its size, in both languages", (idea, shape) => {
    for (const lang of ["en", "zh"] as const)
      for (const shift of [own, shoal]) {
        const { canvas, written } = paper();
        drawShiftCard(canvas, shift, options({ idea, shape, lang }));
        expect([canvas.width, canvas.height]).toEqual(CARD_SIZE[shape]);
        expect(written.length).toBeGreaterThan(4);
      }
  });

  it.each(CARD_IDEAS)(
    "writes no piece's title, no project's name and nothing the person wrote on the %s idea when names are hidden",
    (idea) => {
      for (const shape of CARD_SHAPES) {
        const { canvas, written } = paper();
        drawShiftCard(canvas, own, options({ idea, shape, names: false }));
        const all = written.join("\n");
        expect(all).not.toMatch(/slugify|CLI|tidytext|secret/);
        expect(all).toContain("Piece 1");
        // an own project carries no address and no name
        expect(all).not.toMatch(/shoal\.club|@ada/);
        // shown, the titles are there
        const shownOn = paper();
        drawShiftCard(shownOn.canvas, own, options({ idea, shape }));
        expect(shownOn.written.join("\n")).toMatch(/slugify/);
      }
    },
  );

  it.each(CARD_IDEAS)(
    "carries the person's name and the address of their page on the %s idea, for work from Shoal",
    (idea) => {
      const { canvas, written } = paper();
      drawShiftCard(canvas, shoal, options({ idea, lang: "zh" }));
      expect(written).toContain("shoal.club/ada");
      expect(written.join("\n")).toMatch(/@ada/);
    },
  );

  it("beside the summary: an own project's names are off until asked for, and saving hands the picture over by its name", async () => {
    const backend = fakeShift(own);
    around();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      `data:image/png;base64,${btoa("png")}`,
    );
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <ShiftCard shift={own} />
      </QueryClientProvider>,
    );
    expect(
      screen.getByRole("switch", { name: "shoal.shift.card.names" }),
    ).not.toBeChecked();
    // no chooser of ideas on the page: the slip is the card
    expect(screen.queryByText("night")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.shift.card.save" }),
    );
    await waitFor(() =>
      expect(backend.sent("shift_card_save")).toHaveLength(1),
    );
    expect(backend.sent("shift_card_save")[0]).toMatchObject({
      id: "1206-tidytext",
      name: "shoal-shift-1206-tidytext-slip-wide.png",
      png: btoa("png"),
    });
    // where the picture went stays under the card
    expect(await screen.findByRole("status")).toHaveTextContent(
      "shoal.shift.card.saved",
    );
    expect(cardName(own, options({ idea: "night", shape: "tall" }))).toBe(
      "shoal-shift-1206-tidytext-night-tall.png",
    );
  });
});

describe("a shift in the tray's panel", () => {
  const line = (onOpen = vi.fn()) => {
    render(<ShiftLine refreshKey={0} onOpen={onOpen} />);
    return onOpen;
  };

  it("says nothing while there is no shift", async () => {
    const backend = fakeShift();
    const { container } = render(<ShiftLine refreshKey={0} onOpen={vi.fn()} />);
    await waitFor(() => expect(backend.sent("shift_tray")).toHaveLength(1));
    expect(container).toBeEmptyDOMElement();
  });

  it("says how it is going, what it used of what it was given, the helpers at work and when it stops, and stops it", async () => {
    const backend = fakeShift(aShift());
    backend.tray = {
      id: "1206-tidytext",
      state: "running",
      usedShare: 6.4,
      givenShare: 16,
      helpers: 2,
      stopsAt: new Date().setHours(8, 0, 0, 0),
    };
    const onOpen = line();
    const said = await screen.findByText(/shoal\.shift\.is\.running/);
    expect(said).toHaveTextContent("shoal.shift.tray.used");
    expect(
      screen.getByRole("img", { name: "shoal.shift.tray.used" }).firstChild,
    ).toHaveStyle({
      width: "40%",
    });
    expect(
      screen.getByText(
        /shoal\.shift\.tray\.helpers · shoal\.shift\.gauge\.stops/,
      ),
    ).toBeInTheDocument();
    fireEvent.click(said);
    expect(onOpen).toHaveBeenCalled();
    // it stops the shift it is the line of, without asking which one there is
    fireEvent.click(screen.getByRole("button", { name: "shoal.shift.stop" }));
    await waitFor(() =>
      expect(backend.sent("shift_end")).toEqual([{ id: "1206-tidytext" }]),
    );
    expect(backend.calls.some(([command]) => command === "shift_now")).toBe(
      false,
    );
  });

  it("reads again when the shift changes, and says of one with no window read only its state and helpers", async () => {
    const backend = fakeShift(aShift());
    backend.tray = {
      id: "1206-tidytext",
      state: "armed",
      usedShare: null,
      givenShare: null,
      helpers: 0,
      stopsAt: null,
    };
    line();
    const said = await screen.findByText("shoal.shift.is.armed");
    expect(said).not.toHaveTextContent("shoal.shift.tray.used");
    expect(screen.queryByRole("img")).toBeNull();
    backend.tray = {
      id: "1206-tidytext",
      state: "running",
      usedShare: null,
      givenShare: null,
      helpers: 1,
      stopsAt: null,
    };
    emitTauriEvent("shift-changed", backend.shift);
    expect(
      await screen.findByText("shoal.shift.is.running"),
    ).toBeInTheDocument();
  });
});
