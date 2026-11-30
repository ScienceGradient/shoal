// Settings → Client config: which clients it shows, and when a client's config folder starts unfolded.

import type { AppId } from "@/lib/api";
import type { DirectoryAppId } from "@/components/settings/DirectorySettings";

/** The tool on Machines & environment each client's settings belong to */
const TOOL_OF: Record<DirectoryAppId, string> = {
  claude: "claude",
  codex: "codex",
  gemini: "gemini",
  grokbuild: "grok",
  opencode: "opencode",
  openclaw: "openclaw",
  hermes: "hermes",
  pi: "pi",
  omp: "omp",
};

/**
 * The clients always shown, installed or not: Claude Code and Codex, which may live where the check does not see them
 * (inside WSL, or only as an editor's extension) and whose settings are needed there all the same.
 */
export const ALWAYS_SHOWN: readonly DirectoryAppId[] = ["claude", "codex"];

/**
 * The clients shown: those on this computer, Claude Code and Codex always, any given a folder of its own (so it can be
 * put back), and the one a page asked for. While what is installed is not known yet (`null`), all of them.
 */
export function shownConfigApps(
  apps: readonly DirectoryAppId[],
  installed: ReadonlySet<string> | null,
  hasOwnDir: (app: DirectoryAppId) => boolean,
  asked?: AppId,
): DirectoryAppId[] {
  if (!installed) return [...apps];
  return apps.filter(
    (app) =>
      ALWAYS_SHOWN.includes(app) ||
      installed.has(TOOL_OF[app]) ||
      hasOwnDir(app) ||
      app === asked,
  );
}

/**
 * What is installed, once it is known: every client checked, or the check over (a client it could not read counts as
 * not there). While clients are still being checked one by one, `null`, so the list does not shrink and grow.
 */
export function knownInstalled(
  checked: ReadonlySet<string>,
  installed: readonly string[],
  all: readonly string[],
  checking: boolean,
): ReadonlySet<string> | null {
  const complete = all.every((tool) => checked.has(tool));
  return complete || !checking ? new Set(installed) : null;
}

/** The config folder is for WSL and the like: folded, unless one is set or a page came for it. */
export function dirUnfolded(
  app: DirectoryAppId,
  hasOwnDir: boolean,
  asked?: AppId,
): boolean {
  return hasOwnDir || app === asked;
}
