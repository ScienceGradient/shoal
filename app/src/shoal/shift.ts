// A shift (托管): a share of the spare quota handed over once. The person fills in an order: what to do, how much
// to spend, when. The lead (领班; `keeper` in the data) plans it as a board of pieces, helper sessions do them one
// piece each, and the app's backend keeps the budget. Everything here is read from the backend (`shift_*` commands,
// the `shift-changed` event); the page keeps no state of a shift of its own.

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import type { TerminalInfo } from "@/lib/api/shoal";
import { toast } from "@/lib/toast";
import type { TFunction } from "i18next";
import type { AppId } from "@/lib/api";
import { APP_DISPLAY_NAME } from "@/components/shell/AppGlyph";
import { windowLabel } from "./agents";
import { errorText } from "./errors";
import { sessionState } from "./sessions";

/** Where the work comes from: a project of the person's own, or tasks found on Shoal */
export type ShiftSource =
  | {
      kind: "own";
      folder: string;
      repo: string;
      check: string | null;
      /** What counts as done, in the person's words */
      doneWhen: string | null;
    }
  /** `scope` holds activity or project names; none: the lead picks */
  | {
      kind: "shoal";
      site: string;
      scope: string[];
      first?: string | null;
      singleTask?: boolean;
      reportAs?: string;
    };

/** What the scope chips of a Shoal order send: the activities' names on the site, by the chip's id */
export const SCOPES = [
  ["millennium", "Millennium Prize Problems"],
  ["open", "Open conjectures"],
  ["requests", "Requests"],
] as const;

/** The person's own sentence, its first line; null where they typed none (work from Shoal by its scope alone) */
export function ownWords(shift: Pick<Shift, "asked">): string | null {
  return shift.asked.trim() ? shift.asked.split("\n")[0] : null;
}

/** A ceiling on one quota window: the shift stops starting sessions once this share of it is used */
export interface ShiftCeiling {
  /** The client's id in the app: claude, codex */
  client: string;
  /** The window as the plan names it: five_hour, seven_day */
  window: string;
  /** The used share at which the shift stops, 0–100 */
  upTo: number;
  expiresAt?: number;
}

/**
 * Who verifies a delivery: the maintainer reads it; the project's check alone lets it in; a fresh session of
 * another client reads it
 */
export type Reviewer = "keeper" | "check" | "fresh";
export const REVIEWERS: Reviewer[] = ["keeper", "check", "fresh"];

/**
 * When a shift may work; any that holds starts it. One started by the person being away, or by the night, yields
 * when they are back at the computer: sessions in flight finish, nothing new starts, and it waits again.
 */
export interface ShiftWhen {
  now: boolean;
  /** After the person has been away from the computer this long */
  idleMinutes: number | null;
  /** Every night between these hours (`0:00`, `8:00`); `to` is also when it stops */
  nightly: { from: string; to: string } | null;
  /** Before a window resets with quota to spare */
  beforeReset: boolean;
}

export interface ShiftBudget {
  windows: ShiftCeiling[];
  /** 0: no time limit */
  minutes: number;
  /** 0: no token limit */
  tokens: number;
  /** How many worker sessions run at once */
  parallel: number;
  /** The clients that may work */
  clients: string[];
  /** The client the maintainer runs in */
  keeper: string;
  /** The person OKs the plan before workers start */
  confirm: boolean;
  /** Events wake the maintainer */
  wake: boolean;
  /** Who verifies a delivery */
  review: Reviewer;
  when: ShiftWhen;
}

/** A watched quota window while a shift runs: where it stood at the start, where it stands, where the shift stops */
export interface ShiftWindow extends ShiftCeiling {
  from: number;
  now: number;
  /** The share of the window the person keeps for themselves */
  keep: number;
  /** ms */
  resetsAt: number | null;
  /** When it was last read, ms; never read: no session starts on its client until it is */
  readAt?: number | null;
  /** It reset while the shift ran: what the shift used of it is counted from the reset */
  reset?: boolean;
}

export interface Spent {
  tokens: number;
  usd: number;
  ms: number;
  /** Points of the watched window it came to, from its tokens at this computer's rate; absent where no rate is known */
  share?: number | null;
}

export type ItemState =
  | "ready"
  /** Waits for the issues of its `After` line */
  | "blocked"
  | "running"
  | "delivered"
  | "changes"
  | "merged"
  | "dropped"
  /**
   * Its session ended without delivering, or its pull request cannot get in: the maintainer has been told, and it
   * waits for the maintainer or the person
   */
  | "stuck";

/** One issue of the board */
export interface ShiftItem {
  n: number;
  repo: string;
  title: string;
  size: "s" | "m" | "l" | null;
  /** The issues that must be closed before this one starts */
  after: number[];
  state: ItemState;
  branch: string | null;
  pull: number | null;
  check: "passed" | "failed" | "pending" | null;
  /**
   * Who verifies this one: the shift's setting unless the maintainer labelled it; `site` for a task from Shoal,
   * which its project's own maintainers judge
   */
  review: Reviewer | "site";
  /** The last word on it, one line: `ready`, `changes needed: …`, `not taken: …` */
  verdict: string | null;
  /** Its worker's terminal while one runs */
  terminal: string | null;
  tries: number;
  spent: Spent | null;
  /** On the site, for a task from Shoal */
  url: string | null;
  /**
   * What it is expected to cost: `share` in points of the watched window, from what sessions of that size have
   * cost on this computer; each part null until it is known
   */
  estimate: {
    tokens: number | null;
    minutes: number | null;
    share: number | null;
  } | null;
  /** How this piece is verified, in a few words */
  how: string | null;
  /** For a task from Shoal: the lead's one line of why it picked it, in its own words */
  plain?: string | null;
  /** Who does it: the helper's login, once one is on it */
  by?: string | null;
  /** When it was delivered and when it was merged in, ms; kept with an ended shift too */
  deliveredAt?: number | null;
  mergedAt?: number | null;
}

export type ShiftState =
  /** The order is in and nothing has started: `why` says what it waits for */
  "armed" | "planning" | "confirm" | "running" | "paused" | "ended";

export interface Shift {
  /** Its folder under ~/Shoal/shifts */
  id: string;
  /** The person's words */
  asked: string;
  source: ShiftSource;
  budget: ShiftBudget;
  state: ShiftState;
  /** Why it paused or ended, or what an armed one waits for: the back end's English, kept as the fallback */
  why: string | null;
  /** The same reason as a code with its arguments, for saying it in the person's language (`whyText`) */
  whyCode?: string | null;
  whyArgs?: Record<string, unknown> | null;
  /** ms */
  startedAt: number;
  endedAt: number | null;
  spent: Spent & {
    /** The maintainer's own part */
    keeper: { tokens: number; usd: number };
    windows: ShiftWindow[];
  };
  keeper: {
    terminal: string | null;
    state: "working" | "waiting" | "idle" | "off";
    doing: string | null;
    /** The lead's last sentence to the person or about the work, one line */
    said: string | null;
  };
  board: ShiftItem[];
  /** What the plan in hand comes to, and whether the lead plans another batch when this one is done */
  batch: { pieces: number; share: number | null; more: boolean };
  /** The stop rules in force, one short phrase each */
  rules: string[];
  /**
   * When it stops by the clock, ms; null when nothing sets a time, and whenever it is not running (its minutes
   * count only while it plans or works). Absent from a back end that does not say
   */
  stopsAt?: number | null;
  /** The minutes of its time limit not yet used; null with no limit */
  minutesLeft?: number | null;
  /**
   * The lines for the maintainer, newest last; absent from a past shift. `sent`: typed to it; false while it works
   * or with waking switched off (the line waits)
   */
  log?: { at: number; line: string; sent: boolean }[];
  /** Markdown, once ended */
  receipt: string | null;
}

/** The tray's line of a shift: how it is going, in the numbers the tray shows */
export interface ShiftTray {
  /** The shift it is the line of */
  id: string;
  state: ShiftState;
  /** Points of its tightest watched window the shift has used, and those it was given; none with no window read */
  usedShare: number | null;
  givenShare: number | null;
  /** How many helper sessions are at work */
  helpers: number;
  /** ms; none when nothing sets a stop time */
  stopsAt: number | null;
}

/** What the order hands over */
export interface ShiftStart {
  asked: string;
  source: ShiftSource;
  budget: ShiftBudget;
}

export const shiftApi = {
  now: () => invoke<Shift | null>("shift_now"),
  /** Ended shifts, newest first, without their `log` */
  past: () => invoke<Shift[]>("shift_past"),
  start: (start: ShiftStart) => invoke<Shift>("shift_start", { ...start }),
  confirm: (id: string) => invoke<Shift>("shift_confirm", { id }),
  pause: (id: string) => invoke<Shift>("shift_pause", { id }),
  resume: (id: string) => invoke<Shift>("shift_resume", { id }),
  end: (id: string) => invoke<Shift>("shift_end", { id }),
  /** Types a `[person] …` line to the maintainer */
  say: (id: string, text: string) => invoke<Shift>("shift_say", { id, text }),
  wake: (id: string, on: boolean) => invoke<Shift>("shift_wake", { id, on }),
  /**
   * An own project's merged work, fetched into a branch of the person's repository; nothing in their working tree
   * is touched
   */
  takeBack: (id: string) =>
    invoke<{ branch: string }>("shift_take_back", { id }),
  /** The running shift as the tray says it; none when there is nothing to say */
  tray: () => invoke<ShiftTray | null>("shift_tray"),
  /** Writes a shift's card (a PNG, base64) under ~/Pictures/Shoal, never over another, and says where */
  saveCard: (id: string, name: string, png: string) =>
    invoke<{ path: string }>("shift_card_save", { id, name, png }),
};

export const shiftKey = ["shoal", "shift"] as const;
export const shiftPastKey = ["shoal", "shift", "past"] as const;

/** The backend's word that the shift changed; its payload is the shift as it then is */
export const SHIFT_CHANGED = "shift-changed";

/** The shift there is now (none: `null`), kept as the backend says it at every change */
export function useShift() {
  const queryClient = useQueryClient();
  useTauriEvent<Shift | null>(SHIFT_CHANGED, (shift) => {
    queryClient.setQueryData(shiftKey, shift ?? null);
    if (shift?.state === "ended")
      void queryClient.invalidateQueries({ queryKey: shiftPastKey });
  });
  return useQuery({ queryKey: shiftKey, queryFn: shiftApi.now });
}

const SHIFT_ERROR =
  /^shoal\.errors\.(shiftState|shiftClientNotYet) (\{[\s\S]*\})$/;

/**
 * What a shift's command says went wrong, in the person's language. The back end names a shift's state and a
 * client by its own words (`paused`, `codex`): these are said in the page's before they go into the sentence.
 */
export function shiftErrorText(t: TFunction, error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const said = SHIFT_ERROR.exec(text.trim());
  if (!said) return errorText(t, error);
  try {
    const { state, client } = JSON.parse(said[2]) as Record<string, string>;
    return t(`shoal.errors.${said[1]}`, {
      state: state && t(`shoal.shift.stateIn.${state}`, state),
      client: APP_DISPLAY_NAME[client as AppId] ?? client,
      interpolation: { escapeValue: false },
    });
  } catch {
    return errorText(t, error);
  }
}

/**
 * Runs a command that answers with the shift and shows what it answered: one at a time (the first value says one
 * is under way). A failure is said in the backend's words, and answers false.
 */
export function useShiftAct(): [
  boolean,
  (work: () => Promise<Shift>) => Promise<boolean>,
] {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const act = async (work: () => Promise<Shift>) => {
    setBusy(true);
    try {
      queryClient.setQueryData(shiftKey, await work());
      return true;
    } catch (e) {
      toast.error(shiftErrorText(t, e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return [busy, act];
}

/** The board's four stops, in the order an issue passes them */
export const SHIFT_STOPS = ["ready", "working", "delivered", "merged"] as const;

/**
 * Where an item stands on the four stops: the last one passed and the one it is at (as `MiniTrack` takes them; -1
 * for none). A blocked or dropped item is at no stop; one sent back for changes is at work again; a stuck one stays
 * where it got stuck: delivered when it has a pull request, at work when its session ended with none.
 */
export function itemStop(item: Pick<ShiftItem, "state" | "pull">): {
  reached: number;
  current: number;
} {
  switch (item.state) {
    case "ready":
      return { reached: -1, current: 0 };
    case "running":
    case "changes":
      return { reached: 0, current: 1 };
    case "delivered":
      return { reached: 1, current: 2 };
    case "stuck":
      return item.pull != null
        ? { reached: 1, current: 2 }
        : { reached: 0, current: 1 };
    case "merged":
      return { reached: 3, current: 3 };
    default:
      return { reached: -1, current: -1 };
  }
}

/** How many items are in each state */
export function countStates(board: ShiftItem[]): Record<ItemState, number> {
  const counts: Record<ItemState, number> = {
    ready: 0,
    blocked: 0,
    running: 0,
    delivered: 0,
    changes: 0,
    merged: 0,
    dropped: 0,
    stuck: 0,
  };
  for (const item of board) counts[item.state] += 1;
  return counts;
}

/**
 * The board by the stop each item stands at: the tally over the list. An item not started yet counts as ready
 * whether or not it can start; a dropped one is at no stop and is left out.
 */
export function countStops(board: ShiftItem[]): number[] {
  const stops = SHIFT_STOPS.map(() => 0);
  for (const item of board) {
    if (item.state === "dropped") continue;
    stops[Math.max(0, itemStop(item).current)] += 1;
  }
  return stops;
}

const clamp = (value: number) => Math.min(100, Math.max(0, value));

/**
 * A watched window as the parts of one bar, each a share of the whole window: what was used before the shift, the
 * shift's own part, the room left up to the mark, and where the person's own share starts.
 */
export function windowParts(w: ShiftWindow): {
  before: number;
  shift: number;
  room: number;
  mark: number;
  keepAt: number;
} {
  const before = clamp(w.from);
  const now = clamp(Math.max(w.now, w.from));
  const mark = clamp(Math.max(w.upTo, before));
  return {
    before,
    shift: now - before,
    room: Math.max(0, mark - now),
    mark,
    keepAt: clamp(100 - w.keep),
  };
}

/** How long the shift has run and, with a time limit, how much of it that is (0–1) */
export function timeParts(
  shift: Pick<Shift, "startedAt" | "endedAt" | "budget">,
  now: number,
): { ms: number; limit: number | null; part: number | null } {
  const ms = Math.max(0, (shift.endedAt ?? now) - shift.startedAt);
  const limit = shift.budget.minutes > 0 ? shift.budget.minutes * 60_000 : null;
  return { ms, limit, part: limit ? Math.min(1, ms / limit) : null };
}

/**
 * The share a new shift may use a window up to, until the person drags the mark: what would go unused at this pace
 * (`unused`, points left at the reset), short of what they keep. Where no pace is known, half of the room there is
 * before the keep line. In steps of five, never under what is used already.
 */
export function defaultUpTo(
  used: number,
  unused: number | null,
  keep: number,
): number {
  const top = 100 - keep;
  const spare = unused == null ? (top - used) / 2 : unused - keep;
  const mark = Math.round((used + Math.max(0, spare)) / 5) * 5;
  return Math.min(top, Math.max(Math.ceil(used / 5) * 5, mark));
}

/** The sessions at work on the board's items, by their terminal, as the app's terminals have them */
export function workersOf(
  board: ShiftItem[],
  terminals: TerminalInfo[] | undefined,
): Map<string, TerminalInfo> {
  const wanted = new Set(board.map((item) => item.terminal));
  return new Map(
    (terminals ?? []).filter((x) => wanted.has(x.id)).map((x) => [x.id, x]),
  );
}

/** The first item whose worker waits for the person (it asks leave, or asks them something) */
export function waitingItem(
  board: ShiftItem[],
  terminals: TerminalInfo[] | undefined,
): ShiftItem | null {
  const workers = workersOf(board, terminals);
  return (
    board.find((item) => {
      const session = item.terminal ? workers.get(item.terminal) : undefined;
      return session ? sessionState(session) === "waiting" : false;
    }) ?? null
  );
}

/** The reasons the back end gives by code (`whyCode`), each with words in both languages under `shoal.shift.why` */
export const WHY_CODES = [
  "budget-window",
  "budget-minutes",
  "budget-tokens",
  "window-expired",
  "nothing-left",
  "ended-by-person",
  "paused-by-person",
  "waits-idle",
  "waits-night",
  "waits-reset",
  "waits-any",
  "gave-way-person",
  "gave-way-night",
  "no-reading",
  "over-budget",
  "error",
] as const;

const camel = (code: string) =>
  code.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());

/** What an armed shift waits for, from the arguments of its reason: whichever of the three times it carries */
function waitsText(t: TFunction, args: Record<string, unknown>): string {
  const what = [
    args.minutes != null && t("shoal.shift.why.idle", args),
    args.from != null && args.to != null && t("shoal.shift.why.night", args),
    args.reset && t("shoal.shift.why.reset"),
  ].filter(Boolean);
  return what.length
    ? t("shoal.shift.why.waits", {
        what: what.join(t("shoal.shift.why.or")),
        interpolation: { escapeValue: false },
      })
    : "";
}

/**
 * Why a shift paused or ended, or what an armed one waits for, in the person's language: from the back end's code
 * and its arguments (a client and a window are named as the app names them), else its own English sentence.
 */
export function whyText(
  t: TFunction,
  shift: Pick<Shift, "why" | "whyCode" | "whyArgs">,
): string | null {
  const code = shift.whyCode;
  if (!code || !(WHY_CODES as readonly string[]).includes(code))
    return shift.why;
  const said = (name: string, raw: Record<string, unknown>): string => {
    const args = {
      ...raw,
      client: APP_DISPLAY_NAME[raw.client as AppId] ?? (raw.client as string),
      window: raw.window ? windowLabel(t, raw.window as string) : undefined,
      interpolation: { escapeValue: false },
    };
    if (name.startsWith("waits-")) return waitsText(t, raw);
    if (name.startsWith("gave-way-")) {
      // while it rests armed, it also says what it waits for
      const waits = waitsText(
        t,
        name === "gave-way-night" ? { ...raw, to: undefined } : raw,
      );
      return [t(`shoal.shift.why.${camel(name)}`, args), waits]
        .filter(Boolean)
        .join(t("shoal.shift.why.then"));
    }
    if (name === "over-budget")
      return t("shoal.shift.why.overBudget", {
        cause: said(String(raw.cause ?? ""), raw),
        interpolation: { escapeValue: false },
      });
    // a budget that is not used up, but would not cover what is at work, one more helper and the closing turn
    const key =
      camel(name) +
      (raw.ahead && name.startsWith("budget-") ? "Ahead" : "") +
      // a reading that stopped coming, not one that never came
      (raw.stale && name === "no-reading" ? "Stale" : "");
    return t(`shoal.shift.why.${key}`, {
      ...args,
      defaultValue: shift.why ?? "",
    });
  };
  return said(code, shift.whyArgs ?? {}) || shift.why;
}

/** Whether the shift waits for the person: its plan is to be confirmed, or the lead or a helper asks */
export function waitsForYou(
  shift: Shift,
  terminals: TerminalInfo[] | undefined,
): boolean {
  if (shift.state === "ended") return false;
  return (
    shift.state === "confirm" ||
    shift.keeper.state === "waiting" ||
    waitingItem(shift.board, terminals) !== null
  );
}

/** A line for the maintainer, read apart: who sent it, which kind, and the rest */
export interface WakeLine {
  who: "shift" | "person";
  /** start, delivered, stuck, picks low, end; none for a person's line or one of another shape */
  kind: string | null;
  text: string;
}

const WAKE = /^\[(shift|person)\]\s*/;
const WAKE_KIND = /^(start|delivered|stuck|picks low|end)\b:?\s*/;

export function wakeLine(line: string): WakeLine {
  const from = WAKE.exec(line);
  if (!from) return { who: "shift", kind: null, text: line };
  const rest = line.slice(from[0].length);
  if (from[1] === "person") return { who: "person", kind: null, text: rest };
  const kind = WAKE_KIND.exec(rest);
  return {
    who: "shift",
    kind: kind?.[1] ?? null,
    text: kind ? rest.slice(kind[0].length) : rest,
  };
}

/** A reviewer's last word on an item, read apart: which of the three words it is, and what follows it */
export type VerdictWord = "ready" | "changes" | "notTaken";

const VERDICT = /^(ready|changes needed|not taken)\b\s*[:,.–—-]?\s*/i;
const VERDICT_WORD: Record<string, VerdictWord> = {
  ready: "ready",
  "changes needed": "changes",
  "not taken": "notTaken",
};

export function verdictParts(verdict: string | null): {
  word: VerdictWord | null;
  text: string;
} {
  const said = verdict?.trim() ?? "";
  const m = VERDICT.exec(said);
  if (!m) return { word: null, text: said };
  return {
    word: VERDICT_WORD[m[1].toLowerCase()],
    text: said.slice(m[0].length),
  };
}

/** Where a window stops the shift: its ceiling, or what the person keeps of it, whichever comes first */
const limitOf = (w: ShiftWindow) => Math.min(w.upTo, 100 - w.keep);

/**
 * The watched window that stops the shift soonest, of those read: the one its share is counted on and its estimates
 * are in, as the back end counts them (the tray's line says the same numbers)
 */
export function tightest(shift: Pick<Shift, "spent">): ShiftWindow | null {
  let best: ShiftWindow | null = null;
  for (const w of shift.spent.windows) {
    if (w.readAt === null) continue;
    if (!best || limitOf(w) - w.now < limitOf(best) - best.now) best = w;
  }
  return best;
}

/** The points of a watched window a shift was given, and those it has used of them */
export function shareOf(w: ShiftWindow): { given: number; used: number } {
  return {
    given: Math.max(0, limitOf(w) - w.from),
    used: Math.max(0, w.now - w.from),
  };
}

/** A share as it is written: one decimal under ten points, whole above ("6.4", "16") */
export function shareText(points: number): string {
  const shown = points < 10 ? Math.round(points * 10) / 10 : Math.round(points);
  return String(shown);
}

/** `0:00` or `08:30` as minutes of the day; null for anything else */
function minutesOf(clock: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(clock.trim());
  if (!m) return null;
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  return minutes < 24 * 60 ? minutes : null;
}

/**
 * When a shift stops by the clock, ms: as the back end says it, else the end of its night when it started inside
 * one, or its time limit from its start, whichever comes first; null when neither is set.
 */
export function stopsAt(
  shift: Pick<Shift, "startedAt" | "budget" | "stopsAt">,
): number | null {
  // what the back end says holds; the rest is for one that does not say yet
  if (shift.stopsAt !== undefined) return shift.stopsAt;
  const stops: number[] = [];
  const { minutes, when } = shift.budget;
  if (minutes > 0) stops.push(shift.startedAt + minutes * 60_000);
  const from = when?.nightly ? minutesOf(when.nightly.from) : null;
  const to = when?.nightly ? minutesOf(when.nightly.to) : null;
  if (from != null && to != null) {
    const started = new Date(shift.startedAt);
    const at = started.getHours() * 60 + started.getMinutes();
    // a night may run over midnight (22:00–6:00) or sit after it (0:00–8:00)
    const inside = from <= to ? at >= from && at < to : at >= from || at < to;
    if (inside) {
      const stop = new Date(shift.startedAt);
      stop.setHours(Math.floor(to / 60), to % 60, 0, 0);
      if (stop.getTime() <= shift.startedAt) stop.setDate(stop.getDate() + 1);
      stops.push(stop.getTime());
    }
  }
  return stops.length ? Math.min(...stops) : null;
}

/**
 * Whether an ended shift is last night's: it began in the evening or before dawn, that night is over (it is five
 * in the morning or later, of the day after an evening start), and it ended within the last day. Its summary is
 * then "last night's".
 */
export function ranLastNight(
  shift: Pick<Shift, "startedAt" | "endedAt">,
  now: number,
): boolean {
  if (shift.endedAt == null || now - shift.endedAt > 20 * 3_600_000)
    return false;
  const began = new Date(shift.startedAt);
  const today = new Date(now);
  const beforeDawn = began.getHours() < 5;
  if (!beforeDawn && began.getHours() < 20) return false;
  return (
    today.getHours() >= 5 &&
    (beforeDawn || today.toDateString() !== began.toDateString())
  );
}

/** What a piece is expected to cost, in the part that is known: a share first, else minutes; null when unknown */
export function estimateOf(
  item: Pick<ShiftItem, "estimate">,
): { share: number } | { minutes: number } | null {
  const estimate = item.estimate;
  if (estimate?.share != null) return { share: estimate.share };
  if (estimate?.minutes != null) return { minutes: estimate.minutes };
  return null;
}
