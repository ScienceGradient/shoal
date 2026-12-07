import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowUpRight,
  ChevronRight,
  CircleCheck,
  Flag,
  Folder,
  GitBranch,
  Pause,
  Play,
  Plus,
  Square,
} from "lucide-react";
import type { AppId } from "@/lib/api";
import { settingsApi } from "@/lib/api";
import { APP_DISPLAY_NAME, AppGlyph } from "@/components/shell/AppGlyph";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { countdown, shortPath, useTick } from "./agents";
import { linkedAgents, siteHost, useShoalLink } from "./link";
import { localMasApi } from "./LocalMasPage";
import { enter } from "./motion";
import { Fish } from "./SessionTile";
import {
  countStates,
  ownWords,
  ranLastNight,
  shareOf,
  shareText,
  shiftApi,
  shiftErrorText,
  shiftPastKey,
  stopsAt,
  tightest,
  useShift,
  useShiftAct,
  whyText,
  type Shift,
} from "./shift";
import { ShiftBoard, ShiftRules, usualReview } from "./ShiftBoard";
import { ShiftBudget, clockText, quotaName, whenWords } from "./ShiftBudget";
import { ShiftKeeper, focusLead } from "./ShiftKeeper";
import { ShiftOrder, type OrderStart } from "./ShiftOrder";
import {
  AskedWords,
  ShiftCrumb,
  ShiftIcon,
  ShiftLine,
  scopeWords,
} from "./ShiftParts";
import { ShiftSummary } from "./ShiftSummary";
import { StateDot, type AgentState } from "./StateDot";
import { saidWhen } from "./TaskStory";
import { useTerminals } from "./terminal";

/** The mark a shift's state is said with; the plan waiting for its Start says itself, in sand, over the plan */
const MARK: Partial<Record<Shift["state"], AgentState>> = {
  armed: "idle",
  planning: "working",
  running: "working",
  paused: "idle",
};

const LABEL =
  "m-0 font-mono text-badge font-medium uppercase tracking-[0.08em] text-fg-3";

/** What was asked, in the person's words, and where the work comes from: one line under the header */
function Asked({ shift }: { shift: Shift }) {
  const { t } = useTranslation();
  const { source } = shift;
  return (
    <div className="flex h-10 shrink-0 items-center gap-5 border-b border-border pe-6 ps-7 text-body">
      {source.kind === "shoal" && (
        <Fish className="-me-2.5 w-4 shrink-0 text-brand-ink" />
      )}
      <AskedWords shift={shift} className="min-w-0 flex-1 truncate text-fg-1" />
      {source.kind === "own" ? (
        <span
          title={[source.folder, source.doneWhen, source.check]
            .filter(Boolean)
            .join("\n")}
          className="flex min-w-0 max-w-[54%] shrink-0 items-center gap-1.5 font-mono text-caption text-fg-3"
        >
          <Folder className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
          <span className="shrink-0 text-fg-2">{shortPath(source.folder)}</span>
          {source.doneWhen && (
            <>
              <Flag className="ms-2 h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
              <span className="shrink-0 font-sans">{source.doneWhen}</span>
            </>
          )}
          {source.check && (
            <>
              <CircleCheck
                className="ms-2 h-3.5 w-3.5 shrink-0"
                strokeWidth={1.5}
              />
              <span className="truncate">{source.check}</span>
            </>
          )}
        </span>
      ) : (
        // the person's own sentence stands first: the scope it was said about, after it
        ownWords(shift) != null && (
          <span className="min-w-0 max-w-[46%] shrink-0 truncate text-caption text-fg-3">
            {scopeWords(t, source.scope)}
          </span>
        )
      )}
    </div>
  );
}

const SECTION =
  "m-0 font-mono text-badge font-medium uppercase tracking-[0.08em] text-fg-3";

/**
 * The plan that waits for the person's Start, as what a person asks of a plan, in that order and in plain words:
 * what will be done (the pieces, numbered, each with what it is expected to cost); what the batch will cost, as one
 * sentence against what was given; who does it and how each piece is checked, once; when it stops, a rule a line;
 * and then the two things to do about it: change it (the cursor goes to the lead) or start.
 */
function PlanSheet({
  shift,
  onOpenSession,
}: {
  shift: Shift;
  onOpenSession: (terminal: string) => void;
}) {
  const { t } = useTranslation();
  const { data: link } = useShoalLink();
  const [busy, act] = useShiftAct();
  const window = tightest(shift);
  const { batch, board, budget } = shift;
  const pieces = t("shoal.shift.board.pieces", {
    count: batch?.pieces ?? board.length,
  });
  const given = window ? shareText(shareOf(window).given) : null;
  const quota = window ? quotaName(t, window.window) : "";
  // with no share known yet (a first shift on this computer), the minutes of the work, where every piece has them
  const minutes = board.every((item) => item.estimate?.minutes != null)
    ? board.reduce((sum, item) => sum + item.estimate!.minutes!, 0)
    : 0;
  const cost =
    batch?.share != null && given
      ? t("shoal.shift.plan.costShare", {
          pieces,
          share: shareText(batch.share),
          quota,
          given,
        })
      : minutes && given
        ? t("shoal.shift.plan.costMinutes", {
            pieces,
            count: minutes,
            quota,
            given,
          })
        : t("shoal.shift.plan.costPlain", { pieces });
  // who does the pieces: the helpers the back end names, else the agent of the one client that may work
  const names = [
    ...new Set(board.map((item) => item.by).filter(Boolean) as string[]),
  ];
  const who = names.length
    ? names
    : budget.clients.map(
        (app) =>
          linkedAgents(link).find((agent) => agent.app === app)?.login ??
          APP_DISPLAY_NAME[app as AppId] ??
          app,
      );
  // how each piece is checked, from who verifies most of them and whether the project has a check of its own
  const usual = usualReview(shift);
  const checked =
    shift.source.kind === "own" && shift.source.check && usual !== "check";
  const check =
    usual === "site" || usual === "check"
      ? usual
      : `${usual}${checked ? "Check" : ""}`;
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto scroll-stable">
        <div className={cn(enter(), "space-y-6 px-6 pb-6 pt-5")}>
          <h2 className="m-0 flex items-center gap-2.5 font-display text-[22px] font-normal leading-8 text-fg-1">
            <StateDot state="waiting" />
            {t(
              shift.board.length
                ? "shoal.shift.plan.waits"
                : "shoal.shift.plan.none",
            )}
          </h2>
          {/* a plan with no piece has nothing to start: the lead's own sentence says why */}
          {shift.board.length === 0 && shift.keeper.said && (
            <p className="m-0 text-body text-fg-2">{shift.keeper.said}</p>
          )}
          <section>
            <h3 className={cn(SECTION, "mb-2")}>
              {t("shoal.shift.plan.what")}
            </h3>
            <ShiftBoard
              shift={shift}
              mode="plan"
              onOpenSession={onOpenSession}
            />
          </section>
          <section>
            <h3 className={SECTION}>{t("shoal.shift.plan.cost")}</h3>
            <p className="m-0 mt-1.5 text-body text-fg-1">
              {cost}
              {batch?.more && ` ${t("shoal.shift.plan.moreSentence")}`}
              {budget.when?.now === false &&
                ` ${t("shoal.shift.plan.laterSentence")}`}
            </p>
          </section>
          <section>
            <h3 className={SECTION}>{t("shoal.shift.plan.who")}</h3>
            <p className="m-0 mt-1.5 text-body text-fg-1">
              {t("shoal.shift.plan.sentence", {
                pace: t(
                  budget.parallel > 1
                    ? "shoal.shift.plan.paceMore"
                    : "shoal.shift.plan.paceOne",
                  { who: who.join(", "), count: budget.parallel },
                ),
                check: t(`shoal.shift.plan.check.${check}`),
                interpolation: { escapeValue: false },
              })}
            </p>
          </section>
          <ShiftRules shift={shift} />
        </div>
      </div>
      {/* the two things to do about it, after everything it says and always in sight */}
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-6 py-3">
        <Button variant="neutral" size="regular" onClick={focusLead}>
          {t("shoal.shift.plan.change")}
        </Button>
        <Button
          variant="solid"
          size="regular"
          disabled={busy || board.length === 0}
          onClick={() => void act(() => shiftApi.confirm(shift.id))}
        >
          <Play className="h-3.5 w-3.5" />
          {t("shoal.shift.plan.start")}
        </Button>
      </div>
    </>
  );
}

/** A list of the tab under the order: its name, and what there is to do about the whole of it */
function ListHead({ name, action }: { name: string; action?: ReactNode }) {
  return (
    <div className="flex min-h-7 items-center justify-between gap-3">
      <h2 className="m-0 font-display text-[18px] font-normal text-fg-1">
        {name}
      </h2>
      {action}
    </div>
  );
}

/** An earlier shift on one row: what was asked, when, and what it came to; it opens its summary */
function PastRow({ shift, onOpen }: { shift: Shift; onOpen: () => void }) {
  const { t, i18n } = useTranslation();
  const merged = countStates(shift.board).merged;
  const window = tightest(shift);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="group flex w-full items-center gap-2 py-2.5 text-start transition-colors hover:bg-subtle"
      >
        <span className="min-w-0 flex-1">
          <AskedWords
            shift={shift}
            className="block truncate text-body text-fg-1"
          />
          <span className="mt-0.5 flex flex-wrap gap-x-2 font-mono text-badge font-normal tabular-nums text-fg-3">
            <span>{saidWhen(shift.startedAt, i18n.language)}</span>
            <span className="font-sans text-caption text-fg-2">
              {t("shoal.shift.summary.row", {
                merged,
                count: shift.board.length,
              })}
            </span>
            {window && (
              <span>
                {shareText(shareOf(window).used)}% /{" "}
                {shareText(shareOf(window).given)}%
              </span>
            )}
            {shift.endedAt != null && (
              <span>{countdown(shift.endedAt - shift.startedAt)}</span>
            )}
          </span>
        </span>
        <ChevronRight
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 text-fg-3 transition-transform duration-[var(--shoal-fast)] group-hover:translate-x-0.5 group-hover:text-fg-1"
        />
      </button>
    </li>
  );
}

/**
 * What stands with the order on the tab: the summaries of earlier shifts, then the projects on this computer, each
 * a row that opens its own page. Beside the order in a wide window, under it in a narrow one.
 */
function Lists({
  onOpenPast,
  onOpenProject,
  onNewProject,
}: {
  onOpenPast: (shift: Shift) => void;
  onOpenProject: (id: string) => void;
  onNewProject: () => void;
}) {
  const { t } = useTranslation();
  const { data: past } = useQuery({
    queryKey: shiftPastKey,
    queryFn: shiftApi.past,
  });
  const { data: projects } = useQuery({
    queryKey: ["local-mas", "projects"],
    queryFn: localMasApi.projects,
  });
  const { data: terminals } = useTerminals();
  return (
    <>
      {past && past.length > 0 && (
        <section className="pt-4">
          <ListHead name={t("shoal.shift.summary.list")} />
          <ul className="m-0 mt-1.5 list-none divide-y divide-border border-y border-border p-0">
            {past.map((shift) => (
              <PastRow
                key={shift.id}
                shift={shift}
                onOpen={() => onOpenPast(shift)}
              />
            ))}
          </ul>
        </section>
      )}
      <section className="pb-10 pt-6">
        <ListHead
          name={t("shoal.shift.home.projects")}
          action={
            <Button variant="quiet" size="compact" onClick={onNewProject}>
              <Plus className="h-3.5 w-3.5" />
              {t("shoal.shift.home.newProject")}
            </Button>
          }
        />
        {!projects?.length ? (
          <p className="m-0 mt-1.5 border-t border-border py-2.5 text-caption text-fg-3">
            {t("shoal.shift.home.noProjects")}
          </p>
        ) : (
          <ul className="m-0 mt-1.5 list-none divide-y divide-border border-y border-border p-0">
            {projects.map((project) => {
              const passed = project.routes.filter((r) => r.verdict?.ok).length;
              const live = project.routes.filter((r) =>
                terminals?.some((x) => x.cwd === r.dir && x.endedAt == null),
              ).length;
              return (
                <li key={project.id}>
                  <button
                    type="button"
                    onClick={() => onOpenProject(project.id)}
                    className="group flex w-full items-center gap-3 py-2.5 text-start transition-colors hover:bg-subtle"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-body text-fg-1">
                        {project.title}
                      </span>
                      <span className="mt-0.5 block truncate font-mono text-badge font-normal text-fg-3">
                        {shortPath(project.dir)}
                      </span>
                    </span>
                    {live > 0 && (
                      <span className="flex shrink-0 items-center gap-1.5 text-caption text-fg-2">
                        <StateDot state="working" />
                        {t("shoal.local.runningCount", { count: live })}
                      </span>
                    )}
                    {project.routes.length > 0 && (
                      <span className="shrink-0 font-mono text-badge font-normal tabular-nums text-fg-3">
                        {t("shoal.shift.home.routes", {
                          passed,
                          count: project.routes.length,
                        })}
                      </span>
                    )}
                    <ChevronRight
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-fg-3 transition-transform duration-[var(--shoal-fast)] group-hover:translate-x-0.5 group-hover:text-fg-1"
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}

/**
 * The order is in and nothing has started: what it waits for, said once, with what was ordered under it (the share
 * given, on its window; the times it may start at). Nothing here waits for the person, so nothing is in sand.
 */
function Armed({ shift }: { shift: Shift }) {
  const { t } = useTranslation();
  const window = tightest(shift);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto scroll-stable">
      <div className={cn(enter(), "max-w-[760px] px-7 pb-10 pt-6")}>
        <h2 className="m-0 font-display text-[22px] font-normal leading-8 text-fg-1">
          {t("shoal.shift.armed.head")}
        </h2>
        {whyText(t, shift) && (
          <p className="m-0 mt-1 text-body text-fg-2">{whyText(t, shift)}</p>
        )}
        <dl className="m-0 mt-5 divide-y divide-border border-y border-border">
          <div className="grid grid-cols-[76px_minmax(0,1fr)] gap-x-4 py-3">
            <dt className={cn(LABEL, "pt-[3px]")}>
              {t("shoal.shift.order.when")}
            </dt>
            <dd className="m-0 flex flex-wrap gap-1.5">
              {whenWords(t, shift.budget.when).map((said) => (
                <span
                  key={said}
                  className="inline-flex min-h-6 items-center rounded-full border border-border-strong px-2.5 text-caption text-fg-1"
                >
                  {said}
                </span>
              ))}
            </dd>
          </div>
          {window && (
            <div className="grid grid-cols-[76px_minmax(0,1fr)] gap-x-4 py-3">
              <dt className={cn(LABEL, "pt-[3px]")}>
                {t("shoal.shift.order.howMuch")}
              </dt>
              <dd className="m-0">
                <ShiftBudget shift={shift} only="quota" />
              </dd>
            </div>
          )}
          <div className="grid grid-cols-[76px_minmax(0,1fr)] gap-x-4 py-3">
            <dt className={cn(LABEL, "pt-[3px]")}>
              {t("shoal.shift.order.who")}
            </dt>
            <dd className="m-0 flex flex-wrap items-center gap-x-3 text-caption text-fg-2">
              {shift.budget.clients.map((app) => (
                <span key={app} className="inline-flex items-center gap-1.5">
                  <AppGlyph app={app as AppId} size={13} />
                  {APP_DISPLAY_NAME[app as AppId] ?? app}
                </span>
              ))}
              <span className="text-fg-3">
                {t("shoal.shift.board.atOnce", {
                  count: shift.budget.parallel,
                })}
                {" · "}
                {t(`shoal.shift.review.by.${shift.budget.review}`)}
              </span>
            </dd>
          </div>
        </dl>
      </div>
    </div>
  );
}

/**
 * The Shifts tab. With no shift, the order, with the summaries of earlier shifts and the projects on this computer
 * beside it. With one, the shift itself: who leads it (the lead, live in its terminal) on the left; on the right
 * its plan waiting for a Start, or what it was given and has used over its board of pieces; once it ended, its
 * summary. A way back leads to the tab's list, where a shift under way is one line.
 */
export function ShiftPage({
  apps,
  initial,
  aside,
  onOpenSession,
  onOpenProject,
  onNewProject,
}: {
  /** The clients listed, in the sidebar's order */
  apps: AppId[];
  /** What the order opens with: a project handed over from its page */
  initial?: OrderStart | null;
  /** What there is to keep of an ended shift, beside its summary */
  aside?: (shift: Shift) => ReactNode;
  onOpenSession: (terminal: string) => void;
  /** A project on this computer, by its id */
  onOpenProject: (id: string) => void;
  onNewProject: () => void;
}) {
  const { t, i18n } = useTranslation();
  const now = useTick(60_000);
  const { data: current, isPending } = useShift();
  // an earlier shift being read; the tab's list, shown over the shift there is; what the next order opens with
  const [past, setPast] = useState<Shift | null>(null);
  const [listing, setListing] = useState(() => Boolean(initial));
  const [prefill, setPrefill] = useState<OrderStart | null>(initial ?? null);
  const [busy, act] = useShiftAct();
  const [ending, setEnding] = useState(false);
  // where the work of the shift shown was fetched into
  const [taken, setTaken] = useState<{ id: string; branch: string } | null>(
    null,
  );
  const [taking, setTaking] = useState(false);
  // a shift that started is the one to look at
  const live = current && current.state !== "ended" ? current.id : null;
  useEffect(() => {
    if (!live) return;
    setPast(null);
    setListing(false);
  }, [live]);

  const shift = past ?? current ?? null;
  const home = () => {
    setPast(null);
    setListing(true);
  };
  const lists = (
    <Lists
      onOpenPast={(earlier) => {
        setPast(earlier);
        setListing(false);
      }}
      onOpenProject={onOpenProject}
      onNewProject={onNewProject}
    />
  );
  const cliOrders = useQuery({
    queryKey: ["shift-cli-orders"],
    queryFn: () =>
      invoke<
        {
          receiver: string;
          id: string;
          name: string;
          state: string;
          task: string;
          used: number;
          cap: number;
          budgetUnit?: string;
          percent?: number;
          limit?: number;
          lastContact?: number;
        }[]
      >("shift_cli_orders"),
    refetchInterval: 3000,
  });
  const receiver = useQuery({
    queryKey: ["shift-receiver"],
    queryFn: () => invoke<boolean>("shift_receiver"),
  });
  const reported = useQuery({
    queryKey: ["shift-report-time", shift?.id],
    queryFn: () =>
      invoke<number | null>("shift_report_time", { id: shift?.id }),
    enabled:
      !!shift &&
      shift.state !== "ended" &&
      shift.source.kind === "shoal" &&
      !!shift.source.reportAs,
    refetchInterval: 5000,
  });
  const connection = (at: number | null | undefined) =>
    t(
      at && Date.now() - at < 45000
        ? "shoal.shift.order.connected"
        : "shoal.shift.order.unconfirmed",
    );
  const tab = (
    <>
      <AppPageHeader
        icon={<ShiftIcon className="h-4 w-4" strokeWidth={1.5} />}
        title={t("shoal.shift.title")}
        subtitle={t("shoal.shift.subtitle")}
      />
      <details className="px-7 py-1 text-caption">
        <summary>
          {t(
            receiver.data
              ? "shoal.shift.order.webOn"
              : "shoal.shift.order.webOff",
          )}
        </summary>
        <label className="flex items-center gap-2 py-1">
          <input
            type="checkbox"
            checked={receiver.data === true}
            onChange={async (e) => {
              try {
                await invoke("shift_receiver", { enable: e.target.checked });
                await receiver.refetch();
              } catch (error) {
                toast.error(String(error));
              }
            }}
          />
          {t("shoal.shift.order.receiveWeb")} · Claude Code
        </label>
      </details>
      {cliOrders.data?.map((order) => (
        <div
          key={order.id}
          className="flex items-center gap-3 px-7 py-1 text-caption"
        >
          <b>{order.name}</b> {order.task} ·{" "}
          {t(`shoal.shift.is.${order.state}`, { defaultValue: order.state })} ·{" "}
          {connection(order.lastContact)} ·{" "}
          {order.budgetUnit === "plan"
            ? `${order.percent?.toLocaleString() ?? "–"}% / ${order.limit?.toLocaleString() ?? "–"}%`
            : `${order.used.toLocaleString()}${order.cap ? " / " + order.cap.toLocaleString() : ""} ${order.budgetUnit === "calls" ? t("shoal.shift.order.calls") : "tokens"}`}
          {["running", "paused"].includes(order.state) && (
            <Button
              size="sm"
              onClick={() =>
                invoke("shift_cli_control", {
                  receiver: order.receiver,
                  id: order.id,
                  command: order.state === "paused" ? "resume" : "pause",
                }).catch((error) => toast.error(String(error)))
              }
            >
              {t(
                order.state === "paused"
                  ? "shoal.shift.resume"
                  : "shoal.shift.pause",
              )}
            </Button>
          )}
        </div>
      ))}
    </>
  );

  if (isPending) return tab;

  if (!shift || listing) {
    // a shift under way is one line over the lists: another cannot be ordered until it is over
    if (current && live)
      return (
        <>
          {tab}
          <div
            id="main-content"
            className="shoal-wide min-h-0 flex-1 overflow-y-auto scroll-stable"
          >
            <div className={cn(enter(), "max-w-[920px] px-6 pt-1")}>
              <ShiftLine shift={current} onOpen={() => setListing(false)} />
              {lists}
            </div>
          </div>
        </>
      );
    return (
      <>
        {tab}
        <ShiftOrder
          key={prefill ? JSON.stringify(prefill) : "left"}
          apps={apps}
          initial={prefill}
        >
          {lists}
        </ShiftOrder>
      </>
    );
  }

  const { state } = shift;
  const mark = MARK[state];
  const atWork =
    countStates(shift.board).running > 0 || shift.keeper.state === "working";
  const end = () =>
    atWork ? setEnding(true) : void act(() => shiftApi.end(shift.id));
  const site = shift.source.kind === "shoal" ? shift.source.site : null;
  const onSite = site && (
    <Button
      variant="quiet"
      size="regular"
      className="text-fg-2"
      onClick={() => void settingsApi.openExternal(site)}
    >
      {siteHost(site)}
      <ArrowUpRight className="h-3.5 w-3.5 text-fg-3" />
    </Button>
  );
  const night =
    shift.budget.when?.nightly && state === "running" ? stopsAt(shift) : null;
  // an ended shift says its hours; one under way, when it began (how long that is, its clock says)
  const hours = (
    <span className="whitespace-nowrap font-mono text-caption tabular-nums text-fg-3">
      {shift.endedAt != null
        ? `${clockText(shift.startedAt, i18n.language)} – ${clockText(shift.endedAt, i18n.language)}`
        : night != null
          ? // what the night started runs to the night's end: its hours, as a summary will say them
            `${clockText(shift.startedAt, i18n.language)} – ${clockText(night, i18n.language)}`
          : t("shoal.shift.since", {
              time: clockText(shift.startedAt, i18n.language),
            })}
    </span>
  );

  if (state === "ended") {
    const own = shift.source.kind === "own";
    const merged = countStates(shift.board).merged;
    const branch = taken?.id === shift.id ? taken.branch : null;
    const takeBack = () => {
      setTaking(true);
      shiftApi
        .takeBack(shift.id)
        .then(({ branch }) => setTaken({ id: shift.id, branch }))
        .catch((e) => toast.error(shiftErrorText(t, e)))
        .finally(() => setTaking(false));
    };
    const take = own && merged > 0 && !branch;
    return (
      <>
        <AppPageHeader
          leading={<ShiftCrumb onBack={home} />}
          title={t(
            ranLastNight(shift, now)
              ? "shoal.shift.summary.night"
              : "shoal.shift.summary.one",
          )}
          titleExtra={
            <span className="flex min-w-0 items-center gap-2.5 ps-1.5">
              {hours}
              {shift.why && (
                <span className="min-w-0 max-w-[44ch] truncate text-body text-fg-3">
                  {whyText(t, shift)}
                </span>
              )}
            </span>
          }
          actions={
            <>
              {onSite}
              {/* another shift cannot be ordered while one is under way */}
              {!live && (
                <Button
                  variant={take ? "neutral" : "solid"}
                  size="regular"
                  onClick={() => {
                    setPrefill({
                      source: shift.source,
                      asked: shift.asked,
                      when: shift.budget.when,
                      minutes: shift.budget.minutes,
                    });
                    home();
                  }}
                >
                  {t("shoal.shift.summary.again")}
                </Button>
              )}
              {take && (
                <Button
                  variant="solid"
                  size="regular"
                  disabled={taking}
                  onClick={takeBack}
                >
                  <GitBranch className="h-3.5 w-3.5" />
                  {t("shoal.shift.summary.take")}
                </Button>
              )}
            </>
          }
        />
        <Asked shift={shift} />
        {shift.source.kind === "shoal" &&
          shift.source.reportAs &&
          shift.state !== "ended" && (
            <p className="px-7 text-caption text-fg-3">
              {connection(reported.data)} · {shift.source.reportAs}
            </p>
          )}
        <ShiftSummary
          shift={shift}
          branch={branch}
          aside={aside?.(shift)}
          onOpenSession={onOpenSession}
        />
      </>
    );
  }

  return (
    <>
      <AppPageHeader
        leading={<ShiftCrumb onBack={home} />}
        title={t(`shoal.shift.is.${state}`)}
        titleExtra={
          mark && (
            <span className="flex min-w-0 items-center gap-2 ps-1.5 text-body">
              <StateDot state={mark} />
              {state !== "armed" && hours}
              {/* why it paused or stopped starting helpers; what one that gave way waits for (the order's own
                  page says it otherwise) */}
              {shift.why &&
                (state === "paused" ||
                  state === "running" ||
                  (state === "armed" && shift.board.length > 0)) && (
                  <span
                    title={whyText(t, shift) ?? undefined}
                    className="min-w-0 max-w-[44ch] truncate text-fg-3"
                  >
                    {whyText(t, shift)}
                  </span>
                )}
            </span>
          )
        }
        actions={
          <>
            {onSite}
            {["planning", "confirm", "running"].includes(state) && (
              <Button
                variant="neutral"
                size="regular"
                disabled={busy}
                onClick={() => void act(() => shiftApi.pause(shift.id))}
              >
                <Pause className="h-3.5 w-3.5" />
                {t("shoal.shift.pause")}
              </Button>
            )}
            <Button
              variant="quiet"
              size="regular"
              disabled={busy}
              onClick={end}
            >
              <Square className="h-3 w-3 text-fg-3" strokeWidth={2} />
              {/* an order nothing has started on yet is taken back; anything else is stopped */}
              {t(
                state === "armed" && shift.board.length === 0
                  ? "shoal.shift.armed.cancel"
                  : "shoal.shift.stop",
              )}
            </Button>
            {state === "paused" && (
              <Button
                variant="solid"
                size="regular"
                disabled={busy}
                onClick={() => void act(() => shiftApi.resume(shift.id))}
              >
                <Play className="h-3.5 w-3.5" />
                {t("shoal.shift.resume")}
              </Button>
            )}
          </>
        }
      />
      <div id="main-content" className="flex min-h-0 flex-1 flex-col">
        <Asked shift={shift} />
        {shift.source.kind === "shoal" &&
          shift.source.reportAs &&
          shift.state !== "ended" && (
            <p className="px-7 text-caption text-fg-3">
              {connection(reported.data)} · {shift.source.reportAs}
            </p>
          )}
        {state === "armed" && shift.board.length === 0 ? (
          <Armed shift={shift} />
        ) : (
          <div className="flex min-h-0 flex-1">
            <ShiftKeeper
              shift={shift}
              className="w-1/2 min-w-[380px] max-w-[760px] shrink-0 border-e border-border"
            />
            <div className="flex min-w-0 flex-1 flex-col">
              {state === "confirm" ? (
                <PlanSheet shift={shift} onOpenSession={onOpenSession} />
              ) : (
                <div className="min-h-0 flex-1 overflow-y-auto scroll-stable">
                  <ShiftBudget
                    shift={shift}
                    className="border-b border-border px-6 pb-4 pt-4"
                  />
                  {/* the lead's last sentence, as its own words */}
                  {shift.keeper.said && (
                    <p className="m-0 flex min-w-0 items-start gap-2.5 border-b border-border px-6 py-2.5 text-body text-fg-1">
                      <AppGlyph
                        app={shift.budget.keeper as AppId}
                        size={14}
                        className="mt-[3px] shrink-0"
                      />
                      <span className="sr-only">
                        {t("shoal.shift.keeper.said")}
                      </span>
                      <span
                        title={shift.keeper.said}
                        className="story-voice line-clamp-2 min-w-0"
                      >
                        {shift.keeper.said}
                      </span>
                    </p>
                  )}
                  <ShiftBoard
                    shift={shift}
                    onOpenSession={onOpenSession}
                    className="px-6 pt-4"
                  />
                  <ShiftRules shift={shift} className="px-6 pb-8 pt-5" />
                </div>
              )}
            </div>
          </div>
        )}
      </div>
      <ConfirmDialog
        isOpen={ending}
        title={t("shoal.shift.endConfirm.title")}
        message={t("shoal.shift.endConfirm.message")}
        confirmText={t("shoal.shift.stop")}
        variant="destructive"
        onConfirm={() => {
          setEnding(false);
          void act(() => shiftApi.end(shift.id));
        }}
        onCancel={() => setEnding(false)}
      />
    </>
  );
}
