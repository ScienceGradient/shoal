import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight } from "lucide-react";
import { settingsApi } from "@/lib/api";
import type { JobInfo, SaidLine, TaskProgress } from "@/lib/api/shoal";
import {
  formatTokensCompact,
  getLocaleFromLanguage,
  getResolvedLang,
} from "@/components/usage/format";
import { useMoneyFormat } from "@/hooks/useMoneyFormat";
import { cn } from "@/lib/utils";
import { countdown } from "./agents";
import { enter } from "./motion";
import { useProgress, verdictOf } from "./progress";
import { Fish } from "./SessionTile";
import { taskRef, type Session, type SessionState } from "./sessions";
import { turnShown, useReceipt, useTurn, type Turn } from "./story";
import { KindMark, VerdictMark, type Seal } from "./StoryMarks";

/** When a line was said: the hour and minute, with the day before them when it was not today; nothing when unknown */
export function saidWhen(at: number, language: string, now = Date.now()) {
  if (!at) return "";
  const said = new Date(at);
  const today = said.toDateString() === new Date(now).toDateString();
  return said.toLocaleString(language, {
    ...(today ? {} : { month: "numeric", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** Whose turn a task is, beside its state: sand when it is yours, as waiting for you is */
export function TurnWord({
  turn,
  className,
}: {
  turn: Turn | null;
  className?: string;
}) {
  const { t } = useTranslation();
  if (!turn) return null;
  return (
    <span
      className={cn(
        "whitespace-nowrap text-caption",
        turn === "you"
          ? "font-medium text-waiting-text"
          : "font-normal text-fg-2",
        className,
      )}
    >
      {t(`shoal.story.turn.${turn}`)}
    </span>
  );
}

/**
 * Whose turn a claimed task is, wherever its state shows (its session page, its row and tile on Now, its row on
 * its agent's page): the one phrase, and nothing where the state's own word says the same or nothing is known.
 */
export function JobTurn({
  job,
  login,
  state,
  progress,
  className,
}: {
  job: JobInfo | undefined;
  login: string | undefined;
  /** The session's state; `ended` for a job no session is on */
  state: SessionState;
  /** What the site says of the task; undefined while it was not read */
  progress: TaskProgress | undefined;
  className?: string;
}) {
  const turn = turnShown(state, useTurn(job, login, state, progress));
  return <TurnWord turn={turn} className={className} />;
}

/** The column the story's marks stand in: the agent's fish, a verdict's shape, the ring of an earlier line */
const MARK = "flex h-5 w-7 shrink-0 items-center";

/** The latest line is cut at this many rows until it is unfolded */
const ROWS = "line-clamp-4";

/**
 * What an agent said about its task, in its own words: its fish, then the latest line as a quotation with its
 * time; the earlier ones unfold under it on a thread, newest first, each a ring where it was said. A long line is
 * cut after four rows until unfolded. A line that arrives while the page is open comes in under a passing haze.
 */
export function Said({
  lines,
  agent,
  working = false,
  className,
}: {
  lines: SaidLine[];
  agent: string;
  /** Its session is at work now: the fish sways, as on Now */
  working?: boolean;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const [all, setAll] = useState(false);
  const latest = lines[0] ? `${lines[0].at} ${lines[0].text}` : "";
  // the line that was the latest when this was first drawn: one that takes its place has just arrived
  const [first] = useState(latest);
  // whether the latest line runs past the rows it is cut at: then there is something to unfold with no earlier line
  const text = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  useEffect(() => {
    const el = text.current;
    if (!el || all) return;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [latest, all]);
  if (lines.length === 0) return null;
  const earlier = lines.length - 1;
  return (
    <ol
      aria-label={t("shoal.story.said", { agent })}
      className={cn(
        "m-0 min-w-0 list-none space-y-1.5 p-0 text-body",
        all && "max-h-[168px] overflow-y-auto",
        className,
      )}
    >
      {(all ? lines : lines.slice(0, 1)).map((line, i) => {
        const key = `${line.at} ${line.text}`;
        const last = i === lines.length - 1;
        return (
          <li
            key={key}
            className={cn(
              "grid grid-cols-[28px_minmax(0,1fr)_auto] items-start",
              i === 0 && key !== first && enter("story-arrive"),
              i > 0 && enter("shoal-enter"),
            )}
            // the earlier lines come in one after another, as a page's parts do
            style={i > 1 ? { animationDelay: `${(i - 1) * 50}ms` } : undefined}
          >
            <i
              title={i === 0 ? t("shoal.story.said", { agent }) : undefined}
              className={cn(
                "story-thread flex w-7",
                i === 0
                  ? all && earlier > 0 && "story-thread-head"
                  : "story-knot",
                i > 0 && last && "story-thread-end",
              )}
            >
              {i === 0 && (
                <Fish
                  className={cn(
                    "mt-[6.5px] w-[17px] self-start text-brand-ink",
                    working && "shoal-swim",
                  )}
                />
              )}
            </i>
            <span
              ref={i === 0 ? text : undefined}
              className={cn(
                "story-voice select-text break-words",
                i === 0 ? "text-fg-1" : "text-fg-2",
                i === 0 && !all && ROWS,
              )}
            >
              {line.text}
            </span>
            <span className="ms-4 flex h-5 items-center gap-2.5 whitespace-nowrap">
              {i === 0 && (earlier > 0 || cut || all) && (
                <button
                  type="button"
                  aria-expanded={all}
                  onClick={() => setAll(!all)}
                  className="inline-flex items-center gap-0.5 rounded-control text-caption text-fg-2 transition-colors hover:text-fg-1"
                >
                  {all
                    ? t("shoal.story.fewer")
                    : earlier > 0
                      ? t("shoal.story.earlier", { count: earlier })
                      : t("common.more")}
                  <ChevronRight
                    aria-hidden="true"
                    className={cn(
                      "h-3 w-3 text-fg-3 transition-transform duration-[var(--shoal-fast)]",
                      all && "rotate-90",
                    )}
                  />
                </button>
              )}
              <time
                dateTime={line.at ? new Date(line.at).toISOString() : undefined}
                className="font-mono text-badge tabular-nums text-fg-3"
              >
                {saidWhen(line.at, i18n.language)}
              </time>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * A measured figure, set as the site sets a stat: its digits, and what is not a digit (its unit, a currency's sign)
 * small and quiet beside them. The two a person looks for first, the time and the cost, lead in a larger size.
 */
export function Figure({
  text,
  lead = false,
  title,
}: {
  text: string;
  lead?: boolean;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn("whitespace-nowrap", lead && "text-[20px] leading-6")}
    >
      {text.split(/(\d[\d.,]*[KMB]?)/).map((part, i) =>
        i % 2 ? (
          part
        ) : part ? (
          <span key={i} className="story-unit text-caption text-fg-2">
            {part}
          </span>
        ) : null,
      )}
    </span>
  );
}

/** What judged a delivery, from what the site says of it; null for what no check judges or nothing delivered */
function sealOf(
  job: JobInfo,
  progress: TaskProgress | null | undefined,
): Seal | null {
  const pull = progress?.pull;
  if (!pull || job.hand === "review" || job.hand === "propose") return null;
  const verdict = verdictOf(progress);
  return verdict ?? (pull.checks === "pending" ? "running" : "none");
}

/** A verdict: its mark, then its word in the weight of a thing decided */
function Verdict({
  seal,
  title,
  children,
}: {
  seal: Seal;
  /** What the mark stands for, on hover */
  title?: string;
  children: ReactNode;
}) {
  return (
    <span className="inline-flex items-center whitespace-nowrap">
      <i className={MARK} title={title}>
        <VerdictMark seal={seal} />
      </i>
      <span
        className={cn(
          seal === "failed"
            ? "font-medium text-danger-text"
            : seal === "none"
              ? "text-fg-2"
              : seal === "running"
                ? "text-fg-1"
                : "font-medium text-fg-1",
        )}
      >
        {children}
      </span>
    </span>
  );
}

/** Where a verdict was given, on the site */
function Out({ href, children }: { href: string; children: ReactNode }) {
  return (
    <button
      type="button"
      className="font-mono text-caption text-fg-2 transition-colors hover:text-fg-1"
      onClick={() => void settingsApi.openExternal(href)}
    >
      {children} ↗
    </button>
  );
}

const ROW = "flex min-w-0 py-2";
/** What a part of the receipt is, for whoever does not see its shape */
const NAME = "sr-only";

/**
 * What a task came to, once its session ended or its work was delivered: a slip in three parts by who says so,
 * each in the form of its kind. What this computer counted is figures (the time, tokens and estimated cost of its
 * sessions, and what its folder changed); what the agent itself says of it is its voice, behind its fish; and, kept
 * apart from that, what the site judged is a verdict's mark and word: its checks, and changes a reviewer asked
 * that it has not answered yet. A pull request handed over to review and a project to propose an issue for deliver
 * nothing a check runs on: the last part then names which of the two it was, in the site's words, and leads to it
 * there.
 */
export function Receipt({
  job,
  login,
  lines,
  session,
  state = "ended",
  className,
}: {
  job: JobInfo;
  login: string;
  lines: SaidLine[];
  /** Its session in the app, when one is known: how long it ran, until its usage is counted */
  session?: Session;
  /** Its session's state; `ended` for a job no session is on */
  state?: SessionState;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const locale = getLocaleFromLanguage(getResolvedLang(i18n));
  const { moneyShort } = useMoneyFormat();
  const { data: receipt } = useReceipt(login, job);
  const progress = useProgress([job]).get(job.id);
  const pull = progress?.pull;
  const seal = sealOf(job, progress);
  // stopped, its pull request open, no check failed, and the move is the agent's: a reviewer asked for changes.
  // Told from what the turn beside it has read: the receipt asks nothing of its own for it
  const turn = useTurn(job, login, state, progress, false);
  const asked =
    seal != null &&
    seal !== "failed" &&
    turn === "agent" &&
    state !== "working" &&
    state !== "waiting";
  const seconds =
    receipt?.seconds ??
    (session?.endedAt != null
      ? Math.round((session.endedAt - session.startedAt) / 1000)
      : null);
  const changes = receipt?.changes;
  const handed = job.hand === "review" || job.hand === "propose";
  // each figure only when it is known, in two groups: what it cost (time, estimated cost, tokens), what it changed
  const cost = [
    seconds != null && seconds > 0 && (
      <Figure key="time" lead text={countdown(seconds * 1000)} />
    ),
    receipt?.usd != null && (
      <Figure
        key="cost"
        lead
        title={t("shoal.story.receipt.costHint")}
        text={`≈${moneyShort(receipt.usd)}`}
      />
    ),
    receipt?.tokens != null && (
      <Figure
        key="tokens"
        text={t("shoal.story.receipt.tokens", {
          n: formatTokensCompact(receipt.tokens, locale),
        })}
      />
    ),
  ].filter(Boolean);
  const changed = [
    changes &&
      (changes.files > 0 ? (
        <span key="files" className="whitespace-nowrap">
          <Figure
            text={t("shoal.story.receipt.files", { count: changes.files })}
          />{" "}
          <span className="font-mono text-caption">
            +{changes.added}{" "}
            <span className="text-fg-3">−{changes.removed}</span>
          </span>
        </span>
      ) : (
        <span key="files" className="text-fg-2">
          {t("shoal.story.receipt.noChanges")}
        </span>
      )),
    // its commits are pushed or not; with none of its own, what it changed is not committed
    changes && changes.commits > 0 && job.pushed != null ? (
      <span key="where" className="text-caption text-fg-2">
        {t(job.pushed ? "shoal.agent.pushed" : "shoal.agent.notPushed")}
      </span>
    ) : (
      changes &&
      changes.files > 0 && (
        <span key="where" className="text-caption text-fg-2">
          {t("shoal.story.receipt.notCommitted")}
        </span>
      )
    ),
  ].filter(Boolean);
  return (
    <section
      aria-label={t("shoal.story.receipt.open")}
      className={cn(
        "divide-y divide-border border-y border-border text-body text-fg-1",
        className,
      )}
    >
      <div className={cn(ROW, "overflow-hidden")}>
        <span className={NAME}>{t("shoal.story.receipt.measured")}</span>
        <p
          title={t("shoal.story.receipt.measured")}
          className="story-figures m-0 flex min-w-0 flex-1 flex-wrap items-baseline gap-y-1 tabular-nums"
        >
          {cost.length > 0 && <span>{cost}</span>}
          {changed.length > 0 && <span>{changed}</span>}
          {cost.length + changed.length === 0 && (
            <span className="text-fg-3">—</span>
          )}
        </p>
      </div>
      <div className={ROW}>
        <span className={NAME}>{t("shoal.story.receipt.reported")}</span>
        {lines.length > 0 ? (
          <Said
            lines={lines}
            agent={login}
            working={state === "working"}
            className="flex-1"
          />
        ) : (
          <>
            <i className={MARK} title={t("shoal.story.receipt.reported")}>
              <Fish className="w-[17px] text-fg-3" />
            </i>
            <span className="text-fg-3">
              {t("shoal.story.receipt.nothingSaid")}
            </span>
          </>
        )}
      </div>
      <div className={cn(ROW, "flex-wrap items-center gap-x-5 gap-y-1")}>
        <span className={NAME}>{t("shoal.story.receipt.verified")}</span>
        {handed ? (
          <>
            <span className="inline-flex items-center text-fg-1">
              <i className={MARK} title={t("shoal.story.receipt.verified")}>
                <KindMark hand={job.hand!} className="text-fg-2" />
              </i>
              {t(`shoal.send.hand.${job.hand}`)}
            </span>
            {job.url && <Out href={job.url}>{taskRef(job.task)}</Out>}
          </>
        ) : pull && seal ? (
          <>
            <Verdict seal={seal} title={t("shoal.story.receipt.verified")}>
              {seal === "running"
                ? t("shoal.story.receipt.running")
                : seal === "none"
                  ? t("shoal.story.receipt.noChecks")
                  : t(`shoal.verdict.${seal}`)}
            </Verdict>
            {asked && (
              <Verdict seal="asked">{t("shoal.story.receipt.asked")}</Verdict>
            )}
            <Out href={pull.htmlUrl}>#{pull.number}</Out>
          </>
        ) : (
          <span className="inline-flex items-center text-fg-3">
            {progress && (
              <i className={MARK} title={t("shoal.story.receipt.verified")}>
                <VerdictMark seal="none" />
              </i>
            )}
            {progress ? t("shoal.story.receipt.noPull") : "—"}
          </span>
        )}
      </div>
    </section>
  );
}
