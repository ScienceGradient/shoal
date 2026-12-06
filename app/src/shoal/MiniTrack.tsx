import { cn } from "@/lib/utils";
import { STOPS } from "./sessions";

/** Between two stops' centres, in px */
const STEP = 12;

/**
 * Where a job stands, small enough for a row, drawn as the site draws progress: the four stops as dots on a line.
 * The stops passed are filled and joined by the dark line; the one it is at is a ring, sand while it waits on
 * someone, red when its check failed; the ones ahead are hollow. A shift's board draws its issues on the same four
 * dots: there the stop an issue is at is the working dot while a session is on it (`ring`), and an issue that
 * cannot start, or was dropped, has a dashed line and no stop (`held`).
 */
export function MiniTrack({
  reached,
  current,
  failed = false,
  ring = "waiting",
  held = false,
}: {
  /** The last stop passed (`stopOf`); -1 before the first */
  reached: number;
  /** The stop it is at now; -1 for none */
  current: number;
  failed?: boolean;
  /** What the stop it is at says: someone is waited on (sand), a session is at work (the teal dot), or neither */
  ring?: "waiting" | "working" | "plain";
  held?: boolean;
}) {
  const last = STOPS.length - 1;
  return (
    <span
      aria-hidden="true"
      className="relative inline-block h-1.5 shrink-0"
      style={{ width: STEP * last + 6 }}
    >
      <span
        className={cn(
          "absolute inset-x-[3px] top-[2.5px] h-px",
          held
            ? "bg-[repeating-linear-gradient(90deg,var(--border-strong)_0_3px,transparent_3px_6px)]"
            : "bg-border-strong",
        )}
      />
      {reached > 0 && (
        <span
          className="absolute start-[3px] top-[2.5px] h-px bg-fg-1"
          style={{ width: STEP * Math.min(reached, last) }}
        />
      )}
      {STOPS.map((stop, at) => (
        <span
          key={stop}
          className={cn(
            "absolute top-0 h-1.5 w-1.5 rounded-full",
            at <= reached
              ? "bg-fg-1"
              : at === current
                ? failed
                  ? "bg-app shadow-[inset_0_0_0_1.5px_var(--danger)]"
                  : ring === "working"
                    ? "shoal-ripple bg-data-teal"
                    : ring === "plain"
                      ? "bg-app shadow-[inset_0_0_0_1.5px_var(--text-1)]"
                      : "bg-app shadow-[inset_0_0_0_1.5px_var(--waiting)]"
                : "bg-app shadow-[inset_0_0_0_1px_var(--border-strong)]",
          )}
          style={{ insetInlineStart: STEP * at }}
        />
      ))}
    </span>
  );
}
