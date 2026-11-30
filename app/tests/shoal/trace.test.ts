import { describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import type { Session } from "@/shoal/sessions";
import {
  noteStates,
  traceCells,
  TRACE_MS,
  useTraces,
  type Traces,
} from "@/shoal/trace";

// a session whose client said what it was doing at `activityAt` (a host older than that field gives none)
const session = (activity: Session["activity"], activityAt?: number): Session =>
  ({
    id: "s",
    app: "claude",
    title: "default",
    startedAt: 0,
    activity,
    activityAt,
  }) as Session;

const MIN = 60_000;

describe("a session's trace", () => {
  it("marks a state only when it changes", () => {
    let traces: Traces = new Map();
    traces = noteStates(traces, [session("working", 1 * MIN)], 1 * MIN);
    traces = noteStates(traces, [session("working", 1 * MIN)], 2 * MIN);
    traces = noteStates(traces, [session("waiting", 3 * MIN)], 3 * MIN);
    expect(traces.get("s")).toEqual([
      { at: 1 * MIN, state: "working" },
      { at: 3 * MIN, state: "waiting" },
    ]);
  });

  it("dates a change by when the session says it happened, not by when it was read", () => {
    // read while it worked, then again twenty minutes on: it has waited for eighteen of them
    let traces: Traces = new Map();
    traces = noteStates(traces, [session("working", 1 * MIN)], 2 * MIN);
    traces = noteStates(traces, [session("waiting", 4 * MIN)], 22 * MIN);
    expect(traces.get("s")).toEqual([
      { at: 1 * MIN, state: "working" },
      { at: 4 * MIN, state: "waiting" },
    ]);
    // an end is dated by its own time too, and nothing is dated after now or before the mark it follows
    const ended = { ...session("waiting", 4 * MIN), endedAt: 20 * MIN };
    traces = noteStates(traces, [ended], 25 * MIN);
    expect(traces.get("s")?.at(-1)).toEqual({ at: 20 * MIN, state: "ended" });
    const early = noteStates(
      new Map([["s", [{ at: 5 * MIN, state: "working" as const }]]]),
      [session("waiting", 3 * MIN)],
      6 * MIN,
    );
    expect(early.get("s")?.at(-1)).toEqual({ at: 5 * MIN, state: "waiting" });
  });

  it("dates a session that does not say from its start, then by its readings", () => {
    let traces: Traces = new Map();
    traces = noteStates(traces, [session("working")], 1 * MIN);
    traces = noteStates(traces, [session("waiting")], 3 * MIN);
    expect(traces.get("s")).toEqual([
      { at: 0, state: "working" },
      { at: 3 * MIN, state: "waiting" },
    ]);
  });

  it("keeps the state the strip starts in, and forgets the rest of what is older", () => {
    let traces: Traces = new Map();
    traces = noteStates(traces, [session("working", 0)], 0);
    traces = noteStates(traces, [session("done", 5 * MIN)], 5 * MIN);
    traces = noteStates(traces, [session("waiting", 10 * MIN)], 10 * MIN);
    traces = noteStates(
      traces,
      [session("waiting", 10 * MIN)],
      10 * MIN + TRACE_MS,
    );
    expect(traces.get("s")).toEqual([{ at: 10 * MIN, state: "waiting" }]);
  });

  it("notes nothing, and draws once, while the sessions are not read yet", () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useTraces(undefined);
    });
    expect(result.current.size).toBe(0);
    expect(renders).toBe(1);
  });

  it("draws nothing before the first reading, and a short wait in a cell as waiting", () => {
    const now = 60 * MIN;
    const cells = traceCells(
      [
        { at: now - 10 * MIN, state: "working" },
        { at: now - 5 * MIN - 10_000, state: "waiting" },
        { at: now - 5 * MIN - 5_000, state: "working" },
      ],
      now,
      30,
    );
    // a cell a minute: the first reading was ten minutes ago
    expect(cells.slice(0, 20)).toEqual(Array(20).fill(null));
    expect(cells[20]).toBe("working");
    // the cell of the five seconds it waited
    expect(cells[24]).toBe("waiting");
    expect(cells[29]).toBe("working");
  });
});
