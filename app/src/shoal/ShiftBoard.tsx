import { Fragment, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, CircleDashed, CircleMinus } from "lucide-react";
import type { AppId } from "@/lib/api";
import { settingsApi } from "@/lib/api";
import type { TerminalInfo } from "@/lib/api/shoal";
import { APP_DISPLAY_NAME, AppGlyph } from "@/components/shell/AppGlyph";
import {
  formatTokensCompact,
  getLocaleFromLanguage,
  getResolvedLang,
} from "@/components/usage/format";
import { useMoneyFormat } from "@/hooks/useMoneyFormat";
import { cn } from "@/lib/utils";
import { countdown, useTick, windowLabel } from "./agents";
import { linkedAgents, useShoalLink } from "./link";
import { clockText, quotaName } from "./ShiftBudget";
import { Ask } from "./SessionTile";
import { sessionSince, sessionState } from "./sessions";
import {
  countStates,
  estimateOf,
  shareText,
  tightest,
  verdictParts,
  workersOf,
  type Shift,
  type ShiftItem,
} from "./shift";
import { StateDot } from "./StateDot";
import { StateTrace } from "./StateTrace";
import { VerdictMark } from "./StoryMarks";
import { useTerminals } from "./terminal";
import { useTraces, type Mark } from "./trace";

/**
 * How the pieces are shown: as the plan before anything has happened (what will be done, and what each is expected
 * to cost), as the board of a shift under way, or as the results of one that ended
 */
export type BoardMode = "plan" | "run" | "done";

const HEAD =
  "border-b border-border pb-1.5 text-start align-bottom text-badge font-normal text-fg-3";

/** Who does a piece, as a small name: the client's mark and its agent's name on Shoal, or the client's own */
function Who({ app, name }: { app: string; name: string }) {
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap">
      <AppGlyph app={app as AppId} size={12} className="self-center" />
      {name}
    </span>
  );
}

/**
 * A piece's state as one mark, in the app's own marks: a hollow ring while it is queued (dashed behind another
 * piece), the working dot with a helper on it (sand when that helper waits for the person), a turning dashed ring
 * while it is checked (a red ring when its check failed), a ring turned back when changes were asked, a solid disc
 * with a tick once merged in, a struck ring when it was put down, and a sand ring when it is stuck.
 */
function StateMark({
  item,
  live,
  waiting,
}: {
  item: ShiftItem;
  live: boolean;
  waiting: boolean;
}) {
  const { state } = item;
  const mark =
    waiting || state === "stuck" ? (
      <StateDot state="waiting" />
    ) : live ? (
      <StateDot state="working" />
    ) : state === "merged" ? (
      <VerdictMark seal="checked" size={14} className="text-brand-ink" />
    ) : state === "delivered" ? (
      <VerdictMark
        seal={item.check === "failed" ? "failed" : "running"}
        size={14}
      />
    ) : state === "changes" || state === "running" ? (
      <VerdictMark seal="asked" size={14} />
    ) : state === "dropped" ? (
      <CircleMinus className="h-3.5 w-3.5 text-fg-3" strokeWidth={1.5} />
    ) : state === "blocked" ? (
      <CircleDashed className="h-3.5 w-3.5 text-fg-3" strokeWidth={1.5} />
    ) : (
      <VerdictMark seal="none" size={14} />
    );
  return (
    <span className="flex h-5 w-4 items-center justify-center">{mark}</span>
  );
}

/**
 * One piece, as a row of the table. Its line is what it is, in the words it was given (the plain line first; what
 * the kernel calls it, its number there, small and after). As a plan: its number in the batch, the line, and what
 * it is expected to cost. Under way: its state as a mark and in words, with who is on it, and what it was expected
 * to cost beside what it took. Ended: who did it, what it took, and its result, with the way to it on the site. A
 * piece from Shoal has a second line: whose project it is, and why the lead picked it. A row with a helper at work
 * opens that session, and carries its last half hour and what it asks on a line under it.
 */
function Row({
  item,
  index,
  mode,
  usual,
  who,
  worker,
  workerName,
  trace,
  now,
  shoal,
  onOpen,
}: {
  item: ShiftItem;
  /** Its number in the batch, from one */
  index: number;
  mode: BoardMode;
  /** Who verifies most of the board, said once over it: a row says its own only where it differs */
  usual: ShiftItem["review"];
  /** Who does a piece, where that is known: the helper the back end names, else the one client that may work */
  who: { app: string; name: string } | null;
  worker?: TerminalInfo;
  /** The helper's agent on Shoal, or its client */
  workerName?: string;
  trace: Mark[];
  now: number;
  /** Work from Shoal: every piece is of a project there */
  shoal: boolean;
  onOpen: (terminal: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = getLocaleFromLanguage(getResolvedLang(i18n));
  const { moneyShort } = useMoneyFormat();
  const live = worker && worker.endedAt == null ? worker : undefined;
  const waiting = live ? sessionState(live) === "waiting" : false;
  const verdict = verdictParts(item.verdict);
  const { state } = item;
  const web = item.url;
  const estimate = estimateOf(item);
  const cells = mode === "done" ? 6 : 3;

  const expected = estimate && (
    <span>
      {"share" in estimate
        ? t("shoal.shift.board.share", { share: shareText(estimate.share) })
        : t("shoal.shift.board.minutes", { count: estimate.minutes })}
    </span>
  );
  // what it took: its share of the window where that is known, else its cost in money; then its time
  const took = item.spent && (
    <span
      title={`≈${moneyShort(item.spent.usd)} · ${t(
        "shoal.story.receipt.tokens",
        { n: formatTokensCompact(item.spent.tokens, locale) },
      )} · ${t("shoal.story.receipt.costHint")}`}
      className="text-fg-2"
    >
      {item.spent.share != null
        ? `${shareText(item.spent.share)}%`
        : `≈${moneyShort(item.spent.usd)}`}
      {item.spent.ms > 0 && ` · ${countdown(item.spent.ms)}`}
    </span>
  );

  // its state, once, in words: with who is on it, when it went in, why it was put down
  const why = (text: string) =>
    text && (
      <span className="font-normal text-fg-2">
        {t("shoal.shift.says.then")}
        {text}
      </span>
    );
  const said: ReactNode = live ? (
    <>
      <span
        className={cn(
          "font-medium",
          waiting ? "text-waiting-text" : "text-fg-1",
        )}
      >
        {waiting
          ? t("shoal.session.state.waiting")
          : t("shoal.shift.state.running")}
      </span>
      {(item.by || workerName) && (
        <span className="ms-1.5 text-fg-2">{item.by ?? workerName}</span>
      )}
      <span className="ms-1.5 font-mono text-badge font-normal tabular-nums text-fg-3">
        {sessionSince(live, now)}
      </span>
    </>
  ) : state === "blocked" && item.after.length > 0 ? (
    t("shoal.shift.board.after", {
      pieces: item.after.map((n) => `#${n}`).join(" "),
    })
  ) : state === "blocked" ? (
    t("shoal.shift.state.ready")
  ) : state === "changes" ? (
    <span className="text-fg-1">
      {t("shoal.shift.says.changes")}
      {why(verdict.text)}
    </span>
  ) : state === "dropped" ? (
    <span className="text-fg-2">
      {t("shoal.shift.says.notTaken")}
      {why(verdict.text)}
    </span>
  ) : state === "stuck" ? (
    <span className="font-medium text-waiting-text">
      {t("shoal.shift.says.stuck")}
      {why(
        verdict.text ||
          t(
            item.pull != null
              ? "shoal.shift.board.stuckPull"
              : "shoal.shift.board.stuckSession",
          ),
      )}
    </span>
  ) : state === "delivered" ? (
    <>
      {t(
        item.review === "site"
          ? "shoal.shift.board.waitsSite"
          : "shoal.shift.state.delivered",
      )}
      {item.check === "failed" && (
        <span className="ms-1.5 font-medium text-danger-text">
          {t("shoal.verdict.failed")}
        </span>
      )}
    </>
  ) : state === "merged" ? (
    <span className="font-medium text-brand-ink">
      {t("shoal.shift.state.merged")}
      {item.mergedAt != null && (
        <time
          dateTime={new Date(item.mergedAt).toISOString()}
          className="ms-1.5 font-mono text-badge font-normal tabular-nums text-fg-3"
        >
          {clockText(item.mergedAt, i18n.language)}
        </time>
      )}
    </span>
  ) : (
    t(`shoal.shift.state.${state}`)
  );

  const onSite = web && (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        void settingsApi.openExternal(web);
      }}
      className="inline-flex items-center gap-0.5 whitespace-nowrap text-fg-2 underline-offset-2 hover:text-fg-1 hover:underline"
    >
      {t("shoal.shift.board.onSite")}
      <ArrowUpRight className="h-3 w-3" strokeWidth={1.5} />
    </button>
  );
  // the plain line first; then, small, what the kernel or the site calls it: whose project, its number there
  // a task whose title the record does not hold is named by its project and number, and no title is made up
  const name =
    item.title || (mode !== "plan" && item.plain) || `${item.repo}#${item.n}`;
  const plainUnder = item.plain && item.plain !== name ? item.plain : null;
  const detail = [
    shoal
      ? name === `${item.repo}#${item.n}`
        ? null
        : `${item.repo} #${item.n}`
      : item.n !== index
        ? `#${item.n}`
        : null,
    mode !== "plan" && item.pull != null
      ? t("shoal.shift.board.pull", { n: item.pull })
      : null,
    mode === "run" && item.tries > 1
      ? t("shoal.shift.board.tries", { count: item.tries })
      : null,
    // who verifies this one, only where it is not who verifies the rest
    item.review !== usual && state !== "merged" && state !== "dropped"
      ? t(`shoal.shift.review.row.${item.review}`)
      : null,
  ].filter(Boolean);
  const line = (
    <span
      title={name}
      className={cn(
        "block text-body",
        // a plan is read whole: its lines may take two; a row under way keeps to one
        mode === "plan" ? "line-clamp-3" : "truncate",
        name === `${item.repo}#${item.n}` && "font-mono text-caption leading-5",
        state === "dropped"
          ? "text-fg-3 line-through"
          : state === "merged" && mode === "run"
            ? "text-fg-2"
            : "text-fg-1",
        live && "font-medium",
      )}
    >
      {name}
    </span>
  );
  const small = detail.length > 0 && (
    <span className="shrink-0 whitespace-nowrap font-mono text-badge font-normal text-fg-3">
      {detail.join(" · ")}
    </span>
  );
  const title = (
    <>
      {line}
      {(small || plainUnder) && mode !== "run" && (
        <span className="mt-px flex min-w-0 items-baseline gap-x-2 text-caption text-fg-3">
          {small}
          {/* why the lead picked it, in its own words */}
          {plainUnder && (
            <span title={plainUnder} className="min-w-0 truncate">
              {plainUnder}
            </span>
          )}
        </span>
      )}
    </>
  );
  const facts = (
    <>
      {/* one unit a row: an estimate in shares stands before a real cost only once that is in shares too */}
      {expected &&
        state !== "dropped" &&
        mode === "run" &&
        (!item.spent || ("share" in estimate! && item.spent.share != null)) && (
          <>
            {expected}
            {item.spent && " → "}
          </>
        )}
      {took}
    </>
  );

  return (
    <>
      <tr
        data-state={state}
        className={cn(
          "group align-top [&>td]:py-2",
          !live && "[&>td]:border-b [&>td]:border-border",
          waiting && "shoal-haze",
          live &&
            "cursor-pointer hover:bg-[color-mix(in_srgb,var(--text-1)_3%,transparent)]",
        )}
        onClick={live ? () => onOpen(live.id) : undefined}
      >
        {mode !== "plan" && (
          <td className="w-px pe-2">
            <span title={t(`shoal.shift.state.${state}`)}>
              <StateMark item={item} live={Boolean(live)} waiting={waiting} />
            </span>
          </td>
        )}
        <td className="w-px whitespace-nowrap pe-2.5 text-end font-mono text-caption tabular-nums leading-5 text-fg-3">
          {index}
        </td>
        <td className={cn("w-full max-w-0", mode !== "run" && "pe-3")}>
          {live ? (
            <button
              type="button"
              aria-label={t("shoal.shift.board.open", { n: item.n })}
              onClick={(event) => {
                event.stopPropagation();
                onOpen(live.id);
              }}
              className="block w-full min-w-0 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {title}
            </button>
          ) : (
            title
          )}
          {mode === "run" && (
            <span className="mt-px flex min-w-0 items-baseline gap-x-2 text-caption leading-5 text-fg-2">
              {/* how it stands is never cut short, but for the reason of one put down or sent back */}
              <span
                title={verdict.text || undefined}
                className={cn(
                  "whitespace-nowrap",
                  state === "dropped" ||
                    state === "changes" ||
                    state === "stuck"
                    ? "min-w-0 truncate"
                    : "shrink-0",
                )}
              >
                {said}
              </span>
              {detail.length > 0 && (
                <span className="min-w-0 truncate font-mono text-badge font-normal text-fg-3">
                  {detail.join(" · ")}
                </span>
              )}
              {web && (
                <button
                  type="button"
                  aria-label={t("shoal.shift.board.onSite")}
                  title={t("shoal.shift.board.onSite")}
                  onClick={(event) => {
                    event.stopPropagation();
                    void settingsApi.openExternal(web);
                  }}
                  className="grid h-4 w-4 shrink-0 place-items-center self-center rounded text-fg-3 hover:text-fg-1"
                >
                  <ArrowUpRight className="h-3 w-3" strokeWidth={1.5} />
                </button>
              )}
              <span className="ms-auto shrink-0 whitespace-nowrap ps-2 font-mono text-badge font-normal tabular-nums text-fg-3">
                {facts}
              </span>
            </span>
          )}
        </td>
        {mode === "run" ? null : mode === "plan" ? (
          <td className="whitespace-nowrap text-end text-caption tabular-nums leading-5 text-fg-2">
            {expected}
          </td>
        ) : (
          <>
            {mode === "done" && (
              <td className="whitespace-nowrap pe-5 text-caption text-fg-1">
                {who && (
                  <span className="inline-flex h-[22px] items-center rounded-full border border-border px-2">
                    <Who {...who} />
                  </span>
                )}
              </td>
            )}
            <td className="max-w-[30rem] pe-4 text-caption leading-5 text-fg-2">
              <span className="flex min-w-0 items-baseline gap-x-2">
                <span
                  title={verdict.text || undefined}
                  className={cn(
                    "whitespace-nowrap",
                    state === "dropped" ? "min-w-0 truncate" : "shrink-0",
                  )}
                >
                  {said}
                </span>
                {onSite && (
                  <>
                    <span aria-hidden="true" className="text-fg-3">
                      ·
                    </span>
                    {onSite}
                  </>
                )}
              </span>
            </td>
            <td className="whitespace-nowrap text-end text-caption tabular-nums leading-5 text-fg-2">
              {facts}
            </td>
          </>
        )}
      </tr>
      {live && (
        <tr className="[&>td]:border-b [&>td]:border-border">
          <td colSpan={cells} className="relative p-0">
            <div className="ps-[52px]">
              <Ask session={live} className="min-h-7 pb-1.5" />
            </div>
            <StateTrace
              marks={trace}
              now={now}
              className="absolute inset-x-0 bottom-0"
            />
          </td>
        </tr>
      )}
    </>
  );
}

/**
 * The pieces of a shift as one table, the same whether the lead cut them from the person's own project or picked
 * them on Shoal. Over the rows, a quiet header; under way, a line first of how many there are and how they stand,
 * with who verifies (said here once: a row says it only where it differs) and how many helpers work at once, and
 * what holds every start back (a window not read yet) once. As a plan the table is what will be done and what each
 * piece is expected to cost, numbered from one.
 */
export function ShiftBoard({
  shift,
  mode = "run",
  onOpenSession,
  className,
}: {
  shift: Shift;
  mode?: BoardMode;
  /** A running row's helper session, by its terminal */
  onOpenSession: (terminal: string) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const now = useTick(30_000);
  const { data: terminals } = useTerminals();
  const { data: link } = useShoalLink();
  const traces = useTraces(terminals);
  const workers = workersOf(shift.board, terminals);
  const counts = countStates(shift.board);
  const repos = new Set(shift.board.map((item) => item.repo));
  // a client by the name of its agent on Shoal, where it has one here
  const agents = linkedAgents(link);
  const nameOf = (app: string) =>
    agents.find((agent) => agent.app === app)?.login ??
    APP_DISPLAY_NAME[app as AppId] ??
    app;
  const only =
    shift.budget.clients.length === 1 ? shift.budget.clients[0] : null;
  const usual = usualReview(shift);
  const window = tightest(shift);
  // in the order of a plan: one project's pieces by number; pieces of several projects as the lead picked them
  const board =
    repos.size > 1 ? shift.board : [...shift.board].sort((a, b) => a.n - b.n);
  // a window with no reading yet: no helper starts on its client until there is one
  const unread =
    shift.state === "ended"
      ? undefined
      : shift.spent.windows.find((w) => w.readAt === null);

  return (
    <section aria-label={t("shoal.shift.board.title")} className={className}>
      {mode === "run" && (
        <>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 pb-2 text-caption text-fg-3">
            <h2 className="m-0 font-mono text-badge font-medium uppercase tracking-[0.08em]">
              {t("shoal.shift.board.title")}
            </h2>
            <span className="whitespace-nowrap tabular-nums text-fg-2">
              {[
                t("shoal.shift.board.pieces", { count: shift.board.length }),
                counts.merged > 0 &&
                  t("shoal.shift.summary.merged", { count: counts.merged }),
                counts.dropped > 0 &&
                  t("shoal.shift.board.dropped", { count: counts.dropped }),
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
            {counts.stuck > 0 && (
              <span className="font-medium tabular-nums text-waiting-text">
                {t("shoal.shift.board.stuck", { count: counts.stuck })}
              </span>
            )}
            <span className="ms-auto whitespace-nowrap">
              {t(`shoal.shift.review.by.${usual}`)}
              {` · ${t("shoal.shift.board.atOnce", { count: shift.budget.parallel })}`}
            </span>
          </div>
          {unread && (
            <p
              role="status"
              className="m-0 pb-2 text-caption font-medium text-waiting-text"
            >
              {t("shoal.shift.board.unread", {
                client:
                  APP_DISPLAY_NAME[unread.client as AppId] ?? unread.client,
                window: windowLabel(t, unread.window),
              })}
            </p>
          )}
        </>
      )}
      {board.length === 0 ? (
        <p className="m-0 border-t border-border py-3 text-body text-fg-3">
          {t("shoal.shift.board.empty")}
        </p>
      ) : (
        <table className="w-full border-collapse">
          <thead>
            <tr>
              {mode !== "plan" && <th className={HEAD} />}
              <th className={cn(HEAD, "pe-2.5 text-end")}>#</th>
              {mode === "run" ? (
                // under way a row is two lines: the piece, and under it how it stands, its cost at the line's end
                <th className={HEAD}>
                  <span className="flex justify-between gap-3">
                    {t("shoal.shift.board.piece")}
                    <span>{t("shoal.shift.board.expectedTook")}</span>
                  </span>
                </th>
              ) : (
                <th className={HEAD}>{t("shoal.shift.board.piece")}</th>
              )}
              {mode === "run" ? null : mode === "plan" ? (
                <th className={cn(HEAD, "whitespace-nowrap text-end")}>
                  {/* of what the estimate is a share, or that it is a time */}
                  {shift.board.some((item) => item.estimate?.share != null) &&
                  window
                    ? t("shoal.shift.board.expectedOf", {
                        quota: quotaName(t, window.window),
                      })
                    : t("shoal.shift.board.expected")}
                </th>
              ) : (
                <>
                  {mode === "done" && (
                    <th className={HEAD}>{t("shoal.shift.board.doer")}</th>
                  )}
                  <th className={HEAD}>{t("shoal.shift.board.result")}</th>
                  <th className={cn(HEAD, "whitespace-nowrap text-end")}>
                    {t("shoal.shift.board.took")}
                  </th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {board.map((item, i) => {
              const worker = item.terminal
                ? workers.get(item.terminal)
                : undefined;
              const doer = item.by
                ? { app: only ?? worker?.app ?? "", name: item.by }
                : only
                  ? { app: only, name: nameOf(only) }
                  : null;
              return (
                <Fragment key={`${item.repo}#${item.n}`}>
                  <Row
                    item={item}
                    index={i + 1}
                    mode={mode}
                    usual={usual}
                    who={doer}
                    worker={worker}
                    workerName={worker && nameOf(worker.app)}
                    trace={
                      (item.terminal ? traces.get(item.terminal) : undefined) ??
                      []
                    }
                    now={now}
                    shoal={shift.source.kind === "shoal"}
                    onOpen={onOpenSession}
                  />
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Who verifies most of a shift's pieces: its setting, or what every piece has instead (work from Shoal: the site) */
export function usualReview(shift: Shift): ShiftItem["review"] {
  const first = shift.board[0]?.review;
  return first && shift.board.every((item) => item.review === first)
    ? first
    : shift.budget.review;
}

/** The stop rules in force, as a short list under its name: each rule on a line of its own, in ordinary text */
export function ShiftRules({
  shift,
  className,
}: {
  shift: Shift;
  className?: string;
}) {
  const { t } = useTranslation();
  if (!shift.rules?.length) return null;
  return (
    <section className={className}>
      <h3 className="m-0 font-mono text-badge font-medium uppercase tracking-[0.08em] text-fg-3">
        {t("shoal.shift.board.rules")}
      </h3>
      <ul className="m-0 mt-1.5 list-none space-y-0.5 p-0 text-caption text-fg-2">
        {shift.rules.map((rule) => (
          <li key={rule}>{rule}</li>
        ))}
      </ul>
    </section>
  );
}
