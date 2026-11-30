// The one rule about a plan's windows, on the page: how long each runs, when it is low, and how much of it will go
// unused at this pace. The figures and the names are the quota crate's table (crates/shoal-quota/src/rule.json),
// which the tray's lines and the notices read too (rule.rs); the arithmetic is written here and there, and both are
// held to the same cases (crates/shoal-quota/tests/fixtures/rule_cases.json). "Low" is the site's last band (85%
// used or more), so the app and the site say the same of the same window.

import table from "../../../crates/shoal-quota/src/rule.json";

const HOUR = 3_600_000;

interface Row {
  name: string;
  hours?: number;
  /** What the `shoal` command and the site call this window */
  command?: string;
  en: string;
  zh: string;
}

const WINDOWS: Row[] = table.windows;

/** The share used from which a window is low */
export const LOW_USED = table.lowUsed;
/** The share of every window a person keeps for themselves until they choose one, and the most they can keep */
export const DEFAULT_KEEP = table.keep.default;
export const MAX_KEEP = table.keep.max;
/** Below this many usable points a window is not worth a reminder */
export const MIN_SPARE = table.spare.min;
/** Spare time is about now: only a window that resets within this long has any */
const SOON = table.spare.withinHours * HOUR;

/** A window the table does not list, named by its length (`3_hour`, `14_day`) */
export function lengthOf(
  name: string,
): { count: number; unit: "hour" | "day" } | null {
  if (WINDOWS.some((row) => row.name === name)) return null;
  const m = /^([1-9]\d*)_(hour|day)$/.exec(name);
  return m ? { count: Number(m[1]), unit: m[2] as "hour" | "day" } : null;
}

/** How long a window runs, in milliseconds; null for one that has no length (credits, a month's requests) */
export function windowSpan(name: string): number | null {
  const row = WINDOWS.find((w) => w.name === name);
  if (row) return row.hours ? row.hours * HOUR : null;
  const length = lengthOf(name);
  return length ? length.count * (length.unit === "day" ? 24 : 1) * HOUR : null;
}

/** What a window is called in the tray and the notices, for checking the page's own words against */
export function tableLabel(name: string, language: "en" | "zh"): string | null {
  const row = WINDOWS.find((w) => w.name === name);
  if (row) return row[language];
  const length = lengthOf(name);
  return length
    ? table.byLength[length.unit][language].replace("{n}", `${length.count}`)
    : null;
}

/** What is left of a window as every line writes it: whole points, never below none */
export function leftOf(used: number): number {
  return Math.max(0, Math.round(100 - used));
}

/** Whether a window with this much left is low: the figure written is in the site's last band */
export function isLow(left: number): boolean {
  return 100 - left >= LOW_USED;
}

/** Milliseconds until a window resets, or null */
export function msUntil(
  resetsAt: string | null | undefined,
  now = Date.now(),
): number | null {
  if (!resetsAt) return null;
  const ms = new Date(resetsAt).getTime() - now;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export type Forecast =
  /** It runs out before the reset, at this time. */
  | { kind: "runsOut"; at: number }
  /** This many points will be left when it resets. */
  | { kind: "unused"; percent: number };

/** What the rule needs of a window: its name, the points left, and when it resets */
export interface WindowNow {
  key: string;
  left: number;
  resetsAt?: string | null;
}

/**
 * At the pace of the window so far: when it runs out, or how much will be left at the reset. Nothing in the first
 * part of a window, where a pace says little, and nothing for a window whose length or reset is not known.
 */
export function forecast(line: WindowNow, now = Date.now()): Forecast | null {
  const span = windowSpan(line.key);
  const remaining = msUntil(line.resetsAt, now);
  if (!span || remaining == null || remaining > span) return null;
  if (!Number.isFinite(line.left) || line.left <= 0) return null;
  const elapsed = span - remaining;
  if (elapsed < span / table.forecast.quietPart) return null;
  const pace = (100 - line.left) / elapsed;
  if (pace > 0 && line.left / pace < remaining) {
    return { kind: "runsOut", at: now + line.left / pace };
  }
  return {
    kind: "unused",
    percent: Math.max(0, Math.round(line.left - pace * remaining)),
  };
}

/**
 * The points of a window Shoal may use: what goes unused at this pace, minus the last `keep` points, which stay
 * yours.
 */
export function usableSpare(
  line: WindowNow,
  keep: number,
  now = Date.now(),
): number {
  const ahead = forecast(line, now);
  return ahead?.kind === "unused" ? Math.max(0, ahead.percent - keep) : 0;
}

/**
 * The usable spare of a window that resets within a day, else 0: spare time is about now, a weekly window resetting
 * in four days is not spare yet.
 */
export function spareSoon(
  line: WindowNow,
  keep: number,
  now = Date.now(),
): number {
  const ms = msUntil(line.resetsAt, now);
  if (ms == null || ms > SOON) return 0;
  const spare = usableSpare(line, keep, now);
  return spare >= MIN_SPARE ? spare : 0;
}

/** Whether a window is in its last part: about to reset (when the spare notice is sent) */
export function aboutToReset(line: WindowNow, now = Date.now()): boolean {
  const span = windowSpan(line.key);
  const ms = msUntil(line.resetsAt, now);
  if (!span || ms == null) return false;
  return ms <= Math.min(span / table.spare.lastPart, SOON);
}

/**
 * Whether work started on this window now would come out of what the person keeps for themselves: no more is left
 * than the keep, or at this pace their own use leaves no more than the keep unused by the reset. Early in a window
 * and where its length is not known, only what is left says.
 */
export function intoKeep(
  line: WindowNow,
  keep: number,
  now = Date.now(),
): boolean {
  if (!Number.isFinite(line.left)) return false;
  // a window whose reset has passed says nothing of now
  if (line.resetsAt && msUntil(line.resetsAt, now) == null) return false;
  if (line.left <= keep) return true;
  const ahead = forecast(line, now);
  if (!ahead) return false;
  return ahead.kind === "runsOut" || ahead.percent <= keep;
}
