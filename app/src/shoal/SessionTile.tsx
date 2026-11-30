import { useTranslation } from "react-i18next";
import type { AppId } from "@/lib/api";
import type { TerminalInfo } from "@/lib/api/shoal";
import { AppGlyph } from "@/components/shell/AppGlyph";
import { cn } from "@/lib/utils";
import { FISH } from "./fish";
import { StateDot } from "./StateDot";
import type { SessionState } from "./sessions";
import { askText, useAnswer } from "./terminal";

/** One fish of the mark, level: the sign of a task taken from Shoal (the manual's mark for sizes under 24 px) */
export function Fish({ className }: { className?: string }) {
  return (
    <svg
      viewBox="515 310 608 242"
      fill="currentColor"
      aria-hidden="true"
      className={cn("shrink-0", className)}
    >
      <path d={FISH.d} />
    </svg>
  );
}

/**
 * A session's state as one mark: waiting for you breathes in amber, at work ripples in green (steady when the
 * client reports nothing), idle is a hollow ring, failed is red, ended is grey.
 */
export function SessionDot({
  state,
  quiet = false,
  size = "md",
}: {
  state: SessionState;
  quiet?: boolean;
  size?: "sm" | "md";
}) {
  if (state === "failed" || state === "ended" || (state === "working" && quiet))
    return (
      <span
        aria-hidden="true"
        className={cn(
          "shrink-0 rounded-full",
          size === "sm" ? "h-1.5 w-1.5" : "h-2 w-2",
          state === "failed"
            ? "bg-danger"
            : state === "ended"
              ? "bg-border-strong"
              : "bg-data-teal",
        )}
      />
    );
  return <StateDot state={state} size={size} />;
}

/** How a session is going: its mark, and the state's word in the state's colour (`word` says it another way) */
export function StateWord({
  state,
  quiet,
  word,
}: {
  state: SessionState;
  quiet?: boolean;
  word?: string;
}) {
  const { t } = useTranslation();
  return (
    <>
      <SessionDot state={state} quiet={quiet} />
      <span
        className={cn(
          "font-medium",
          state === "waiting"
            ? "text-waiting-text"
            : state === "failed"
              ? "text-danger-text"
              : "text-fg-1",
        )}
      >
        {word ?? t(`shoal.session.state.${state}`)}
      </span>
    </>
  );
}

/**
 * Who is doing it, with how it is going in the corner: a task taken from Shoal is the fish, swaying while it works
 * as the site's school does; your own session is its client's glyph. Both bare, read like an avatar with a
 * presence dot.
 */
export function SessionTile({
  app,
  claimed,
  state,
  quiet,
  ground = "sidebar",
}: {
  app: string;
  claimed: boolean;
  state: SessionState;
  quiet?: boolean;
  /** What the tile stands on, for the ring that sets the dot apart from it */
  ground?: "sidebar" | "app";
}) {
  return (
    <span className="relative grid h-7 w-7 shrink-0 place-items-center">
      {claimed ? (
        <Fish
          className={cn(
            "w-[19px] text-brand-ink",
            state === "working" && "shoal-swim",
          )}
        />
      ) : (
        <AppGlyph app={app as AppId} size={18} />
      )}
      <span
        className={cn(
          "absolute -bottom-[3px] -end-[3px] grid h-3 w-3 place-items-center rounded-full",
          ground === "app" ? "bg-app" : "bg-sidebar",
        )}
      >
        <SessionDot state={state} quiet={quiet} />
      </span>
    </span>
  );
}

/**
 * The two answers to what a waiting session asks leave for: Allow and Deny, each for this one call and never for
 * the next. Nothing shows when no question is held (the session's terminal asks it then).
 */
export function Answers({
  session,
  className,
}: {
  session: TerminalInfo;
  className?: string;
}) {
  const { t } = useTranslation();
  const [answering, answer] = useAnswer();
  if (!session.asking) return null;
  const say = (allow: boolean) => (event: React.MouseEvent) => {
    // the row around it opens the session: an answer is not that
    event.stopPropagation();
    answer(session, allow);
  };
  return (
    <span className={cn("flex shrink-0 items-center gap-1", className)}>
      <button
        type="button"
        disabled={answering !== null}
        onClick={say(true)}
        className="h-6 rounded-full border border-border-strong bg-surface px-2.5 text-caption font-medium text-fg-1 transition-colors hover:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      >
        {t("shoal.approvals.allow")}
      </button>
      <button
        type="button"
        disabled={answering !== null}
        onClick={say(false)}
        className="h-6 rounded-full px-2 text-caption font-medium text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      >
        {t("shoal.approvals.deny")}
      </button>
    </span>
  );
}

/**
 * What a waiting session asks leave for, on one line (the tool, then its command, file or address; the whole of it
 * on hover), with its two answers. It stands wherever the session's waiting shows.
 */
export function Ask({
  session,
  className,
}: {
  session: TerminalInfo;
  className?: string;
}) {
  const asking = session.asking;
  if (!asking) return null;
  return (
    <span className={cn("flex min-w-0 items-center gap-2", className)}>
      <span
        title={asking.what}
        className="min-w-0 flex-1 truncate font-mono text-badge text-fg-2"
      >
        <span className="text-fg-1">{asking.tool}</span> {askText(asking)}
      </span>
      <Answers session={session} />
    </span>
  );
}
