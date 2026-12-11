// The new-session page lists harnesses: the agent CLIs on this computer, one row each, with where it is installed,
// what it is signed in to and what is left of that, and one action. This file holds what a row says; the page and
// the row only draw it. Installing, upgrading and probing stay with `useToolManagement` (the Apps page's own logic).

import type { ToolInstallationReport } from "@/lib/api/settings";
import {
  TOOL_NAMES,
  type ToolLifecycleAction,
  type ToolName,
  type ToolProgress,
  type ToolVersion,
} from "@/components/apps/useToolManagement";
import type { QuotaWindow } from "./agents";
import { SOURCED_CLIENTS, type Client } from "./start";

/** The harnesses whose sessions the workbench starts with a model source of its choosing; the rest open as they are */
export function isSourced(tool: ToolName): tool is Client {
  return (SOURCED_CLIENTS as readonly string[]).includes(tool);
}

/** The clients an agent of Shoal can be paired as */
export function isPairable(tool: ToolName): boolean {
  return tool === "claude" || tool === "codex";
}

export function isInstalled(
  info: ToolVersion | undefined,
  report: ToolInstallationReport | undefined,
): boolean {
  return Boolean(
    info?.version || info?.installed_but_broken || report?.installs.length,
  );
}

/**
 * The page's two groups, each in the Apps page's order: what is on this computer (runnable or not), and what could
 * be installed. Until the versions are read nothing is called missing.
 */
export function harnessGroups(
  versions: ReadonlyMap<string, ToolVersion>,
  reports: Partial<Record<ToolName, ToolInstallationReport>> | null | undefined,
  loading: boolean,
): { installed: ToolName[]; missing: ToolName[] } {
  const installed: ToolName[] = [];
  const missing: ToolName[] = [];
  for (const tool of TOOL_NAMES) {
    if (isInstalled(versions.get(tool), reports?.[tool])) installed.push(tool);
    else if (!loading || versions.has(tool)) missing.push(tool);
  }
  return { installed, missing };
}

/** The window with the least left: the one a row draws. Windows without a reading are skipped. */
export function tightest(windows: QuotaWindow[]): QuotaWindow | undefined {
  return windows
    .filter((w) => Number.isFinite(w.line.left))
    .sort((a, b) => a.line.left - b.line.left)[0];
}

export type RowStep =
  /** still reading its version */
  | "loading"
  /** an install, upgrade or uninstall runs */
  | "busy"
  | "install"
  /** on this computer, but it does not run */
  | "broken"
  | "desktopOnly"
  | "signIn"
  | "open";

/**
 * The one thing a row offers. A harness with a source of its own key needs no sign-in; one whose sign-in could
 * not be read is offered to open (it says so itself if it is not signed in).
 */
export function rowStep(row: {
  tool: ToolName;
  info: ToolVersion | undefined;
  loading: boolean;
  busy: ToolLifecycleAction | undefined;
  /** from the client's own status; undefined for harnesses that are not asked */
  signedIn: boolean | null | undefined;
  /** the chosen source brings its own address and key */
  ownKey: boolean;
}): RowStep {
  if (row.busy) return "busy";
  if (row.loading) return "loading";
  if (row.tool === "dsh") return "desktopOnly";
  if (row.info?.installed_but_broken) return "broken";
  if (!row.info?.version || row.info.managed_by === "claude_desktop")
    return "install";
  if (row.signedIn === false && !row.ownKey) return "signIn";
  return "open";
}

const BILLING_KEYS: Partial<Record<ToolName, string[]>> = {
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  codex: ["OPENAI_API_KEY"],
};

/**
 * The variable in the launch environment that would make this harness bill a key instead of the subscription it is
 * signed in to. A source with its own key sets these itself, so nothing is said then.
 */
export function billingKey(
  tool: ToolName,
  envKeys: string[],
  ownKey: boolean,
): string | null {
  if (ownKey) return null;
  return (BILLING_KEYS[tool] ?? []).find((k) => envKeys.includes(k)) ?? null;
}

const DAY = 86_400_000;

/** Whole days until a sign-in expires, when that is within a week; null otherwise */
export function expiresInDays(
  expiresAt: number | null | undefined,
  now: number,
): number | null {
  if (!expiresAt) return null;
  const left = expiresAt - now;
  if (left <= 0) return 0;
  return left < 7 * DAY ? Math.max(1, Math.round(left / DAY)) : null;
}

/** A plan as a tag: the client's own word, capitalised (max -> Max, pro_plus -> Pro Plus) */
export function planLabel(plan: string | null | undefined): string | null {
  const words = (plan ?? "")
    .replace(/[_-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return null;
  return words.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}

/**
 * What a row says while an install, an upgrade or an uninstall runs: that it waits for another one (they run one
 * at a time), or the command's latest line; null when there is nothing more to say than what it is doing.
 */
export function progressLine(
  progress: ToolProgress | undefined,
): { queued: true } | { queued: false; line: string } | null {
  if (!progress) return null;
  if (progress.stage === "queued") return { queued: true };
  return progress.line ? { queued: false, line: progress.line } : null;
}
