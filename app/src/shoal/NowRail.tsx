import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";
import { HoverTip } from "@/components/ui/hover-tip";
import { cn } from "@/lib/utils";
import { countdown, useTick } from "./agents";
import { KEYS } from "./keys";
import { useAgentsNow } from "./link";
import { useSiteVerdicts } from "./progress";
import {
  currentRow,
  isQuiet,
  outsideAgents,
  sessionSince,
  sessionState,
  sessionTitle,
  sessionWhere,
  unseenAfter,
  useNowSessions,
  type SessionState,
} from "./sessions";
import { Answers, SessionTile } from "./SessionTile";
import { askText, useSelectedTerminal } from "./terminal";

/** How many sessions the sidebar lists before the rest fold into one line */
const SHOWN = 5;

/**
 * The top of the sidebar: start a session, and the sessions running now. Each is a tile (who is doing it, how it
 * is going) with its name and where it is; one that waits for you is amber and says so in its second line, or
 * says there what it asks leave for, with Allow and Deny under it, when that question can be answered from here; the
 * one being looked at is white; one that finished a turn you have not looked at has its name in bold. They stand in
 * the order of `nowSessions` (those waiting for you first, tasks taken from Shoal first within a state), which is
 * also the control panel's and the keys'; an agent at work in a terminal of your own comes last and opens Your
 * agents.
 */
export function NowRail({
  collapsed,
  looking,
  onNew,
  onOpen,
  onOpenAll,
  onOpenAgents,
  head,
}: {
  collapsed: boolean;
  /** The row that opens the control panel itself, given how many run and how many wait for you */
  head: (counts: { all: number; waiting: number }) => ReactNode;
  /** The session page is open */
  looking: boolean;
  onNew: () => void;
  onOpen: (id: string) => void;
  onOpenAll: () => void;
  onOpenAgents: () => void;
}) {
  const { t } = useTranslation();
  const now = useTick(30_000);
  const selected = useSelectedTerminal();
  const { rows, list, paired, workspaces } = useNowSessions(
    looking ? selected : null,
  );
  const { data: marks } = useAgentsNow(paired);
  // the sidebar is always there: it is what tells the site's verdict on a delivered job
  useSiteVerdicts(workspaces);
  // with nothing picked the session page shows the first of these
  const current = looking ? currentRow(rows, selected)?.session.id : null;

  // what finished while you looked elsewhere: each session's state at the last reading, and those not yet looked at
  const track = useRef({
    before: new Map<string, SessionState>(),
    unseen: new Set<string>(),
  });
  const [, redraw] = useState(0);
  useEffect(() => {
    const { before, unseen } = track.current;
    const next = unseenAfter(unseen, before, list, current);
    track.current = {
      before: new Map(list.map((x) => [x.id, sessionState(x)])),
      unseen: next,
    };
    if (next.size !== unseen.size || [...next].some((id) => !unseen.has(id)))
      redraw((n) => n + 1);
  }, [list, current]);

  const items = [
    ...rows.map((row) => {
      const { session, job, claimed, state } = row;
      return {
        key: session.id,
        app: session.app,
        claimed,
        state,
        quiet: isQuiet(session),
        title: sessionTitle(session, job),
        // what it asks says that it waits, and for what
        asks: session.asking ? session : null,
        where: session.asking
          ? `${session.asking.tool} ${askText(session.asking)}`
          : state === "waiting"
            ? t("shoal.session.state.waiting")
            : sessionWhere(row, t("shoal.session.noFolder")),
        since:
          session.endedAt == null
            ? sessionSince(session, now)
            : t("shoal.session.state.ended"),
        on: session.id === current,
        unseen: track.current.unseen.has(session.id),
        open: () => onOpen(session.id),
      };
    }),
    ...outsideAgents(marks, list).map((mark) => ({
      key: `agent:${mark.login}`,
      app: mark.app,
      claimed: true,
      state: mark.state as SessionState,
      quiet: false,
      title: mark.login,
      asks: null,
      where:
        mark.state === "waiting"
          ? t("shoal.session.state.waiting")
          : t(`apps.${mark.app}`),
      since: mark.since ? countdown(now - mark.since) : "",
      on: false,
      unseen: false,
      open: onOpenAgents,
    })),
  ];
  const shown = items.slice(0, SHOWN);

  const newLabel = t("shoal.nav.new");
  return (
    <div className="flex shrink-0 flex-col">
      {collapsed ? (
        <HoverTip content={newLabel} side="right" disableHoverableContent>
          <button
            type="button"
            onClick={onNew}
            aria-label={newLabel}
            className="mx-auto flex h-8 w-12 shrink-0 items-center justify-center rounded-control text-fg-2 transition-colors hover:bg-subtle"
          >
            <Plus className="h-5 w-5" strokeWidth={1.5} />
          </button>
        </HoverTip>
      ) : (
        <button
          type="button"
          onClick={onNew}
          className="mx-2 mb-1 flex h-8 w-[220px] shrink-0 items-center gap-2 rounded-full bg-app px-3 text-start font-medium shadow-[0_0_0_1px_var(--border-strong),var(--nav-on-shadow)] transition-colors hover:bg-subtle"
        >
          <Plus className="h-4 w-4 text-fg-2" strokeWidth={1.5} />
          <span className="min-w-0 flex-1 truncate">{newLabel}</span>
          <kbd className="font-mono text-badge text-fg-3">{KEYS.new}</kbd>
        </button>
      )}
      <div className="mt-1 flex shrink-0 flex-col">
        {head({
          all: items.length,
          waiting: items.filter((item) => item.state === "waiting").length,
        })}
      </div>
      <div
        role="group"
        aria-label={t("shoal.nav.now")}
        className="flex shrink-0 flex-col gap-0.5"
      >
        {shown.map((item) => {
          const { state, on, title, where, since } = item;
          const waiting = state === "waiting";
          const name = `${title} · ${where}`;
          const tile = (
            <SessionTile
              app={item.app}
              claimed={item.claimed}
              state={state}
              quiet={item.quiet}
              ground={on ? "app" : "sidebar"}
            />
          );
          if (collapsed)
            return (
              <HoverTip
                key={item.key}
                content={name}
                side="right"
                disableHoverableContent
              >
                <button
                  type="button"
                  onClick={item.open}
                  aria-label={name}
                  aria-current={on ? "page" : undefined}
                  className={cn(
                    "mx-auto flex h-9 w-12 shrink-0 items-center justify-center rounded-control transition-colors",
                    on
                      ? "bg-app shadow-[var(--nav-on-shadow)]"
                      : waiting
                        ? "bg-waiting-wash"
                        : "hover:bg-subtle",
                  )}
                >
                  {tile}
                </button>
              </HoverTip>
            );
          return (
            <div
              key={item.key}
              className={cn(
                "mx-2 w-[220px] shrink-0 rounded-control transition-colors",
                on
                  ? "bg-app shadow-[var(--nav-on-shadow)]"
                  : waiting
                    ? "bg-waiting-wash"
                    : "hover:bg-subtle",
              )}
            >
              <button
                type="button"
                onClick={item.open}
                aria-current={on ? "page" : undefined}
                className="flex w-full items-center gap-2.5 rounded-control px-1.5 py-1.5 text-start"
              >
                {tile}
                <span className="flex min-w-0 flex-1 flex-col">
                  <span
                    className={cn(
                      "truncate leading-[18px]",
                      item.unseen ? "font-semibold" : on && "font-medium",
                    )}
                  >
                    {title}
                  </span>
                  <span
                    className={cn(
                      "truncate text-caption leading-[15px]",
                      item.asks && "font-mono text-badge",
                      waiting ? "text-waiting-text" : "text-fg-3",
                    )}
                  >
                    {where}
                  </span>
                </span>
                <span className="shrink-0 self-start pe-1 pt-0.5 font-mono text-badge tabular-nums text-fg-3">
                  {since}
                </span>
              </button>
              {item.asks && (
                <Answers session={item.asks} className="pb-1.5 ps-11" />
              )}
            </div>
          );
        })}
        {items.length > SHOWN && !collapsed && (
          <button
            type="button"
            onClick={onOpenAll}
            className="mx-2 w-[220px] shrink-0 rounded-control px-2 py-1 text-start text-caption text-fg-3 hover:bg-subtle hover:text-fg-1"
          >
            {t("shoal.nav.more", { count: items.length - SHOWN })}
          </button>
        )}
      </div>
    </div>
  );
}
