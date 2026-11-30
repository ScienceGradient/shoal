// How each session has been going over the last half hour, as the workbench saw it: the state it was in at each
// change. Drawn as a strip on the control panel's list (`StateTrace`), so among many sessions the one stuck waiting,
// or idle for long, shows without opening it. Kept in memory while the app runs; before the first reading of a
// session nothing is known, and nothing is drawn.

import { useEffect, useState } from "react";
import { sessionState, type Session, type SessionState } from "./sessions";

/** How far back the strip reaches */
export const TRACE_MS = 30 * 60_000;

export interface Mark {
  at: number;
  state: SessionState;
}

export type Traces = Map<string, Mark[]>;

/**
 * Adds what changed since the last reading, drops what is older than the strip (keeping the state it started in).
 * A change is marked when the session says it happened (its end, or when its client last said what it was doing),
 * not when it was read: the panel reads only while it is open, and a wait that began while another page was up
 * is as long as it was. A session that does not say (a host older than `activityAt`) is marked from its start at
 * its first reading, and at the reading after that. Never before the mark it follows, nor after now.
 */
export function noteStates(
  traces: Traces,
  sessions: Session[],
  now: number,
): Traces {
  const next: Traces = new Map();
  for (const s of sessions) {
    const marks = [...(traces.get(s.id) ?? [])];
    const state = sessionState(s);
    const last = marks.at(-1);
    if (last?.state !== state) {
      const said = s.endedAt ?? s.activityAt ?? (last ? now : s.startedAt);
      const since = Math.min(now, said);
      marks.push({ at: Math.max(last?.at ?? since, since), state });
    }
    const from = now - TRACE_MS;
    while (marks.length > 1 && marks[1].at <= from) marks.shift();
    next.set(s.id, marks);
  }
  return next;
}

/** Which state to draw when a cell saw several: what needs you shows even when it was short */
const WEIGHT: Record<SessionState, number> = {
  waiting: 4,
  failed: 3,
  working: 2,
  idle: 1,
  ended: 0,
};

/**
 * The strip as `count` cells, oldest first, each the weightiest state seen in it; `null` for a cell before the first
 * reading
 */
export function traceCells(
  marks: Mark[],
  now: number,
  count = 30,
): (SessionState | null)[] {
  const step = TRACE_MS / count;
  const from = now - TRACE_MS;
  return Array.from({ length: count }, (_, i) => {
    const start = from + i * step;
    const end = start + step;
    let best: SessionState | null = null;
    for (let m = 0; m < marks.length; m++) {
      const lasts = marks[m + 1]?.at ?? Infinity;
      if (marks[m].at >= end || lasts <= start) continue;
      const state = marks[m].state;
      if (best === null || WEIGHT[state] > WEIGHT[best]) best = state;
    }
    return best;
  });
}

let shared: Traces = new Map();

/**
 * The traces of these sessions, updated at each reading of them. Before the first reading (`undefined`) nothing is
 * noted: the list must be the reading itself, not one made anew at each render, which would note, draw and note
 * again without end.
 */
export function useTraces(sessions: Session[] | undefined): Traces {
  const [traces, setTraces] = useState(shared);
  useEffect(() => {
    if (!sessions) return;
    shared = noteStates(shared, sessions, Date.now());
    setTraces(shared);
  }, [sessions]);
  return traces;
}
