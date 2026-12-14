// Terminals in the app: the list the backend keeps (src-tauri/src/shoal/terminal.rs), the one shown, and the small
// rules the page draws them by. Starting one goes through the provider's card or the agent's page; showing it opens
// the terminals page (App listens for SHOW_TERMINAL).

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import {
  shoalApi,
  type TerminalInfo,
  type TerminalSize,
} from "@/lib/api/shoal";
import { toast } from "@/lib/toast";
import { errorText } from "./errors";

export const terminalsKey = ["shoal", "terminals"] as const;

/** The backend's word that a terminal started, ended or was closed */
const TERMINALS_CHANGED = "shoal-terminals-changed";

/** Asks the app to open the terminals page */
export const SHOW_TERMINAL = "shoal:show-terminal";

/**
 * Stops a Tauri listener. Its unlisten is async inside and rejects when the listener is already gone (a reload, a
 * page that left before the listener was registered); that is no error for a page that is leaving.
 */
export function stopListening(unlisten: () => unknown) {
  try {
    void Promise.resolve(unlisten()).catch(() => {});
  } catch {
    // already gone
  }
}

// One listener for the window, however many components read the list: a notice then asks for the list once, where a
// listener per reader asked once each and dropped all but the last answer. It lasts as long as the window, as the
// sessions do; `readers` counts the components reading through each query client.
const readers = new Map<QueryClient, number>();
let listening: Promise<unknown> | null = null;
function ensureListening() {
  listening ??= listen(TERMINALS_CHANGED, () => {
    for (const client of readers.keys())
      void client.invalidateQueries({ queryKey: terminalsKey });
  }).catch(() => {
    listening = null;
  });
}

export function useTerminals() {
  const queryClient = useQueryClient();
  useEffect(() => {
    readers.set(queryClient, (readers.get(queryClient) ?? 0) + 1);
    ensureListening();
    return () => {
      const left = (readers.get(queryClient) ?? 1) - 1;
      if (left > 0) readers.set(queryClient, left);
      else readers.delete(queryClient);
    };
  }, [queryClient]);
  return useQuery({ queryKey: terminalsKey, queryFn: shoalApi.terminals });
}

/**
 * A notification said a session waits for you (`shoal-terminal-waiting`): coming back to the window opens that
 * session, once, if it still waits.
 */
export function useAnswerOnReturn(open: (id: string) => void) {
  const queryClient = useQueryClient();
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    let told: string | null = null;
    let unlisten: (() => unknown) | undefined;
    let gone = false;
    const onFocus = () => {
      const id = told;
      told = null;
      const list = queryClient.getQueryData<TerminalInfo[]>(terminalsKey);
      const session = list?.find((x) => x.id === id);
      if (session && session.endedAt == null && session.activity === "waiting")
        openRef.current(session.id);
    };
    window.addEventListener("focus", onFocus);
    void listen<string>("shoal-terminal-waiting", (event) => {
      told = event.payload;
    })
      .then((un) => {
        if (gone) stopListening(un);
        else unlisten = un;
      })
      .catch(() => {});
    return () => {
      gone = true;
      window.removeEventListener("focus", onFocus);
      if (unlisten) stopListening(unlisten);
    };
  }, [queryClient]);
}

// The session the person looks at: its terminal drawn to be typed in (its session page open), in a window that has
// the focus. The backend holds what a session asks leave for, to be answered on Now or in the tray, only while the
// session is not this one; so it is told at each change, in order, and a call that fails changes nothing here.
let shown: string | null = null;
let watching = false;
let saying: Promise<unknown> = Promise.resolve();
function sayFront() {
  const id = shown && !document.hidden && document.hasFocus() ? shown : null;
  saying = saying.then(() => shoalApi.terminalFront(id)).catch(() => {});
}

/** A session's terminal is drawn to be typed in (its session page opened), or no longer is (`null`) */
export function showFront(id: string | null) {
  shown = id;
  if (!watching) {
    watching = true;
    window.addEventListener("focus", sayFront);
    window.addEventListener("blur", sayFront);
    document.addEventListener("visibilitychange", sayFront);
  }
  sayFront();
}

/** The session whose terminal is drawn to be typed in */
export const shownFront = (): string | null => shown;

/** What a session asks leave for, on one line: a command of several lines shows where its lines break */
export function askText(asking: NonNullable<TerminalInfo["asking"]>): string {
  return asking.what.trim().replace(/\s*\n\s*/g, " ⏎ ");
}

/**
 * Allows or denies, this once, what a session asks leave for: one answer at a time (the first value is the question
 * being answered). A question that is gone by then (answered in the terminal, let go) says so and leaves its row.
 */
export function useAnswer(): [
  string | null,
  (session: TerminalInfo, allow: boolean) => void,
] {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [answering, setAnswering] = useState<string | null>(null);
  const answer = (session: TerminalInfo, allow: boolean) => {
    const asking = session.asking;
    if (!asking || answering) return;
    setAnswering(asking.id);
    void shoalApi
      .terminalAnswer(session.id, asking.id, allow)
      .catch((e) => toast.error(errorText(t, e)))
      .finally(() => {
        setAnswering(null);
        void queryClient.invalidateQueries({ queryKey: terminalsKey });
      });
  };
  return [answering, answer];
}

/** The output's bytes, as xterm takes them (they are not always whole UTF-8 characters) */
export function decodeOutput(data: string): Uint8Array {
  const text = atob(data);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

/** An ended terminal its client can be started again in, with its session */
export function resumable(info: TerminalInfo): boolean {
  if (info.endedAt == null || !info.source) return false;
  return info.app === "codex" || (info.app === "claude" && !!info.session);
}

/** Compare the folder as the terminal, client and command wrote it. Keep POSIX names case-sensitive. */
export function sameSessionFolder(
  a?: string | null,
  b?: string | null,
): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/;
  if (!windows.test(a) || !windows.test(b)) return false;
  const key = (path: string) =>
    path
      .replace(/^\\\\\?\\UNC\\/i, "\\\\")
      .replace(/^\\\\\?\\(?=[A-Za-z]:[\\/])/, "")
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
  return key(a) === key(b);
}

/** The folder's own name; the path above it matters less in a list */
export function folderName(cwd?: string | null): string {
  if (!cwd) return "";
  const trimmed = cwd.replace(/[\\/]+$/, "");
  const at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return at < 0 ? trimmed : trimmed.slice(at + 1) || trimmed;
}

// A new terminal starts at the size the last one was drawn at; the page fits it as soon as it shows
let lastSize: TerminalSize = { cols: 120, rows: 32 };
export const launchSize = (): TerminalSize => lastSize;
export function rememberSize(size: TerminalSize) {
  if (size.cols > 0 && size.rows > 0) lastSize = size;
}

// The terminal shown on the page, kept outside it so a launch elsewhere can pick it
let selected: string | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function selectTerminal(id: string | null) {
  selected = id;
  listeners.forEach((l) => l());
}

export const selectedTerminal = (): string | null => selected;

export function useSelectedTerminal(): string | null {
  return useSyncExternalStore(subscribe, selectedTerminal);
}

/** Shows a terminal that was just started: selects it and opens the terminals page */
export function showTerminal(info: TerminalInfo) {
  selectTerminal(info.id);
  window.dispatchEvent(new CustomEvent(SHOW_TERMINAL, { detail: info.id }));
}

/**
 * Resumes an ended session in a new terminal and shows it: one at a time from a page (the backend refuses a second
 * one too). The first value is the session being resumed.
 */
export function useResume(): [string | null, (id: string) => void] {
  const { t } = useTranslation();
  const [resuming, setResuming] = useState<string | null>(null);
  const resume = (id: string) => {
    if (resuming) return;
    setResuming(id);
    void shoalApi
      .terminalResume(id, launchSize())
      .then(showTerminal)
      .catch((e) => toast.error(errorText(t, e)))
      .finally(() => setResuming(null));
  };
  return [resuming, resume];
}
