// Starting a session: which model sources a client can start with (what a harness still needs first is harness.ts's
// `rowStep`).

import type { AppId } from "@/lib/api/types";
import type { Provider } from "@/types";

/**
 * The clients a session is started in with a model source of the workbench's choosing, for that session alone (Claude
 * Code through `--settings`, Codex through `-c`, Gemini CLI through a home of its own, OpenCode through a config file
 * of its own; see `commands::misc::provider_launch`).
 */
export const SOURCED_CLIENTS = [
  "claude",
  "codex",
  "gemini",
  "opencode",
] as const;
export type Client = (typeof SOURCED_CLIENTS)[number];

export const CLIENT_NAMES: Record<Client, string> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
};

/**
 * The model sources a client can start with, the client's own sign-in first: every card but those that cannot start
 * here (`kind`, which the backend works out for each card).
 */
export function sessionSources(
  providers: Record<string, Provider> | undefined,
): Provider[] {
  return Object.values(providers ?? {})
    .filter((p) => p.kind !== "unavailable")
    .sort(
      (a, b) =>
        Number(b.kind === "own") - Number(a.kind === "own") ||
        (a.sortIndex ?? 0) - (b.sortIndex ?? 0),
    );
}

const STORAGE_KEY = "shoal-workbench:terminal:recent-dirs";
export const MAX_RECENT = 5;
/** Skipping permission prompts is remembered per client: someone may work that way in only one of them */
const skipPermissionsKey = (appId: AppId) =>
  `shoal-workbench:terminal:skip-permissions:${appId}`;
/** Extra arguments are remembered per client too: each CLI has its own */
const extraArgsKey = (appId: AppId) =>
  `shoal-workbench:terminal:extra-args:${appId}`;

export function readRecent(): string[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((dir): dir is string => typeof dir === "string")
      : [];
  } catch {
    return [];
  }
}

export function writeRecent(dirs: string[]) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(dirs));
  } catch {
    // the folders used are only remembered: a session starts without them
  }
}

export function readSkipPermissions(appId: AppId): boolean {
  try {
    return window.localStorage.getItem(skipPermissionsKey(appId)) === "1";
  } catch {
    return false;
  }
}

export function writeSkipPermissions(appId: AppId, value: boolean) {
  try {
    if (value) window.localStorage.setItem(skipPermissionsKey(appId), "1");
    else window.localStorage.removeItem(skipPermissionsKey(appId));
  } catch {
    // only the last choice, remembered
  }
}

export function readExtraArgs(appId: AppId): string {
  try {
    return window.localStorage.getItem(extraArgsKey(appId)) ?? "";
  } catch {
    return "";
  }
}

export function writeExtraArgs(appId: AppId, value: string) {
  try {
    if (value) window.localStorage.setItem(extraArgsKey(appId), value);
    else window.localStorage.removeItem(extraArgsKey(appId));
  } catch {
    // only what was typed last, remembered
  }
}

/** Reaching sessions from the phone is remembered as it was last chosen */
const PHONE_KEY = "shoal-workbench:terminal:phone";

export function readPhone(): boolean {
  try {
    return window.localStorage.getItem(PHONE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writePhone(value: boolean) {
  try {
    if (value) window.localStorage.setItem(PHONE_KEY, "1");
    else window.localStorage.removeItem(PHONE_KEY);
  } catch {
    // only the last choice, remembered
  }
}

/**
 * Claude Code's own Remote Control, turned on for one launch (`claude --remote-control`): the session in the app's
 * terminal can then also be read and answered from claude.ai/code and the Claude app on a phone, where it is listed
 * under the person's own account. Claude Code offers it on its subscription sign-in only: started on a key, or
 * with its address pointed elsewhere, the session starts without it.
 */
export const PHONE_FLAG = "--remote-control";

/**
 * Whether a launch can be reached from the phone: Claude Code, on its own sign-in, with no key in the environment
 * that it would use in the sign-in's place.
 */
export function phoneReady(
  app: string,
  source: Pick<Provider, "kind"> | null,
  billing: string | null,
): boolean {
  return app === "claude" && source?.kind === "own" && !billing;
}

/**
 * The extra arguments of a launch: what the person typed, then the phone's flag. The flag goes last because it
 * takes an optional name: a word after it would be read as the session's name, and nothing follows the last one.
 */
export function launchArgs(typed: string, phone: boolean): string {
  const words = typed.trim();
  const has = words.split(/\s+/).includes(PHONE_FLAG);
  return [words, phone && !has ? PHONE_FLAG : ""].filter(Boolean).join(" ");
}

/** The flag that skips permission prompts: Claude Code's and agy's are the same, Codex's also turns its sandbox off */
export function skipPermissionsFlag(appId: AppId): string {
  if (appId === "codex") return "--dangerously-bypass-approvals-and-sandbox";
  if (appId === "gemini") return "--yolo";
  return "--dangerously-skip-permissions";
}
