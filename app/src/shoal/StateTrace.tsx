import { cn } from "@/lib/utils";
import { traceCells, type Mark } from "./trace";
import type { SessionState } from "./sessions";

const LIT: Record<SessionState, string> = {
  working: "bg-[color-mix(in_srgb,var(--data-teal)_75%,transparent)]",
  waiting: "bg-waiting",
  failed: "bg-danger",
  idle: "",
  ended: "",
};

/**
 * A session's last half hour along the foot of its line, oldest on the left: runs of teal while it worked, sand
 * while it waited for you, red when it failed, and the plain hairline while it was idle or before the workbench
 * saw it. In a column of sessions the lines that part them are their histories: which one has waited long, or
 * done nothing for a while.
 */
export function StateTrace({
  marks,
  now,
  className,
}: {
  marks: Mark[];
  now: number;
  className?: string;
}) {
  const runs: { state: SessionState | null; cells: number }[] = [];
  for (const state of traceCells(marks, now)) {
    const last = runs.at(-1);
    if (last && last.state === state) last.cells++;
    else runs.push({ state, cells: 1 });
  }
  return (
    <span
      aria-hidden="true"
      className={cn("pointer-events-none flex h-[2px] bg-border", className)}
    >
      {runs.map((run, i) => (
        <span
          key={i}
          className={cn("basis-0", run.state && LIT[run.state])}
          style={{ flexGrow: run.cells }}
        />
      ))}
    </span>
  );
}
