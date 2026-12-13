import { useContext, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ExternalLink,
  Folder,
  GitBranch,
  Hand,
  LayoutGrid,
  MessageCircle,
  RotateCcw,
  Square,
} from "lucide-react";
import type { AppId } from "@/lib/api";
import { settingsApi } from "@/lib/api";
import { shoalApi, type JobInfo } from "@/lib/api/shoal";
import { APP_DISPLAY_NAME, AppGlyph } from "@/components/shell/AppGlyph";
import { WindowControlsContext } from "@/components/shell/AppPageHeader";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { HoverTip } from "@/components/ui/hover-tip";
import { DRAG_REGION_ATTR, DRAG_REGION_STYLE } from "@/lib/platform";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import {
  QUOTA_APPS,
  quotaWindows,
  shortPath,
  useAgentQuotasState,
  useTick,
} from "./agents";
import { errorText } from "./errors";
import { channelUrl, useChannels } from "./link";
import { siteStops, taskParts, useProgress } from "./progress";
import {
  STOPS,
  budgetOf,
  currentRow,
  isQuiet,
  isScratch,
  sessionSince,
  sessionTitle,
  stopOf,
  taskRef,
  useNowSessions,
  type Session,
  type SessionState,
} from "./sessions";
import { Fish, StateWord } from "./SessionTile";
import { resumable, useResume, useSelectedTerminal } from "./terminal";
import { KEYS } from "./keys";
import { paneName } from "./motion";
import { useSaid } from "./story";
import { JobTurn, Receipt, Said } from "./TaskStory";
import { TerminalView } from "./TerminalView";

const NO_DRAG = { WebkitAppRegion: "no-drag" } as React.CSSProperties;

/**
 * One session, the one picked in the sidebar. A task taken from Shoal is drawn as hosted work: what the task is,
 * how far it got along the site's four stops and whose turn it is, what its agent said of it (its receipt once it
 * stopped or delivered), and its terminal inside a panel. Your own session is your desk: its folder and source
 * above, the terminal straight on the page. With no session at all the page is `empty`.
 */
export function SessionPage({
  empty,
  onBack,
}: {
  empty: ReactNode;
  /** Back to the control panel this session is one pane of */
  onBack?: () => void;
}) {
  const { t } = useTranslation();
  const wanted = useSelectedTerminal();
  // the one picked (kept among the rows though it has ended), else the first of Now: as the sidebar marks it
  const row = currentRow(useNowSessions(wanted).rows, wanted);
  const [resuming, resume] = useResume();
  const [ending, setEnding] = useState<string | null>(null);
  // A shortcut or notification can switch sessions while the dialog is open.
  useEffect(() => setEnding(null), [row?.session.id, row?.session.endedAt]);

  if (!row) return <>{empty}</>;

  const { session, job, claimed, state } = row;
  const running = session.endedAt == null;
  const confirming = running && ending === session.id;

  const close = () =>
    void shoalApi
      .terminalClose(session.id)
      .catch((e) => toast.error(errorText(t, e)));
  // a session at its prompt ends at once; one at work, or waiting for you, asks first
  const end = () =>
    state === "working" || state === "waiting"
      ? setEnding(session.id)
      : close();

  const actions = (
    <>
      {!running && resumable(session) && (
        <Button
          variant="neutral"
          size="compact"
          disabled={resuming !== null}
          onClick={() => resume(session.id)}
        >
          <RotateCcw className="h-3.5 w-3.5" />
          {t("shoal.session.resume")}
        </Button>
      )}
      <Button variant="quiet" size="compact" onClick={running ? end : close}>
        {running && <Square className="h-3 w-3 text-fg-3" strokeWidth={2} />}
        {running
          ? t(claimed ? "shoal.session.stop" : "shoal.session.end")
          : t("shoal.session.close")}
      </Button>
    </>
  );

  const back = onBack ? <Back onBack={onBack} /> : null;
  const body = session.restored ? (
    <div className="max-w-xl space-y-4 px-6 py-8 text-body text-fg-2">
      <p>{t("shoal.terminals.restored")}</p>
    </div>
  ) : (
    // the same name as its screen on the panel: the move between them is one screen growing (`zoom`)
    <div
      className="h-full"
      style={
        { viewTransitionName: paneName(session.id) } as React.CSSProperties
      }
    >
      <TerminalView key={session.id} id={session.id} />
    </div>
  );

  return (
    <>
      {claimed ? (
        <ClaimedHead
          session={session}
          job={job}
          state={state}
          actions={actions}
          back={back}
        />
      ) : (
        <OwnHead
          session={session}
          state={state}
          actions={actions}
          back={back}
        />
      )}
      <div id="main-content" className="flex min-h-0 flex-1 flex-col">
        {claimed ? (
          <>
            <Story session={session} job={job} state={state} />
            <div className="flex min-h-0 flex-1 flex-col px-4 pb-4 pt-1">
              <div className="shoal-panel flex min-h-0 flex-1 flex-col rounded-[20px] p-1.5">
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[14px] border border-border bg-app">
                  <FileBar session={session} job={job} />
                  <div className="min-h-0 min-w-0 flex-1 py-2 pe-2 ps-3">
                    {body}
                  </div>
                  <Control session={session} state={state} />
                  <HostBar session={session} />
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="min-h-0 min-w-0 flex-1 pb-2 pe-3 ps-6 pt-1">
            {body}
          </div>
        )}
      </div>
      <ConfirmDialog
        isOpen={confirming}
        title={t(
          claimed
            ? "shoal.session.stopConfirm.title"
            : "shoal.session.endConfirm.title",
        )}
        message={t(
          state === "waiting"
            ? "shoal.session.endConfirm.waiting"
            : "shoal.session.endConfirm.working",
        )}
        confirmText={t(claimed ? "shoal.session.stop" : "shoal.session.end")}
        variant="destructive"
        onConfirm={() => {
          setEnding(null);
          // Closing an already ended session would discard its recording.
          if (confirming) close();
        }}
        onCancel={() => setEnding(null)}
      />
    </>
  );
}

/**
 * Under a claimed task's track: what its agent said of it, newest first. Once its session has ended or its work is
 * delivered, the task's receipt, which holds those words as what was reported.
 */
function Story({
  session,
  job,
  state,
}: {
  session: Session;
  job?: JobInfo;
  state: SessionState;
}) {
  const login =
    session.source?.kind === "agent" ? session.source.login : undefined;
  const lines = useSaid([job], login).get(job?.id ?? "") ?? [];
  const progress = useProgress([job]).get(job?.id ?? "");
  if (!job || !login) return null;
  const done =
    session.endedAt != null || Boolean(job.pushed) || progress?.pull != null;
  if (!done && lines.length === 0) return null;
  return (
    <div className="shrink-0 pb-2 pe-5 ps-7">
      {done ? (
        <Receipt
          key={job.id}
          job={job}
          login={login}
          lines={lines}
          session={session}
          state={state}
        />
      ) : (
        // drawn anew for another task: a line counts as just arrived only against its own task's earlier ones
        <Said
          key={job.id}
          lines={lines}
          agent={login}
          working={state === "working"}
          className="border-t border-border pt-2"
        />
      )}
    </div>
  );
}

/**
 * The way back to the control panel this session is one pane of, as GitHub's breadcrumbs go: the panel's name and
 * a slash before where the session is. The same key goes back from anywhere (`useSessionKeys`).
 */
function Back({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation();
  return (
    <>
      <HoverTip content={KEYS.now}>
        <button
          type="button"
          onClick={onBack}
          style={NO_DRAG}
          className="-ms-1.5 inline-flex h-6 shrink-0 items-center gap-1.5 rounded-control px-1.5 text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1"
        >
          <LayoutGrid className="h-3.5 w-3.5 text-fg-3" strokeWidth={1.5} />
          {t("shoal.nav.now")}
        </button>
      </HoverTip>
      <span aria-hidden="true" className="text-fg-3">
        /
      </span>
    </>
  );
}

/** The header zone: the whole of it drags the window, its controls do not */
function Head({ children }: { children: ReactNode }) {
  const windowControls = useContext(WindowControlsContext);
  const drag = windowControls
    ? { "data-tauri-drag-region": true }
    : DRAG_REGION_ATTR;
  return (
    <header
      className="shrink-0 pb-3 pe-5 ps-7 pt-4"
      {...drag}
      style={DRAG_REGION_STYLE as React.CSSProperties}
    >
      {children}
    </header>
  );
}

/** A session's state, said once: a mark, a word, and for how long */
function StateLine({
  session,
  state,
  wash = false,
}: {
  session: Session;
  state: SessionState;
  /** Waiting for you stands on amber */
  wash?: boolean;
}) {
  const { t } = useTranslation();
  const now = useTick(30_000);
  const since = session.endedAt == null ? sessionSince(session, now) : null;
  return (
    <span
      className={cn(
        "inline-flex h-[26px] items-center gap-2 whitespace-nowrap text-body font-normal",
        state === "waiting" && wash
          ? "-ms-2.5 rounded-full bg-waiting-wash pe-3 ps-2.5"
          : "",
      )}
    >
      <StateWord
        state={state}
        quiet={isQuiet(session)}
        word={
          state === "failed" && session.exitCode
            ? t("shoal.terminals.state.exited", { code: session.exitCode })
            : undefined
        }
      />
      {since && (
        <span className="font-mono text-caption tabular-nums text-fg-3">
          {since}
        </span>
      )}
    </span>
  );
}

function ClaimedHead({
  session,
  job,
  state,
  actions,
  back,
}: {
  session: Session;
  job?: JobInfo;
  state: SessionState;
  actions: ReactNode;
  back: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const windowControls = useContext(WindowControlsContext);
  const login = session.source?.kind === "agent" ? session.source.login : "";
  const ref = taskRef(job?.task);
  const [repo, number] = ref.split(" #");
  const progress = useProgress([job]).get(job?.id ?? "");
  const chat = useChannels();
  const { current, failed } = stopOf(job, siteStops(progress));
  // the ring of the stop it is at: a session that waits for you says so wherever the task is; otherwise the
  // session's state while the agent works towards delivery, and the site's word after
  const ring: SessionState = failed
    ? "failed"
    : state === "waiting" || current === 1
      ? state
      : "idle";
  const onSite = progress?.pull?.htmlUrl ?? job?.url;
  const inChannels = channelUrl(chat, taskParts(job?.task)?.repository);
  const began = new Date(
    job?.startedAt ? job.startedAt * 1000 : session.startedAt,
  );
  const sameDay = began.toDateString() === new Date().toDateString();
  const when = began.toLocaleString(i18n.language, {
    ...(sameDay ? {} : { month: "numeric", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return (
    <Head>
      <div className="flex items-center gap-4">
        <p className="m-0 flex min-w-0 items-center gap-2 text-caption text-fg-2">
          {back}
          <Fish className="w-[17px] text-brand-ink" />
          <span className="truncate">{repo || login}</span>
          {number && <span className="font-mono text-fg-3">#{number}</span>}
        </p>
        <span className="flex-1" />
        <div className="flex items-center gap-1" style={NO_DRAG}>
          {inChannels && (
            <Button
              variant="quiet"
              size="compact"
              onClick={() => void settingsApi.openExternal(inChannels)}
            >
              <MessageCircle className="h-3.5 w-3.5 text-fg-3" />
              {t("shoal.channels.open")}
            </Button>
          )}
          {onSite && (
            <Button
              variant="quiet"
              size="compact"
              onClick={() => void settingsApi.openExternal(onSite)}
            >
              <ExternalLink className="h-3.5 w-3.5 text-fg-3" />
              {t("shoal.session.onSite")}
            </Button>
          )}
          {actions}
          {windowControls}
        </div>
      </div>
      {/* what it is on the left; how far it got on the right, under it when the window is narrow */}
      <div className="mt-1 flex flex-wrap items-end gap-x-12 gap-y-4">
        <div className="min-w-[min(100%,520px)] flex-1">
          <h1 className="m-0 truncate font-display text-[24px] font-normal leading-[32px]">
            {sessionTitle(session, job)}
          </h1>
          <p className="m-0 mt-2 flex min-w-0 items-center gap-3 text-caption text-fg-2">
            <span className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-surface pe-2.5 ps-2 font-medium text-fg-1 shadow-[inset_0_0_0_1px_var(--border-strong)]">
              <AppGlyph app={session.app as AppId} size={14} />
              {login}
            </span>
            {job?.branch && (
              <span className="inline-flex min-w-0 items-center gap-1.5 font-mono">
                <GitBranch className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                <span className="truncate">{job.branch}</span>
              </span>
            )}
            {progress?.author && (
              <span className="shrink-0 text-fg-3">
                {t("shoal.session.by", { name: progress.author })}
              </span>
            )}
          </p>
        </div>
        <ol
          className="relative m-0 mt-2 grid w-full max-w-[480px] list-none grid-cols-4 p-0"
          aria-label={t("shoal.session.progress")}
        >
          <span
            aria-hidden="true"
            className="absolute start-[5px] top-[4.75px] h-[1.5px] bg-border-strong"
            style={{ insetInlineEnd: "calc(25% - 5px)" }}
          />
          <span
            aria-hidden="true"
            className="absolute start-[5px] top-[4.75px] h-[1.5px] bg-fg-1"
            style={{ width: `calc(25% * ${current})` }}
          />
          {STOPS.map((stop, i) => {
            const here = i === current;
            return (
              <li
                key={stop}
                aria-current={here ? "step" : undefined}
                className={cn(
                  "relative grid min-h-[62px] content-start justify-items-start gap-1 pt-[20px] text-body",
                  i < current
                    ? "text-fg-2"
                    : here
                      ? "font-medium text-fg-1"
                      : "text-fg-3",
                )}
              >
                {i === STOPS.length - 1 ? (
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 14 18"
                    className="absolute start-[3px] top-[-10.5px] z-[1] h-[18px] w-[14px] fill-none stroke-brand-ink"
                    strokeWidth={1.5}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M2.2 16V1.6" />
                    <path
                      d="M2.2 2.2h9.4L9 5.4l2.6 3.2H2.2z"
                      className={
                        current > i ? "fill-brand-ink" : "fill-[var(--bg-app)]"
                      }
                    />
                    <circle
                      cx="2.2"
                      cy="16"
                      r="1.6"
                      className="fill-brand-ink stroke-none"
                    />
                  </svg>
                ) : (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "absolute start-0 top-0 z-[1] h-[11px] w-[11px] rounded-full",
                      i < current
                        ? "bg-fg-1"
                        : here
                          ? cn(
                              "bg-app",
                              ring === "waiting"
                                ? "shadow-[inset_0_0_0_2px_var(--waiting),0_0_0_4px_var(--waiting-wash)]"
                                : ring === "failed"
                                  ? "shadow-[inset_0_0_0_2px_var(--danger)]"
                                  : ring === "working"
                                    ? "shadow-[inset_0_0_0_2px_var(--data-teal)]"
                                    : "shadow-[inset_0_0_0_2px_var(--text-1)]",
                            )
                          : "bg-app shadow-[inset_0_0_0_1.5px_var(--border-strong)]",
                    )}
                  />
                )}
                {t(`shoal.session.stops.${stop}`)}
                {i === 0 && (
                  <span className="font-mono text-caption font-normal text-fg-3">
                    {when}
                  </span>
                )}
                {here && <StateLine session={session} state={state} wash />}
                {/* under the state's word, past its mark */}
                {here && (
                  <JobTurn
                    job={job}
                    login={login || undefined}
                    state={state}
                    progress={progress}
                    className="story-elbow"
                  />
                )}
              </li>
            );
          })}
        </ol>
      </div>
    </Head>
  );
}

function OwnHead({
  session,
  state,
  actions,
  back,
}: {
  session: Session;
  state: SessionState;
  actions: ReactNode;
  back: ReactNode;
}) {
  const { t } = useTranslation();
  const windowControls = useContext(WindowControlsContext);
  const none = !session.cwd || isScratch(session.cwd);
  return (
    <Head>
      <div className="flex items-center gap-4">
        <p
          className="m-0 flex min-w-0 items-center gap-2 text-caption text-fg-2"
          title={session.cwd ?? undefined}
        >
          {back}
          <Folder
            className="h-3.5 w-3.5 shrink-0 text-fg-3"
            strokeWidth={1.5}
          />
          <span className="truncate font-mono">
            {none ? t("shoal.session.noFolder") : shortPath(session.cwd!)}
          </span>
        </p>
        <span className="flex-1" />
        <div className="flex items-center gap-1" style={NO_DRAG}>
          <span className="pe-2">
            <StateLine session={session} state={state} />
          </span>
          {actions}
          {windowControls}
        </div>
      </div>
      <h1 className="m-0 mt-1 truncate font-display text-[24px] font-normal leading-[32px]">
        {sessionTitle(session)}
      </h1>
      <p className="m-0 mt-2 flex min-w-0 items-center gap-3 text-caption text-fg-2">
        <span className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-surface pe-2.5 ps-2 font-medium text-fg-1 shadow-[inset_0_0_0_1px_var(--border-strong)]">
          <AppGlyph app={session.app as AppId} size={14} />
          {APP_DISPLAY_NAME[session.app as AppId] ?? session.app}
        </span>
        <span className="truncate">{session.title}</span>
      </p>
    </Head>
  );
}

/** Above a claimed task's terminal: its folder, and what is left of the plan it runs on */
function FileBar({ session, job }: { session: Session; job?: JobInfo }) {
  const { t } = useTranslation();
  const { quotas } = useAgentQuotasState(QUOTA_APPS);
  const window = quotaWindows(t, quotas).find((w) => w.app === session.app);
  const left = window?.line.left;
  return (
    <div className="flex h-9 shrink-0 items-center gap-3 border-b border-border pe-4 ps-4 font-mono text-caption text-fg-2">
      <span className="truncate">
        {shortPath(job?.dir ?? session.cwd ?? "")}
      </span>
      <span className="flex-1" />
      {window && Number.isFinite(left) && (
        <span className="flex shrink-0 items-center gap-2.5 text-fg-3">
          <span className="flex h-1 w-16 overflow-hidden rounded-full bg-subtle">
            <span
              className="bg-data-teal"
              style={{ width: `${100 - (left as number)}%` }}
            />
          </span>
          {window.label} {t("shoal.plans.left", { left })}
        </span>
      )}
    </div>
  );
}

/** A claimed task is watched until you take it over; the bar says which, and switches */
function Control({
  session,
  state,
}: {
  session: Session;
  state: SessionState;
}) {
  const { t } = useTranslation();
  if (!session.control || session.endedAt != null) return null;
  const taken = session.control === "taken";
  const switchTo = () =>
    void (
      taken
        ? shoalApi.terminalHandBack(session.id)
        : shoalApi.terminalTakeOver(session.id)
    ).catch((e) => toast.error(errorText(t, e)));
  return (
    <div className="flex h-11 shrink-0 items-center gap-3 border-t border-border bg-subtle pe-2.5 ps-4 text-body text-fg-2">
      <Hand className="h-4 w-4 shrink-0 text-fg-3" strokeWidth={1.5} />
      <span className="min-w-0 flex-1 truncate">
        {t(taken ? "shoal.session.taken" : "shoal.session.watching")}
      </span>
      <Button
        variant={taken || state !== "waiting" ? "neutral" : "solid"}
        size="compact"
        onClick={switchTo}
      >
        {t(taken ? "shoal.session.handBack" : "shoal.session.takeOver")}
      </Button>
    </div>
  );
}

/** What the host does for this task, each said only when it is so */
function HostBar({ session }: { session: Session }) {
  const { t } = useTranslation();
  const now = useTick(30_000);
  const budget = budgetOf(session, now);
  if (!session.recording && !session.sandbox && !budget) return null;
  const running = session.endedAt == null;
  // the recording is a file (asciicast): its path, to play it back with any player
  const copyRecording = () =>
    void shoalApi
      .terminalRecording(session.id)
      .then(async (path) => {
        if (!path) return;
        await navigator.clipboard.writeText(path);
        toast.success(t("shoal.session.recordingCopied"), {
          description: path,
        });
      })
      .catch((e) => toast.error(errorText(t, e)));
  const longer = () =>
    void shoalApi
      .terminalBudget(session.id, (budget?.total ?? 0) + 30)
      .catch((e) => toast.error(errorText(t, e)));
  return (
    <div className="flex h-8 shrink-0 items-center gap-5 border-t border-border pe-4 ps-4 text-caption text-fg-3">
      {session.recording && (
        <button
          type="button"
          onClick={copyRecording}
          className="inline-flex items-center gap-1.5 text-fg-2 hover:text-fg-1"
        >
          <span
            className={cn(
              "h-1.5 w-1.5 rounded-full",
              running ? "bg-danger" : "bg-border-strong",
            )}
          />
          {t(running ? "shoal.session.recording" : "shoal.session.recorded")}
        </button>
      )}
      {session.sandbox && <span>{t("shoal.session.sandbox")}</span>}
      {budget && (
        <span className="inline-flex items-center gap-2 tabular-nums">
          {t("shoal.session.budget", budget)}
          {running && (
            <button
              type="button"
              onClick={longer}
              className="rounded-control px-1 font-medium text-fg-2 hover:bg-subtle hover:text-fg-1"
            >
              +30
            </button>
          )}
        </span>
      )}
    </div>
  );
}
