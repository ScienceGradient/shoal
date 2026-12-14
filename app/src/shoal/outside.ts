// Sessions of Claude Code and Codex at work outside the workbench (`shoal::outside`): in their desktop apps, an
// editor's extension, a terminal of the person's own. Now lists them below its own, and can continue one here.

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  shoalApi,
  type OutsideSession,
  type TerminalInfo,
} from "@/lib/api/shoal";
import { toast } from "@/lib/toast";
import type { SessionMeta } from "@/types";
import { errorText } from "./errors";
import { launchSize, sameSessionFolder, showTerminal } from "./terminal";

/** A session written this lately (its file, or a subagent's) is at work */
export const ACTIVE_MS = 90_000;
/** A Codex session and a terminal of ours started this close, in one folder, are one (Codex's id is found later) */
const SAME_START_MS = 2 * 60_000;

/**
 * The sessions not of the workbench's own terminals: those whose id a terminal of ours keeps (Claude Code's, chosen
 * at launch, or the copy a continue made), and a Codex one started with a terminal of ours in its folder.
 */
export function outsideOnly(
  found: OutsideSession[],
  terminals: TerminalInfo[],
): OutsideSession[] {
  const ours = new Set(terminals.map((t) => t.session).filter(Boolean));
  return found.filter(
    (s) =>
      !ours.has(s.sessionId) &&
      !(
        s.app === "codex" &&
        s.startedAt != null &&
        terminals.some(
          (t) =>
            t.app === "codex" &&
            !t.session &&
            sameSessionFolder(t.cwd, s.cwd) &&
            Math.abs((s.startedAt ?? 0) - t.startedAt) < SAME_START_MS,
        )
      ),
  );
}

/** Where a session runs, as a key of `shoal.now.where`; an origin not known here is shown as written */
export function whereKey(origin?: string | null): string | undefined {
  switch (origin) {
    case "cli":
    case "codex_cli_rs":
      return "terminal";
    case "claude-desktop":
      return "claudeApp";
    case "Codex Desktop":
    case "codex_desktop":
      return "codexApp";
    case "claude-vscode":
    case "codex_vscode":
      return "editor";
    case "sdk-cli":
    case "sdk-ts":
    case "sdk-py":
    case "codex_exec":
      return "script";
    default:
      return undefined;
  }
}

/**
 * What it is doing, as far as its files say: at work (it or a subagent written lately); still in a turn but quiet so
 * many minutes (a long tool, or something waiting for the person's approval, which the files do not tell apart); or
 * stopped so many minutes ago, its turn over.
 */
export type OutsideState =
  | { kind: "active" }
  | { kind: "busy"; minutes: number }
  | { kind: "stopped"; minutes: number };

export function outsideState(
  session: OutsideSession,
  now: number,
): OutsideState {
  const quiet = now - session.lastActiveAt;
  if (quiet < ACTIVE_MS) return { kind: "active" };
  const minutes = Math.max(1, Math.round(quiet / 60_000));
  return session.inTurn
    ? { kind: "busy", minutes }
    : { kind: "stopped", minutes };
}

/** Read again every half minute, as a session's file is written; more often while one is being read (`every`) */
export function useOutsideSessions(every = 30_000) {
  return useQuery({
    queryKey: ["shoal", "outside-sessions"],
    queryFn: shoalApi.outsideSessions,
    refetchInterval: every,
    staleTime: Math.min(15_000, every),
  });
}

/** The session as the Sessions page's reader takes it */
export function readerMeta(session: OutsideSession): SessionMeta {
  return {
    providerId: session.app,
    sessionId: session.sessionId,
    title: session.title ?? undefined,
    projectDir: session.cwd ?? null,
    createdAt: session.startedAt ?? undefined,
    lastActiveAt: session.lastActiveAt,
    sourcePath: session.sourcePath,
  };
}

/** Continues one in a terminal of the app, as a copy, and shows it; one at a time. The first value is the one under way */
export function useContinueOutside(): [
  string | null,
  (session: OutsideSession) => void,
] {
  const { t } = useTranslation();
  const [going, setGoing] = useState<string | null>(null);
  const go = (session: OutsideSession) => {
    if (going) return;
    setGoing(session.sessionId);
    void shoalApi
      .continueOutside(
        session.app,
        session.sessionId,
        session.cwd,
        launchSize(),
      )
      .then(showTerminal)
      .catch((e) => toast.error(errorText(t, e)))
      .finally(() => setGoing(null));
  };
  return [going, go];
}
