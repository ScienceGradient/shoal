// What in the person's team spaces is for them (`team_attention` in the backend): the messages that mention them, a
// person's to everyone, answers to theirs, not yet read. Opening a room reads its own; a notification, once the
// window comes back, opens the room it was about.

import { listen } from "@tauri-apps/api/event";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useSyncExternalStore } from "react";

import { teamApi, type AttentionItem } from "@/lib/api/team";

export const ATTENTION_EVENT = "team-attention";
export const attentionKey = ["team", "attention"] as const;

/** The unread items, oldest first, as the backend says them */
export function useTeamAttention() {
  const qc = useQueryClient();
  useEffect(() => {
    const off = listen<AttentionItem[]>(ATTENTION_EVENT, ({ payload }) => qc.setQueryData(attentionKey, payload));
    return () => void off.then((f) => f()).catch(() => undefined);
  }, [qc]);
  return useQuery({ queryKey: attentionKey, queryFn: teamApi.attention });
}

// ---- the room to open ------------------------------------------------------------------------------------------------
const WANT_EVENT = "shoal:team-room-wanted";
let wanted: { space: string; group: number } | null = null;

/** Asks the Team tab to open a room (App opens the tab, the tab its page) */
export function wantRoom(space: string, group: number) {
  wanted = { space, group };
  window.dispatchEvent(new Event(WANT_EVENT));
}

/** The room is open: nothing more is wanted */
export function roomOpened(space: string, group: number) {
  if (wanted && wanted.space === space && wanted.group === group) {
    wanted = null;
    window.dispatchEvent(new Event(WANT_EVENT));
  }
}

const onWant = (changed: () => void) => {
  window.addEventListener(WANT_EVENT, changed);
  return () => window.removeEventListener(WANT_EVENT, changed);
};

/** The room wanted open, as it changes */
export function useWantedRoom() {
  return useSyncExternalStore(onWant, () => wanted);
}

/** Calls `openTab` when a room is wanted (and at once for one wanted before) */
export function useTeamRoomRequests(openTab: () => void) {
  const ref = useRef(openTab);
  ref.current = openTab;
  useEffect(() => {
    if (wanted) ref.current();
    return onWant(() => {
      if (wanted) ref.current();
    });
  }, []);
}

/** The page of a room */
export const roomPath = (space: string, group: number) => `/spaces/${encodeURIComponent(space)}/chat?group=${group}`;

/**
 * New items came while the window was away (the backend notified them): coming back to it opens the room of the
 * newest, once.
 */
export function useOpenRoomOnReturn() {
  useEffect(() => {
    let told: AttentionItem | null = null;
    let seen = new Set<number>();
    const off = listen<AttentionItem[]>(ATTENTION_EVENT, ({ payload }) => {
      const fresh = payload.filter((i) => !seen.has(i.id));
      seen = new Set(payload.map((i) => i.id));
      if (!document.hasFocus() && fresh.length) told = fresh[fresh.length - 1];
    });
    const onFocus = () => {
      const item = told;
      told = null;
      if (item) wantRoom(item.space, item.group);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      void off.then((f) => f()).catch(() => undefined);
    };
  }, []);
}
