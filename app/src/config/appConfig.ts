import type { AppId } from "@/lib/api/types";
import type { VisibleApps } from "@/types";

/** The clients the app lists, in their default order (Claude Desktop shares Claude Code's sessions and is not one). */
export const APP_IDS: AppId[] = [
  "claude",
  "codex",
  "gemini",
  "grokbuild",
  "opencode",
  "openclaw",
  "hermes",
  "pi",
  "mcode",
  "kimi",
  "dsh",
  "agy",
  "omp",
  "copilot",
  "qwen-code",
  "cursor",
];

export const DEFAULT_VISIBLE_APPS: VisibleApps = {
  claude: true,
  "claude-desktop": true,
  codex: true,
  gemini: true,
  grokbuild: true,
  opencode: true,
  openclaw: true,
  hermes: true,
  pi: true,
  mcode: true,
  kimi: true,
  dsh: true,
  agy: true,
  omp: true,
  copilot: true,
  "qwen-code": true,
  cursor: true,
};

/**
 * The clients' order on Machines and everywhere they are listed: first as the person dragged them
 * (`settings.appOrder`, unknown ids ignored); one not in there (added by a newer version, say) goes back after the
 * client before it in the default order.
 */
export function orderAppIds(saved: readonly string[] | undefined): AppId[] {
  if (!saved?.length) return [...APP_IDS];
  const known = new Set<string>(APP_IDS);
  const ordered: AppId[] = [];
  for (const id of saved) {
    if (known.has(id) && !ordered.includes(id as AppId)) {
      ordered.push(id as AppId);
    }
  }
  APP_IDS.forEach((app, index) => {
    if (ordered.includes(app)) return;
    const previous = APP_IDS.slice(0, index)
      .reverse()
      .find((id) => ordered.includes(id));
    ordered.splice(previous ? ordered.indexOf(previous) + 1 : 0, 0, app);
  });
  return ordered;
}
