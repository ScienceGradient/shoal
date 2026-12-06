import { http, HttpResponse } from "msw";
import type { TerminalInfo } from "@/lib/api/shoal";
import type { Shift, ShiftItem, ShiftStart, ShiftTray } from "@/shoal/shift";
import { server } from "./server";

const TAURI = "http://tauri.local";

/** A piece of a shift's board: ready, small, nothing known of it yet */
export const anItem = (
  n: number,
  state: ShiftItem["state"] = "ready",
  over: Partial<ShiftItem> = {},
): ShiftItem => ({
  n,
  repo: "ada/tidytext",
  title: `issue ${n}`,
  size: "s",
  after: [],
  state,
  branch: null,
  pull: null,
  check: null,
  review: "keeper",
  verdict: null,
  terminal: null,
  tries: 0,
  spent: null,
  url: null,
  estimate: null,
  how: null,
  ...over,
});

/** A shift on a project of the person's own, running, with nothing on its board */
export const aShift = (over: Partial<Shift> = {}): Shift => ({
  id: "1206-tidytext",
  asked: "fix the known issues",
  source: {
    kind: "own",
    folder: "/Users/ada/code/tidytext",
    repo: "ada/tidytext",
    check: "make test",
    doneWhen: null,
  },
  budget: {
    when: { now: true, idleMinutes: null, nightly: null, beforeReset: false },
    windows: [{ client: "claude", window: "five_hour", upTo: 70 }],
    minutes: 40,
    tokens: 0,
    parallel: 3,
    clients: ["claude"],
    keeper: "claude",
    confirm: true,
    wake: true,
    review: "keeper",
  },
  state: "running",
  why: null,
  startedAt: Date.now() - 400_000,
  endedAt: null,
  spent: {
    tokens: 1_680_000,
    usd: 2.03,
    ms: 600_000,
    keeper: { tokens: 860_000, usd: 1.18 },
    windows: [
      {
        client: "claude",
        window: "five_hour",
        from: 31,
        now: 39,
        upTo: 70,
        keep: 20,
        resetsAt: Date.now() + 3_600_000,
        readAt: Date.now() - 30_000,
      },
    ],
  },
  keeper: { terminal: null, state: "idle", doing: null, said: null },
  board: [],
  batch: { pieces: 0, share: null, more: false },
  rules: [],
  log: [],
  receipt: null,
  ...over,
});

/**
 * A stand-in for the backend's shift: what `shift_now` answers (a test changes `shift` as the backend would),
 * the commands the page sent it in `calls`, and each command's effect on the shift as the contract says it. The
 * app's terminals are `terminals`: the lead's and the helpers' sessions a test wants there.
 */
export function fakeShift(start: Shift | null = null) {
  const backend = {
    shift: start,
    past: [] as Shift[],
    terminals: [] as TerminalInfo[],
    /** What the tray's command answers */
    tray: null as ShiftTray | null,
    calls: [] as [command: string, args: any][],
    /** What the page sent with one command, in order */
    sent: (command: string) =>
      backend.calls
        .filter(([name]) => name === command)
        .map(([, args]) => args),
  };
  const change = (how: (shift: Shift) => Partial<Shift>) => () => {
    backend.shift = backend.shift && {
      ...backend.shift,
      ...how(backend.shift),
    };
    return backend.shift;
  };
  const answer = (command: string, work: (args: any) => unknown) =>
    http.post(`${TAURI}/${command}`, async ({ request }) => {
      const args = await request.json();
      backend.calls.push([command, args]);
      return HttpResponse.json(work(args) ?? null);
    });
  server.use(
    http.post(`${TAURI}/shift_now`, () => HttpResponse.json(backend.shift)),
    http.post(`${TAURI}/shift_past`, () => HttpResponse.json(backend.past)),
    http.post(`${TAURI}/shoal_terminals`, () =>
      HttpResponse.json(backend.terminals),
    ),
    answer("shift_start", ({ asked, source, budget }: ShiftStart) => {
      // the lead plans at once, unless the order is for later and its plan is not shown first: that one waits
      const waits = !budget.when.now && !budget.confirm;
      backend.shift = aShift({
        asked,
        source,
        budget,
        state: waits ? "armed" : "planning",
        why: waits ? "waits for 0:00" : null,
        startedAt: Date.now(),
      });
      return backend.shift;
    }),
    // Start takes the plan: the helpers begin, or wait for the order's time
    answer(
      "shift_confirm",
      change((shift) =>
        shift.budget.when.now
          ? { state: "running" }
          : { state: "armed", why: "waits for 0:00" },
      ),
    ),
    answer(
      "shift_pause",
      change(() => ({ state: "paused", why: "you paused it" })),
    ),
    answer(
      "shift_resume",
      change(() => ({ state: "running", why: null })),
    ),
    answer(
      "shift_end",
      change(() => ({
        state: "ended",
        why: "you stopped it",
        endedAt: Date.now(),
        receipt: "All done.",
      })),
    ),
    answer("shift_say", ({ text }: { text: string }) =>
      change((shift) => ({
        log: [
          ...(shift.log ?? []),
          { at: Date.now(), line: `[person] ${text}`, sent: true },
        ],
      }))(),
    ),
    answer("shift_wake", ({ on }: { on: boolean }) =>
      change((shift) => ({ budget: { ...shift.budget, wake: on } }))(),
    ),
    answer("shift_take_back", () => ({ branch: "shift/1206-tidytext" })),
    answer("shift_tray", () => backend.tray),
    answer("shift_card_save", ({ name }: { name: string }) => ({
      path: `/Users/ada/Pictures/Shoal/${name}`,
    })),
  );
  return backend;
}
