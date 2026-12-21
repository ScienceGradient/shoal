// A message handed to one of the person's agents (`shoal://v1/team`), between the link and the Team tab's sheet; and
// the sessions started that way, until each is put in the room it came from.

import { useEffect, useSyncExternalStore } from "react";

import { sessionHash, teamApi, type TeamLink } from "@/lib/api/team";
import { shoalApi } from "@/lib/api/shoal";

const HAND_EVENT = "shoal:team-hand";
let pending: TeamLink | null = null;

/** A link came: the Team tab opens (App listens) and shows its sheet. A newer link takes the place of one not shown yet. */
export function requestTeamHand(link: TeamLink) {
  pending = link;
  window.dispatchEvent(new Event(HAND_EVENT));
}

/** The link waiting for its sheet, once: whoever takes it shows it. */
export function takeTeamHand(): TeamLink | null {
  const link = pending;
  pending = null;
  if (link) window.dispatchEvent(new Event(HAND_EVENT));
  return link;
}

const onHand = (changed: () => void) => {
  window.addEventListener(HAND_EVENT, changed);
  return () => window.removeEventListener(HAND_EVENT, changed);
};

/** The link that waits for its sheet, as it changes */
export function usePendingTeamHand(): TeamLink | null {
  return useSyncExternalStore(onHand, () => pending);
}

/** Calls `handler` whenever a link comes (and at once for one that came before) */
export function useTeamHandRequests(handler: () => void) {
  useEffect(() => {
    if (pending) handler();
    return onHand(() => {
      if (pending) handler();
    });
  }, []);
}

// ---- putting a session started on a message in its room -------------------------------------------------------------
// The session's own id is known once its client says it (a moment after it starts), and the site knows the session
// once the agent's listener here has told it: then the session goes in the room, as the person would put it there from
// the room's page. Kept across a restart; given up after half an hour (no listener runs for that space here).

const MAPS_KEY = "shoal.team.maps";
const GIVE_UP = 30 * 60_000;

export interface ToMap {
  terminal: string;
  space: string;
  group: number;
  at: number;
}

function kept(): ToMap[] {
  try {
    const all = JSON.parse(localStorage.getItem(MAPS_KEY) ?? "[]") as ToMap[];
    return Array.isArray(all) ? all.filter((m) => Date.now() - m.at < GIVE_UP) : [];
  } catch {
    return [];
  }
}

function keep(all: ToMap[]) {
  localStorage.setItem(MAPS_KEY, JSON.stringify(all));
}

export function mapWhenKnown(terminal: string, space: string, group: number) {
  keep([...kept().filter((m) => m.terminal !== terminal), { terminal, space, group, at: Date.now() }]);
}

/** One round: each session waiting to go in its room goes there if the site knows it now. The ones put in, by terminal. */
export async function mapKnown(): Promise<string[]> {
  const waiting = kept();
  keep(waiting);
  if (!waiting.length) return [];
  const terminals = await shoalApi.terminals();
  const done: string[] = [];
  for (const m of waiting) {
    const info = terminals.find((t) => t.id === m.terminal);
    if (!info || info.endedAt) {
      done.push(m.terminal);
      continue;
    }
    if (!info.session) continue;
    try {
      const hash = await sessionHash(info.session);
      const room = await teamApi.roomSessions(m.space, m.group);
      if (room.sessions.some((s) => s.hash === hash)) {
        done.push(m.terminal);
        continue;
      }
      const free = room.available.find((s) => s.hash === hash);
      if (free) {
        await teamApi.roomMap(m.space, m.group, free.id, true);
        done.push(m.terminal);
      }
    } catch {
      // the site or the person's session is away for now: the next round asks again
    }
  }
  if (done.length) keep(kept().filter((m) => !done.includes(m.terminal)));
  return done;
}

/** Puts the sessions started on a message in their rooms, every 10 seconds while any waits. Mounted once, in App. */
export function TeamAutoMap() {
  useEffect(() => {
    let alive = true;
    let running = false;
    // a round slower than the timer (a slow site) is not overlapped by the next one
    const round = async () => {
      if (!alive || running || !kept().length) return;
      running = true;
      await mapKnown()
        .catch(() => undefined)
        .finally(() => (running = false));
    };
    void round();
    const timer = window.setInterval(round, 10_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);
  return null;
}
