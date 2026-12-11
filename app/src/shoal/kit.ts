// The `shoal` command on this computer: it signs the computer in, keeps the keys, and puts Shoal in each client
// (plugin, skill, rules, hooks). The app is its window: every fact comes from its own status, every change is the
// command run with words (crates/shoal-link/src/kit.rs).

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { APP_DISPLAY_NAME } from "@/components/shell/AppGlyph";
import type { AppId } from "@/lib/api";
import { shoalApi, type KitStatus } from "@/lib/api/shoal";

export const kitStatusKey = ["shoal", "kit", "status"] as const;

/**
 * The command on this computer, from its files. Read again every 3 s only while a sign-in from this app waits for
 * its person (`adding`); `asking` alone does not say one waits: the command keeps a request that was cancelled, or
 * started in a terminal, until it lapses.
 */
export function useKitStatus(enabled = true) {
  return useQuery({
    queryKey: kitStatusKey,
    queryFn: () => shoalApi.kitStatus(),
    enabled,
    refetchInterval: ({ state: { data } }) => (data?.adding ? 3000 : false),
  });
}

/** Link, unlink and update answer with the fresh status, which goes into the cache; add and cancel answer nothing, so it is read again. */
function useKitChange<A>(work: (arg: A) => Promise<KitStatus | void>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: work,
    onSuccess: (status) =>
      status
        ? queryClient.setQueryData(kitStatusKey, status)
        : queryClient.invalidateQueries({ queryKey: kitStatusKey }),
  });
}

export const useKitLink = () => useKitChange(shoalApi.kitLink);
export const useKitAdd = () => useKitChange(shoalApi.kitAdd);
export const useKitAddCancel = () => useKitChange<void>(shoalApi.kitAddCancel);

/**
 * The agents the earlier app connected here that a sign-in takes over as they are, asking nobody: those whose
 * client is still found on this computer; none once the command has signed somebody in.
 */
export function carriedAgents(status: KitStatus | undefined) {
  if (!status || status.signedIn) return [];
  return (status.earlier?.agents ?? []).filter((a) =>
    status.found.includes(a.client),
  );
}

/**
 * What the button that connects this computer says where the earlier app's agents carry over: "Continue as @…",
 * by the name the sign-in would go by. The Connect dialog and the first-run page read it here, so they say the same.
 */
export function continueWords(
  t: (key: string, options?: Record<string, unknown>) => string,
  operator: string | null | undefined,
): string {
  const name = operator?.trim();
  return name
    ? t("shoal.pair.continueAs", { operator: name })
    : t("shoal.pair.continue");
}

/** The command's client ids (`CLIENTS` in its clients.js) as the app's */
const KIT_APP: Record<string, AppId> = {
  "claude-code": "claude",
  codex: "codex",
  copilot: "copilot",
  "gemini-cli": "gemini",
  opencode: "opencode",
  "qwen-code": "qwen-code",
  cursor: "cursor",
  antigravity: "agy",
};

export const kitApp = (client: string): AppId | undefined => KIT_APP[client];

/** The app's clients the command can connect, all of them, found here or not */
const KIT_APPS = new Set<AppId>(Object.values(KIT_APP));

/** Whether the command can connect a client of the app's (DeepSeek Harness, say, it cannot yet) */
export const isKitApp = (app: AppId): boolean => KIT_APPS.has(app);

/** A client of the command as people read it; an id nobody listed here is shown as it is. */
export function kitClientName(client: string): string {
  const app = KIT_APP[client];
  return app ? APP_DISPLAY_NAME[app] : client;
}
