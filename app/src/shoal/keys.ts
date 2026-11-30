// Keys that move between the control panel and its sessions from anywhere in the app, as a terminal multiplexer
// moves between its panes: back to Now, the Nth session as Now orders it, and the next one waiting for you. On a
// Mac they go with ⌘, which a terminal never receives; elsewhere with Ctrl+Shift, as Ctrl alone belongs to the
// terminal (Ctrl+J is a newline there, Ctrl+[ is Esc). A new session is ⌘N, or Ctrl+N.

import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { WorkspaceInfo } from "@/lib/api/shoal";
import { isMac } from "@/lib/platform";
import { workspacesKey } from "./link";
import { nowSessions, sessionState, type Session } from "./sessions";
import { selectedTerminal, terminalsKey } from "./terminal";

/** How the keys read in a tooltip */
export const KEYS = {
  now: isMac() ? "⌘↑" : "Ctrl+Shift+↑",
  nth: isMac() ? "⌘1–9" : "Ctrl+Shift+1–9",
  next: isMac() ? "⌘J" : "Ctrl+Shift+J",
  new: isMac() ? "⌘N" : "Ctrl+N",
};

export type SessionKey =
  | { go: "now" }
  | { go: "nth"; n: number }
  | { go: "next" }
  | { go: "new" };

/** What a key press asks for, if it is one of these */
export function sessionKey(
  e: Pick<
    KeyboardEvent,
    "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey"
  >,
  mac: boolean,
): SessionKey | null {
  if (
    e.key.toLowerCase() === "n" &&
    (e.metaKey || e.ctrlKey) &&
    !e.shiftKey &&
    !e.altKey
  )
    return { go: "new" };
  const held = mac
    ? e.metaKey && !e.ctrlKey && !e.shiftKey
    : e.ctrlKey && e.shiftKey && !e.metaKey;
  if (!held || e.altKey) return null;
  if (e.key === "ArrowUp" || (mac && e.key === "[")) return { go: "now" };
  if (e.code === "KeyJ") return { go: "next" };
  const digit = /^Digit([1-9])$/.exec(e.code);
  return digit ? { go: "nth", n: Number(digit[1]) } : null;
}

/** The next session waiting for you after the one open now, round to the first */
export function nextWaiting(
  order: Session[],
  open: string | null,
): Session | undefined {
  const waiting = order.filter((s) => sessionState(s) === "waiting");
  const at = waiting.findIndex((s) => s.id === open);
  return waiting[(at + 1) % Math.max(1, waiting.length)];
}

/** Whether a key went to a text field of the page, which keeps it. A terminal's hidden field counts with `terminal`. */
export function typing(target: EventTarget | null, terminal = false): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (!terminal && target.classList.contains("xterm-helper-textarea"))
    return false;
  return (
    target.isContentEditable ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement
  );
}

/**
 * Back to Now, the Nth session, the next one waiting for you. The list is read when a key asks for it, so the app's
 * root, where this runs, is not drawn again each time a session says what it is doing. (A new session is the app's
 * own key: it does not keep the key from the terminal.)
 */
export function useSessionKeys({
  onNow,
  onOpen,
}: {
  onNow: () => void;
  onOpen: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const on = useRef({ onNow, onOpen });
  on.current = { onNow, onOpen };
  useEffect(() => {
    const mac = isMac();
    const order = () =>
      nowSessions(
        queryClient.getQueryData<Session[]>(terminalsKey) ?? [],
        queryClient.getQueryData<WorkspaceInfo[]>(workspacesKey),
      ).map((r) => r.session);
    const onKey = (e: KeyboardEvent) => {
      const key = sessionKey(e, mac);
      if (!key || key.go === "new" || e.defaultPrevented) return;
      if (key.go === "now" && typing(e.target)) return;
      const to =
        key.go === "now"
          ? null
          : key.go === "nth"
            ? order()[key.n - 1]
            : nextWaiting(order(), selectedTerminal());
      if (key.go !== "now" && !to) return;
      e.preventDefault();
      e.stopPropagation();
      if (to) on.current.onOpen(to.id);
      else on.current.onNow();
    };
    // before the terminal sees it
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [queryClient]);
}
