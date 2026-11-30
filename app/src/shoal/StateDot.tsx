import { forwardRef, type HTMLAttributes } from "react";
import { MessageCircle } from "lucide-react";
import { cn } from "@/lib/utils";

export type AgentState = "waiting" | "working" | "idle";

/**
 * One mark per agent state, always next to words: waiting for you breathes in sand, working ripples in the lagoon's teal every
 * three beats, idle is a hollow ring. With motion reduced the breath stands as a sand ring and the ripple as a solid dot.
 */
export function StateDot({
  state,
  size = "md",
  className,
}: {
  state: AgentState;
  size?: "sm" | "md";
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "shrink-0 rounded-full",
        size === "sm" ? "h-1.5 w-1.5" : "h-2 w-2",
        state === "waiting"
          ? "shoal-breathe bg-waiting"
          : state === "working"
            ? "shoal-ripple bg-data-teal"
            : "border-[1.5px] border-fg-3",
        className,
      )}
    />
  );
}

/**
 * How many items wait for an agent in the channels, beside it as its state dot is: a speech mark and the number, in
 * the grey of the other counts. What it counts is said by whoever shows it (a hover tip, the row's name).
 */
export const ChannelCount = forwardRef<
  HTMLSpanElement,
  { count: number } & HTMLAttributes<HTMLSpanElement>
>(function ChannelCount({ count, className, ...rest }, ref) {
  return (
    <span
      ref={ref}
      {...rest}
      className={cn(
        "flex shrink-0 items-center gap-0.5 text-caption tabular-nums text-fg-3",
        className,
      )}
    >
      <MessageCircle
        aria-hidden="true"
        className="h-3 w-3"
        strokeWidth={1.75}
      />
      {count}
    </span>
  );
});
