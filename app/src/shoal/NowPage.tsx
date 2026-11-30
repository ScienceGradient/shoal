import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowUpRight,
  CornerDownLeft,
  LayoutGrid,
  MessageCircle,
  Plus,
  Rows3,
  ShieldCheck,
} from "lucide-react";
import type { AppId } from "@/lib/api";
import { settingsApi } from "@/lib/api";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AppGlyph } from "@/components/shell/AppGlyph";
import { Button } from "@/components/ui/button";
import { HoverTip } from "@/components/ui/hover-tip";
import { cn } from "@/lib/utils";
import { useTick } from "./agents";
import { SHOAL_WEBSITE } from "./brand";
import {
  channelUrl,
  openPairing,
  profileUrl,
  useAgentsNow,
  useChannels,
} from "./link";
import {
  STATE_ORDER,
  agentOf,
  budgetOf,
  isQuiet,
  outsideAgents,
  sessionSince,
  sessionTitle,
  sessionWhere,
  stopOf,
  useNowSessions,
  type NowRow,
  type SessionState,
} from "./sessions";
import { siteStops, taskParts, useProgress } from "./progress";
import { useNowLayout } from "./prefs";
import { KEYS, nextWaiting, typing } from "./keys";
import { paneName, zoom } from "./motion";
import { StateTrace } from "./StateTrace";
import { useTraces, type Mark, type Traces } from "./trace";
import { MiniTrack } from "./MiniTrack";
import { Ask, Fish, SessionDot, SessionTile, StateWord } from "./SessionTile";
import { JobTurn } from "./TaskStory";
import { TerminalView } from "./TerminalView";
import { folderName, useSelectedTerminal, useTerminals } from "./terminal";
import {
  outsideOnly,
  outsideState,
  useContinueOutside,
  useOutsideSessions,
  whereKey,
} from "./outside";
import { OutsideReader } from "./OutsideReader";
import type { OutsideSession, TaskProgress } from "@/lib/api/shoal";

/**
 * At most this many screens on the wall, each a terminal drawn live: past four to six, the tools that watch many
 * agents all turn to rows with one live preview (cmux, Parallel Code, Zellij, agent-deck)
 */
const SCREENS = 6;
/** The smallest a screen is drawn; below it the panel turns to the list, when the layout is left to it */
const MIN_W = 320;
const MIN_H = 200;

/**
 * How many columns the panel's screens stand in: about as many as keep each screen near 16 : 10 in the room there
 * is, never more than the sessions or than the width holds.
 */
export function columnsFor(count: number, width: number, height: number) {
  if (count <= 1 || width <= 0) return 1;
  const most = width >= 1400 ? 4 : width >= 880 ? 3 : 2;
  const room = width / Math.max(height, 320) / 1.6;
  return Math.min(
    count,
    most,
    Math.max(1, Math.round(Math.sqrt(count * room))),
  );
}

/** How many screens the room holds at their smallest (all of them before it is measured) */
export function screensFit(width: number, height: number) {
  if (width <= 0 || height <= 0) return SCREENS;
  const columns = Math.max(1, Math.floor((width + 1) / (MIN_W + 1)));
  const lines = Math.max(1, Math.floor((height + 1) / (MIN_H + 1)));
  return Math.min(SCREENS, columns * lines);
}

/** The size of a box, kept up to date as the window resizes */
function useBox<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const seen = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setBox((b) =>
        b.width === Math.round(width) && b.height === Math.round(height)
          ? b
          : { width: Math.round(width), height: Math.round(height) },
      );
    });
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  return [ref, box] as const;
}

type Row = NowRow;

/** The states the list is grouped by: the order `nowSessions` puts its rows in, without the ended, which it leaves out */
const GROUPS = STATE_ORDER.filter((state) => state !== "ended");

/**
 * Now, the control panel: every session running on this computer at once, those waiting for you first, as a
 * terminal multiplexer shows its panes. While they fit, each is its terminal's live screen under its line (the
 * wall); when there are more, the list grouped by state, each row with its last half hour as a strip, beside the
 * live screen of the one picked. ↑↓ (and ←→ on the wall) pick, ↵ opens, and the session grows out of its screen;
 * ⌘↑ brings it back. A task taken from Shoal is told apart by small things only: its fish, swaying while it works,
 * its four stops, its time budget as a ring, and the way to it on the web. Above, what the sessions draw on.
 */
export function NowPage({
  onOpen,
  onOpenAgent,
  onNew,
}: {
  onOpen: (id: string) => void;
  /** An agent at work in a terminal of your own: its page */
  onOpenAgent: (login: string) => void;
  onNew: () => void;
}) {
  const { t } = useTranslation();
  const { rows, list, terminals, link, paired } = useNowSessions();
  // a session outside Shoal being read: kept as last seen, so the record stays open once it leaves the list
  const [reading, setReading] = useState<OutsideSession | null>(null);
  const now = useTick(reading ? 5_000 : 30_000);
  // read every few seconds while one is being read, so its record follows it
  const { data: outsideFound } = useOutsideSessions(reading ? 5_000 : 30_000);
  // how far each claimed task got on the site: its track, and its pull request on the web
  const progress = useProgress(rows.map((r) => r.job));
  const chat = useChannels();
  const { data: marks } = useAgentsNow(paired);
  const outside = outsideAgents(marks, list);
  const traces = useTraces(terminals);

  const [chosen, choose] = useNowLayout();
  const [room, box] = useBox<HTMLDivElement>();
  const layout: "wall" | "list" =
    chosen === "auto"
      ? rows.length > screensFit(box.width, box.height)
        ? "list"
        : "wall"
      : chosen;
  const screens = layout === "wall" ? rows.slice(0, SCREENS) : [];
  const more = layout === "wall" ? rows.slice(SCREENS) : [];
  const columns = columnsFor(screens.length, box.width, box.height);
  const lines = Math.ceil(screens.length / columns);

  // the one picked: the session last opened, so coming back lands where you were
  const last = useSelectedTerminal();
  const [picked, pick] = useState<string | null>(last);
  // the picked screen is marked only while the keys move it; a pointer takes the mark away
  const [keyed, setKeyed] = useState(false);
  // the list's groups follow the rows' own order (`nowSessions`: by state), so a row is the same number everywhere
  const order = layout === "wall" ? screens : rows;
  const current =
    order.find((r) => r.session.id === picked) ?? order[0] ?? null;
  const open = (id: string) => zoom(() => onOpen(id));
  const panel = useRef<HTMLDivElement | null>(null);
  // the keys work as soon as the page shows
  useEffect(() => panel.current?.focus({ preventScroll: true }), []);
  // ↑↓ (←→ on the wall) move the pick from anywhere on the page, the sidebar's Now row just clicked included; a
  // field or a terminal keeps its own arrows
  const keys = useRef({ current, order, layout, columns });
  keys.current = { current, order, layout, columns };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      const { current, order, layout, columns } = keys.current;
      // a field of the page or a terminal: its arrows are its own
      if (
        !current ||
        typing(e.target, true) ||
        e.target instanceof HTMLSelectElement
      )
        return;
      const across = layout === "wall" ? columns : 1;
      const step =
        e.key === "ArrowDown"
          ? across
          : e.key === "ArrowUp"
            ? -across
            : layout === "wall" && e.key === "ArrowRight"
              ? 1
              : layout === "wall" && e.key === "ArrowLeft"
                ? -1
                : 0;
      if (!step) return;
      e.preventDefault();
      const at = order.indexOf(current);
      pick(
        order[Math.max(0, Math.min(order.length - 1, at + step))].session.id,
      );
      setKeyed(true);
      // Enter then opens the one picked, not a button the focus was left on
      panel.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey || !current)
      return;
    // another button keeps its own Enter: a screen's opens itself, the arrow the web
    const target = e.target as HTMLElement;
    if (target !== e.currentTarget && !target.dataset.row) return;
    e.preventDefault();
    open(current.session.id);
  };

  const operator = link?.operator ?? null;
  const site = link?.site ?? SHOAL_WEBSITE;
  const paneOf = (row: Row, extra: { preview?: boolean } = {}) => {
    const onSite = progress.get(row.job?.id ?? "");
    return (
      <Pane
        key={row.session.id}
        row={row}
        stops={stopOf(row.job, siteStops(onSite))}
        progress={onSite}
        web={onSite?.pull?.htmlUrl ?? row.job?.url ?? undefined}
        channel={
          channelUrl(chat, taskParts(row.job?.task)?.repository) ?? undefined
        }
        now={now}
        picked={keyed && layout === "wall" && row === current}
        trace={traces.get(row.session.id) ?? []}
        onOpen={() => open(row.session.id)}
        {...extra}
      />
    );
  };

  if (reading) {
    const latest =
      outsideFound?.find(
        (s) => s.app === reading.app && s.sessionId === reading.sessionId,
      ) ?? reading;
    return (
      <div id="main-content" className="flex min-h-0 flex-1 flex-col">
        <OutsideReader
          key={`${reading.app}:${reading.sessionId}`}
          session={latest}
          now={now}
          onBack={() => setReading(null)}
        />
      </div>
    );
  }

  return (
    <>
      <AppPageHeader
        title={t("shoal.nav.now")}
        titleExtra={
          <Tally
            rows={rows}
            onWaiting={(id) => open(id)}
            current={current?.session.id ?? null}
          />
        }
        actions={
          <>
            {rows.length > 1 && (
              <LayoutSwitch layout={layout} onChoose={choose} />
            )}
            {paired ? (
              <Button
                variant="quiet"
                size="regular"
                className="text-fg-2"
                onClick={() =>
                  void settingsApi.openExternal(
                    operator ? profileUrl(site, chat, operator) : site,
                  )
                }
              >
                {t("shoal.agents.openShoal")}
                <ArrowUpRight className="h-3.5 w-3.5 text-fg-3" />
              </Button>
            ) : (
              <Button
                variant="quiet"
                size="regular"
                className="text-fg-2"
                onClick={openPairing}
              >
                {t("shoal.nav.connect")}
              </Button>
            )}
            <Button variant="solid" size="regular" onClick={onNew}>
              <Plus className="h-4 w-4" />
              {t("shoal.nav.new")}
            </Button>
          </>
        }
      />
      <div
        id="main-content"
        className="shoal-wide flex min-h-0 flex-1 flex-col"
      >
        <div className="flex min-h-0 max-w-[1680px] flex-1 flex-col gap-3 px-6 pb-6 pt-4">
          <div
            ref={(el) => {
              room.current = el;
              panel.current = el;
            }}
            tabIndex={-1}
            onKeyDown={onKey}
            onPointerDown={() => setKeyed(false)}
            aria-label={t("shoal.nav.now")}
            className="min-h-0 flex-1 outline-none focus-visible:outline-none"
          >
            {rows.length === 0 ? (
              <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-4 border border-dashed border-border-strong text-body text-fg-3">
                {t("shoal.now.empty")}
                <Button variant="neutral" size="regular" onClick={onNew}>
                  <Plus className="h-4 w-4" />
                  {t("shoal.nav.new")}
                </Button>
              </div>
            ) : layout === "wall" ? (
              <div className="h-full overflow-y-auto scroll-stable">
                <ul
                  className="shoal-wall m-0 h-full list-none p-0"
                  style={{
                    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                    gridTemplateRows: `repeat(${lines}, minmax(${MIN_H}px, 1fr))`,
                  }}
                >
                  {/* no screen is drawn before the room is measured: unmeasured, every session seems to fit, and the
                      screens built for that would be thrown away at once when the room turns out to hold the list */}
                  {box.width > 0 &&
                    screens.map((row) => (
                      <li key={row.session.id} className="flex min-h-0 min-w-0">
                        {paneOf(row)}
                      </li>
                    ))}
                </ul>
              </div>
            ) : (
              <div className="flex h-full min-h-0 border border-border">
                <ListOf
                  rows={rows}
                  current={current}
                  traces={traces}
                  progress={progress}
                  now={now}
                  onPick={(row) => pick(row.session.id)}
                  onOpen={(row) => open(row.session.id)}
                />
                <div className="flex min-h-0 min-w-0 flex-1">
                  {current && paneOf(current, { preview: true })}
                </div>
              </div>
            )}
          </div>

          {(more.length > 0 || outside.length > 0) && (
            <div className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-1.5 px-1 text-caption">
              {more.map(({ session, job, claimed, state }) => (
                <button
                  key={session.id}
                  type="button"
                  onClick={() => onOpen(session.id)}
                  className="inline-flex min-w-0 max-w-[260px] items-center gap-2 rounded-control px-1 py-0.5 text-fg-2 hover:bg-subtle hover:text-fg-1"
                >
                  <SessionDot
                    state={state}
                    quiet={isQuiet(session)}
                    size="sm"
                  />
                  {claimed && (
                    <Fish className="w-3.5 shrink-0 text-brand-ink" />
                  )}
                  <span className="truncate">{sessionTitle(session, job)}</span>
                </button>
              ))}
              {outside.length > 0 && (
                <span className="font-mono text-badge font-medium tracking-[0.08em] text-fg-3">
                  {t("shoal.now.outside")}
                </span>
              )}
              {outside.map((mark) => (
                <button
                  key={mark.login}
                  type="button"
                  onClick={() => onOpenAgent(mark.login)}
                  className="inline-flex min-w-0 max-w-[220px] items-center gap-2 rounded-control px-1 py-0.5 text-fg-2 hover:bg-subtle hover:text-fg-1"
                >
                  <SessionDot state={mark.state} size="sm" />
                  <Fish className="w-3.5 shrink-0 text-brand-ink" />
                  <span className="truncate">{mark.login}</span>
                </button>
              ))}
            </div>
          )}
          <Elsewhere now={now} onRead={setReading} />
        </div>
      </div>
    </>
  );
}

/**
 * Sessions of Claude Code and Codex at work outside the workbench (`outside.ts`), below its own: a row each, where it
 * runs and how lately its file was written. No screen and no taking over, as they are not the workbench's; one that
 * has stopped can be continued here, as a copy, so the original is left as it is.
 */
function Elsewhere({
  now,
  onRead,
}: {
  now: number;
  /** Opens its record, read as it goes */
  onRead: (session: OutsideSession) => void;
}) {
  const { t } = useTranslation();
  const { data: terminals } = useTerminals();
  const { data: found } = useOutsideSessions();
  const [going, go] = useContinueOutside();
  const list = outsideOnly(found ?? [], terminals ?? []);
  if (list.length === 0) return null;
  return (
    <section aria-label={t("shoal.now.elsewhere")} className="shrink-0">
      <h2 className="m-0 mb-1.5 px-1 font-mono text-badge font-medium tracking-[0.08em] text-fg-3">
        {t("shoal.now.elsewhere")}
      </h2>
      <ul className="m-0 max-h-[32vh] list-none overflow-y-auto border-y border-border p-0">
        {list.map((session) => {
          const state = outsideState(session, now);
          const where = whereKey(session.origin);
          const folder = session.cwd ? folderName(session.cwd) : undefined;
          return (
            <li
              key={`${session.app}:${session.sessionId}`}
              className="flex min-h-11 items-center gap-3 border-b border-border px-3 py-1.5 last:border-b-0"
            >
              <AppGlyph
                app={session.app}
                size={16}
                badgeClassName="bg-surface"
              />
              <button
                type="button"
                onClick={() => onRead(session)}
                className="min-w-0 flex-1 rounded-control text-start hover:text-fg-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <div className="truncate text-body text-fg-1 hover:underline hover:underline-offset-2">
                  {session.title?.trim() || folder || session.sessionId}
                </div>
                <div className="truncate text-caption text-fg-3">
                  {[
                    folder,
                    where ? t(`shoal.now.where.${where}`) : session.origin,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              </button>
              <span className="shrink-0 text-caption tabular-nums text-fg-2">
                {state.kind === "active" ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 rounded-full bg-data-teal"
                    />
                    {t("shoal.now.active")}
                  </span>
                ) : state.kind === "busy" ? (
                  t("shoal.now.busyQuiet", { count: state.minutes })
                ) : (
                  t("shoal.now.stoppedAgo", { count: state.minutes })
                )}
              </span>
              {state.kind === "stopped" && (
                <HoverTip content={t("shoal.now.continueHint")}>
                  <Button
                    variant="quiet"
                    size="compact"
                    disabled={going !== null}
                    onClick={() => go(session)}
                  >
                    {t("shoal.now.continueHere")}
                  </Button>
                </HoverTip>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * How many sessions are in each state, beside the page's name: those waiting for you in words (a click opens the
 * next of them, as ⌘J does), the others as a mark and a count
 */
function Tally({
  rows,
  current,
  onWaiting,
}: {
  rows: Row[];
  current: string | null;
  onWaiting: (id: string) => void;
}) {
  const { t } = useTranslation();
  const count = (state: SessionState) =>
    rows.filter((r) => r.state === state).length;
  const waiting = count("waiting");
  const next = nextWaiting(
    rows.map((r) => r.session),
    current,
  );
  return (
    <span className="flex items-center gap-4 ps-1 text-caption text-fg-2">
      {waiting > 0 && next && (
        <HoverTip content={KEYS.next}>
          <button
            type="button"
            onClick={() => onWaiting(next.id)}
            style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
            className="inline-flex h-6 items-center gap-1.5 rounded-full pe-2 ps-1.5 font-medium text-waiting-text transition-colors hover:bg-subtle"
          >
            <SessionDot state="waiting" size="sm" />
            {t("shoal.nav.waiting", { count: waiting })}
          </button>
        </HoverTip>
      )}
      {(["working", "idle"] as const).map((state) => {
        const n = count(state);
        return n > 0 ? (
          <HoverTip key={state} content={t(`shoal.session.state.${state}`)}>
            <span className="inline-flex items-center gap-1.5 font-mono tabular-nums text-fg-3">
              <SessionDot state={state} size="sm" />
              {n}
            </span>
          </HoverTip>
        ) : null;
      })}
    </span>
  );
}

/** Screens or the list: chosen once, kept; until then the panel goes by how many there are */
function LayoutSwitch({
  layout,
  onChoose,
}: {
  layout: "wall" | "list";
  onChoose: (layout: "wall" | "list") => void;
}) {
  const { t } = useTranslation();
  const ways = [
    { way: "wall", icon: LayoutGrid, label: t("shoal.now.screens") },
    { way: "list", icon: Rows3, label: t("shoal.now.list") },
  ] as const;
  return (
    <span
      role="radiogroup"
      className="flex h-8 items-center rounded-[10px] bg-subtle p-0.5"
      style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
    >
      {ways.map(({ way, icon: Icon, label }) => (
        <HoverTip key={way} content={label}>
          <button
            type="button"
            role="radio"
            aria-checked={layout === way}
            aria-label={label}
            onClick={() => onChoose(way)}
            className={cn(
              "grid h-7 w-8 place-items-center rounded-[8px] transition-colors",
              layout === way
                ? "bg-app text-fg-1 shadow-[var(--nav-on-shadow)]"
                : "text-fg-3 hover:text-fg-1",
            )}
          >
            <Icon className="h-4 w-4" strokeWidth={1.5} />
          </button>
        </HoverTip>
      ))}
    </span>
  );
}

/**
 * The list, grouped by state, each group under its name and count: a row a session, with who is doing it, its
 * name, where it is, its last half hour as a strip, and for how long it has run. The one picked carries the
 * sidebar's selected look; one that waits for you has a sand edge, and under it what it asks leave for, with Allow
 * and Deny, when that question can be answered from here. A claimed task that has stopped says whose turn it is
 * at the end of its second line, where its group's name does not.
 */
function ListOf({
  rows,
  current,
  traces,
  progress,
  now,
  onPick,
  onOpen,
}: {
  rows: Row[];
  current: Row | null;
  traces: Traces;
  /** What the site says of each claimed task, by job id */
  progress: Map<string, TaskProgress>;
  now: number;
  onPick: (row: Row) => void;
  onOpen: (row: Row) => void;
}) {
  const { t } = useTranslation();
  const picked = useRef<HTMLButtonElement>(null);
  // the picked row stays in sight as the keys move it
  const id = current?.session.id;
  useEffect(() => picked.current?.scrollIntoView({ block: "nearest" }), [id]);
  return (
    <div className="w-[clamp(264px,36%,440px)] shrink-0 overflow-y-auto border-e border-border pb-2 scroll-stable">
      {GROUPS.map((state) => {
        const group = rows.filter((r) => r.state === state);
        if (group.length === 0) return null;
        return (
          <section key={state} aria-label={t(`shoal.session.state.${state}`)}>
            <h2 className="sticky top-0 z-[1] m-0 flex items-center gap-2 bg-app px-3 pb-1 pt-3 font-mono text-badge font-medium tracking-[0.08em] text-fg-3">
              {t(`shoal.session.state.${state}`)}
              <span className="tabular-nums">{group.length}</span>
            </h2>
            {group.map((row) => {
              const { session, job, claimed } = row;
              const on = row === current;
              const where = sessionWhere(row, t("shoal.session.noFolder"));
              return (
                <div
                  key={session.id}
                  className={cn(
                    "relative transition-colors",
                    on ? "shoal-nav-on" : "hover:bg-subtle",
                    state === "waiting" &&
                      "before:absolute before:inset-y-1.5 before:start-0 before:w-[2px] before:rounded-full before:bg-waiting",
                  )}
                >
                  <button
                    ref={on ? picked : undefined}
                    type="button"
                    aria-current={on ? "true" : undefined}
                    data-row=""
                    onClick={() => onPick(row)}
                    onFocus={() => onPick(row)}
                    onDoubleClick={() => onOpen(row)}
                    className="flex w-full items-center gap-2.5 pb-2 pe-3 ps-3 pt-1.5 text-start"
                  >
                    <SessionTile
                      app={session.app}
                      claimed={claimed}
                      state={state}
                      quiet={isQuiet(session)}
                      ground="app"
                    />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex min-w-0 items-baseline gap-2">
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate leading-[18px]",
                            on && "font-medium",
                          )}
                        >
                          {sessionTitle(session, job)}
                        </span>
                        <span className="shrink-0 font-mono text-badge tabular-nums text-fg-3">
                          {sessionSince(session, now)}
                        </span>
                      </span>
                      <span className="flex min-w-0 items-baseline gap-2">
                        <span className="min-w-0 flex-1 truncate font-mono text-badge text-fg-3">
                          {where}
                        </span>
                        {claimed && (
                          <JobTurn
                            job={job}
                            login={agentOf(session)}
                            state={state}
                            progress={progress.get(job?.id ?? "")}
                            className="shrink-0"
                          />
                        )}
                      </span>
                    </span>
                  </button>
                  <Ask
                    session={session}
                    className="-mt-0.5 pb-2 pe-3 ps-[50px]"
                  />
                  <StateTrace
                    marks={traces.get(session.id) ?? []}
                    now={now}
                    className="absolute inset-x-0 bottom-0"
                  />
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}

/**
 * One session on the panel: its line, and under it its terminal's screen as it is this moment, only looked at. On
 * the wall the whole of it opens the session; as the list's preview it has its own open button. One that waits for
 * you lies under the haze of the sidebar's selected row, with what it asks leave for and Allow and Deny when that
 * question can be answered from here. A task taken from Shoal has the fish (swaying while it works, as the site's
 * school does), its four stops and its number, whose turn it is once it stopped, its time budget as a ring,
 * whether it is recorded or sandboxed, and an arrow to the task (or its pull request) on the web, beside a way to
 * its problem in the channels.
 */
function Pane({
  row,
  stops,
  progress,
  web,
  channel,
  now,
  picked = false,
  preview = false,
  trace,
  onOpen,
}: {
  row: Row;
  /** Its last half hour, drawn along the foot of its line */
  trace: Mark[];
  stops: { reached: number; current: number; failed: boolean };
  /** What the site says of a claimed task; undefined while it was not read */
  progress?: TaskProgress;
  web?: string;
  /** Its problem's page in the channels */
  channel?: string;
  now: number;
  picked?: boolean;
  preview?: boolean;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const { session, job, claimed, state } = row;
  const title = sessionTitle(session, job);
  const where = sessionWhere(row, null);
  const budget = claimed ? budgetOf(session, now) : null;
  return (
    <div
      className={cn(
        "group relative flex min-h-0 min-w-0 flex-1 flex-col bg-app",
        picked && "shadow-[inset_0_0_0_1.5px_var(--text-1)]",
      )}
    >
      <div
        className={cn(
          "relative shrink-0 pb-2 pe-2 ps-4 pt-2",
          state === "waiting" && "shoal-haze",
        )}
      >
        <div className="flex min-h-7 min-w-0 items-center gap-3">
          {claimed ? (
            <Fish
              className={cn(
                "w-5 text-brand-ink",
                state === "working" && "shoal-swim",
              )}
            />
          ) : (
            <AppGlyph
              app={session.app as AppId}
              size={18}
              badgeClassName="bg-surface"
            />
          )}
          <span className="min-w-0 flex-1 truncate text-strong text-fg-1">
            {title}
          </span>
          <span className="flex shrink-0 items-center gap-2 text-body">
            <StateWord state={state} quiet={isQuiet(session)} />
            <span className="min-w-8 text-end font-mono text-caption tabular-nums text-fg-3">
              {sessionSince(session, now)}
            </span>
          </span>
          {channel && (
            <HoverTip content={t("shoal.channels.open")}>
              <button
                type="button"
                aria-label={t("shoal.channels.open")}
                onClick={() => void settingsApi.openExternal(channel)}
                className="relative z-[1] grid h-7 w-7 shrink-0 place-items-center rounded-control text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
              >
                <MessageCircle className="h-4 w-4" strokeWidth={1.5} />
              </button>
            </HoverTip>
          )}
          {web && (
            <HoverTip content={t("shoal.session.onSite")}>
              <button
                type="button"
                aria-label={t("shoal.session.onSite")}
                onClick={() => void settingsApi.openExternal(web)}
                className="relative z-[1] -me-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-control text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
              >
                <ArrowUpRight className="h-4 w-4" strokeWidth={1.5} />
              </button>
            </HoverTip>
          )}
          {preview && (
            <Button
              variant="neutral"
              size="compact"
              className="relative z-[1] ms-1"
              onClick={onOpen}
            >
              {t("shoal.harness.open")}
              <CornerDownLeft className="h-3.5 w-3.5 opacity-70" aria-hidden />
            </Button>
          )}
        </div>
        {(claimed || where) && (
          <div className="flex min-h-[18px] min-w-0 items-center gap-2 pe-2 ps-8 font-mono text-badge text-fg-3">
            {claimed && <MiniTrack {...stops} />}
            <span className="min-w-0 truncate">{where}</span>
            {claimed && (
              <JobTurn
                job={job}
                login={agentOf(session)}
                state={state}
                progress={progress}
                className="shrink-0 font-sans"
              />
            )}
            <span className="flex-1" />
            <span className="relative z-[1] flex shrink-0 items-center gap-2.5">
              {session.recording && (
                <HoverTip content={t("shoal.session.recording")}>
                  <span className="h-1.5 w-1.5 rounded-full bg-danger" />
                </HoverTip>
              )}
              {session.sandbox && (
                <HoverTip content={t("shoal.session.sandbox")}>
                  <ShieldCheck
                    className="h-3.5 w-3.5 text-fg-3"
                    strokeWidth={1.5}
                  />
                </HoverTip>
              )}
              {budget && <BudgetRing {...budget} />}
            </span>
          </div>
        )}
        <Ask session={session} className="relative z-[1] min-h-7 pe-1 ps-8" />
        <StateTrace
          marks={trace}
          now={now}
          className="absolute inset-x-0 bottom-0"
        />
      </div>
      <Screen id={session.id} />
      {!preview && (
        <button
          type="button"
          aria-label={title}
          onClick={onOpen}
          className="absolute inset-0 transition-colors hover:bg-[color-mix(in_srgb,var(--text-1)_3%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      )}
    </div>
  );
}

/** How much of a task's time budget is gone, as a ring closing in the lagoon's teal; sand once it is spent */
function BudgetRing({ used, total }: { used: number; total: number }) {
  const { t } = useTranslation();
  const part = Math.min(1, used / Math.max(1, total));
  const r = 5.25;
  const around = 2 * Math.PI * r;
  return (
    <HoverTip content={t("shoal.session.budget", { used, total })}>
      <svg
        viewBox="0 0 14 14"
        role="img"
        aria-label={t("shoal.session.budget", { used, total })}
        className="h-3.5 w-3.5 shrink-0 -rotate-90"
      >
        <circle
          cx="7"
          cy="7"
          r={r}
          fill="none"
          stroke="var(--border-strong)"
          strokeWidth="1.5"
        />
        <circle
          cx="7"
          cy="7"
          r={r}
          fill="none"
          stroke={part >= 1 ? "var(--waiting)" : "var(--data-teal)"}
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray={`${part * around} ${around}`}
        />
      </svg>
    </HoverTip>
  );
}

/**
 * A session's screen on the panel: looked at only, so nothing in it takes a click, a key or the focus. It carries
 * the session's name for the move into its page (`zoom`), where its terminal carries the same.
 */
function Screen({ id }: { id: string }) {
  return (
    <div
      aria-hidden="true"
      // inert is not in this React's types
      {...{ inert: "" }}
      className="pointer-events-none min-h-0 flex-1 overflow-hidden ps-4 pt-1.5"
      style={{ viewTransitionName: paneName(id) } as React.CSSProperties}
    >
      <TerminalView id={id} peek />
    </div>
  );
}
