import { CircleDot, CircleDotDashed, GitPullRequest } from "lucide-react";
import type { Hand } from "@/lib/api/deeplink";
import { cn } from "@/lib/utils";

/**
 * What judged a delivery, as a shape: adopted is the track's flag, filled; not adopted the same flag, hollow; checks
 * that passed a solid disc; checks that failed a red ring; changes a reviewer asked a ring that turns back; checks
 * still running a dashed ring, turning; and a hollow ring where nothing judged it.
 */
export type Seal =
  | "accepted"
  | "declined"
  | "checked"
  | "failed"
  | "asked"
  | "running"
  | "none";

const INK: Record<Seal, string> = {
  accepted: "text-brand-ink",
  declined: "text-fg-2",
  checked: "text-fg-1",
  failed: "text-danger",
  asked: "text-fg-1",
  running: "text-fg-2",
  none: "text-fg-3",
};

/** A verdict's mark, drawn on a 16 px square; `size` scales it for a row */
export function VerdictMark({
  seal,
  size = 16,
  className,
}: {
  seal: Seal;
  size?: number;
  className?: string;
}) {
  const flag = seal === "accepted" || seal === "declined";
  return (
    <svg
      aria-hidden="true"
      data-seal={seal}
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn(
        "shrink-0",
        INK[seal],
        seal === "running" && "story-turning",
        className,
      )}
    >
      {flag ? (
        <>
          <path d="M4.25 14.25V2" />
          <path
            d="M4.25 2.5h8.5L10.4 5.4l2.35 2.9h-8.5z"
            fill={seal === "accepted" ? "currentColor" : "none"}
          />
          <circle
            cx="4.25"
            cy="14.25"
            r="1.5"
            fill="currentColor"
            stroke="none"
          />
        </>
      ) : seal === "checked" ? (
        <>
          <circle cx="8" cy="8" r="7" fill="currentColor" stroke="none" />
          <path d="M4.9 8.3l2.1 2.1 4.2-4.6" stroke="var(--bg-app)" />
        </>
      ) : (
        <>
          <circle
            cx="8"
            cy="8"
            r="6.25"
            strokeDasharray={seal === "running" ? "2.6 2.31" : undefined}
          />
          {seal === "failed" && <path d="M5.9 5.9l4.2 4.2M10.1 5.9l-4.2 4.2" />}
          {seal === "asked" && (
            <path d="M10.4 6v1.3a1.7 1.7 0 0 1-1.7 1.7H5.8M7.3 7.3 5.6 9l1.7 1.7" />
          )}
        </>
      )}
    </svg>
  );
}

/**
 * The site's three hand-overs as GitHub draws what each is about: an issue, a pull request, and, for an issue nobody
 * has opened yet, the issue's mark dashed
 */
const KIND = {
  take: CircleDot,
  review: GitPullRequest,
  propose: CircleDotDashed,
} as const;

export function KindMark({
  hand,
  className,
}: {
  hand: Hand;
  className?: string;
}) {
  const Icon = KIND[hand] ?? CircleDot;
  return (
    <Icon
      aria-hidden="true"
      strokeWidth={1.5}
      className={cn("h-3.5 w-3.5 shrink-0", className)}
    />
  );
}
