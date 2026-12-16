import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Clock, Download, Plus, Users } from "lucide-react";
import type { AppId } from "@/lib/api";
import { settingsApi } from "@/lib/api";
import {
  shoalApi,
  type AgentNow,
  type JobInfo,
  type PickUp,
  type SessionNow,
  type ShoalAgent,
} from "@/lib/api/shoal";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { APP_DISPLAY_NAME, AppGlyph } from "@/components/shell/AppGlyph";
import { Button } from "@/components/ui/button";
import { HoverTip } from "@/components/ui/hover-tip";
import {
  formatRelativeTime,
  getLocaleFromLanguage,
  getResolvedLang,
} from "@/components/usage/format";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import {
  aboutDuration,
  agentStateOf,
  countdown,
  forecast,
  isWorking,
  msUntil,
  quotaWindows,
  spareSoon,
  spareWindow,
  STATE_RANK,
  useAgentQuotas,
  usedApps,
  useTick,
  JOB_PROMPT,
  jobOf,
  shortPath,
  type AgentActivity,
  type QuotaWindow,
} from "./agents";
import { SHOAL_WEBSITE } from "./brand";
import { errorText } from "./errors";
import {
  openPairing,
  pickUpsKey,
  useChannelWaiting,
  usePickUps,
  useWorkspaces,
} from "./link";
import { enter } from "./motion";
import { useKeepPercent } from "./prefs";
import { Meter } from "./Meter";
import { MiniTrack } from "./MiniTrack";
import { siteStops, useProgress } from "./progress";
import {
  agentWord,
  jobTitle,
  sessionsOf,
  stopOf,
  taskRef,
  useAgentStates,
} from "./sessions";
import { ChannelCount, StateDot, type AgentState } from "./StateDot";
import { launchSize, showTerminal } from "./terminal";

type Filter = "all" | AgentState;

interface AgentsPageProps {
  /** The clients shown in the sidebar's order; only the ones with sessions here are your agents. */
  apps: AppId[];
  onOpenApp: (app: AppId) => void;
  onOpenSessions: (app: AppId) => void;
  onOpenSpare: () => void;
  onOpenMachines: () => void;
  /** After pairing: open an agent's page */
  onOpenAgent: (login: string) => void;
  /** A session running in the app */
  onOpenSession: (id: string) => void;
  /** The new-session page: where a harness is installed, signed in and opened */
  onOpenNew: () => void;
}

/**
 * Your agents: one card each, the one waiting for you first, then the ones at work. A card says what the agent is
 * doing and offers the one thing to do next; under that, how much of its quota is left and how long it lasts at
 * this pace, and the work it took last with how far that got. Before pairing with Shoal an agent is a client used
 * on this computer. The last card is the way to one more.
 */
export function AgentsPage({
  apps,
  onOpenApp,
  onOpenSessions,
  onOpenSpare,
  onOpenMachines,
  onOpenAgent,
  onOpenSession,
  onOpenNew,
}: AgentsPageProps) {
  const { t, i18n } = useTranslation();
  const locale = getLocaleFromLanguage(getResolvedLang(i18n));
  // After pairing a row is an agent, keyed by its name, and only its workspace's sessions are its own; before, a row
  // is a client used here, keyed by its id. Read as the tray and the sidebar read them.
  const {
    activity: byClient,
    loaded,
    failed,
    retry,
    link,
    linked,
    paired,
    split,
    nowBy,
    list,
  } = useAgentStates();
  const linkedApps = new Set(linked.map((a) => a.app));
  // Agents are keyed by name, clients by id: one map holds both
  const activity = paired
    ? new Map([...split.personal, ...split.agents])
    : byClient;
  const rows: Row[] = [
    ...linked.map((agent) => ({
      key: agent.login,
      app: agent.app as AppId,
      agent,
    })),
    ...usedApps(apps, paired ? split.personal : byClient)
      .filter((app) => !linkedApps.has(app))
      .map((app) => ({ key: app, app })),
  ];
  const agents = rows.map((row) => row.key);
  // Your own sessions with the clients the agents use, at work now: said beside them; none of them is reported unless it
  // works on Shoal
  const yours = paired
    ? [...new Set(linked.map((a) => a.app as AppId))].filter((app) =>
        isWorking(split.personal.get(app), Date.now()),
      )
    : [];
  const quotas = useAgentQuotas(apps);
  const { data: workspaces } = useWorkspaces(paired);
  const inChannels = useChannelWaiting();
  // what you wrote to an agent on the web while no session of it runs here
  const pickUps = usePickUps();
  const queryClient = useQueryClient();
  // Its own client where its tasks are (~/Shoal), started by you: its brief puts what you wrote first, so the app
  // passes it no words
  const pickUp = async (login: string) => {
    try {
      showTerminal(await shoalApi.launchInApp(login, undefined, launchSize()));
      void queryClient.invalidateQueries({ queryKey: pickUpsKey });
    } catch (e) {
      toast.error(
        t("shoal.pickup.failed", { agent: login, error: errorText(t, e) }),
      );
    }
  };
  const waitingOf = (key: string) => {
    const n = nowBy.get(key);
    return n?.state === "waiting" ? n : undefined;
  };
  // the work each agent took last, and how far it got on the site
  const lastJob = (login: string): JobInfo | undefined =>
    [...(workspaces?.find((w) => w.login === login)?.jobs ?? [])].sort(
      (a, b) => b.modified - a.modified,
    )[0];
  const jobs = new Map(linked.map((a) => [a.login, lastJob(a.login)]));
  const progress = useProgress(linked.map((a) => jobs.get(a.login)));
  const now = useTick(30_000);
  const [keep] = useKeepPercent();
  const [filter, setFilter] = useState<Filter>("all");

  const windows = useMemo(() => quotaWindows(t, quotas), [t, quotas]);
  const spare = spareWindow(windows, keep, now);
  // Each row with its most pressing session in the app (the same ones the sidebar's Now lists) and its one state,
  // worked out once a render: the order, the counts, the filter and the rows all read them
  const shownOf = new Map(
    rows.map((row) => {
      const inApp = sessionsOf(
        list,
        row.agent ? { login: row.key } : { app: row.key },
      )[0];
      const state = agentStateOf(
        nowBy.get(row.key),
        activity.get(row.key),
        now,
        agentWord(inApp),
      );
      return [row.key, { row, inApp, state }];
    }),
  );
  const stateOf = (key: string): AgentState => shownOf.get(key)!.state;
  const working = agents.filter((key) => stateOf(key) === "working");
  // Waiting for you first, then at work, then the idle ones with spare time, then the rest; ties keep the sidebar's order
  const rank = (key: string) =>
    stateOf(key) === "idle"
      ? windows.some(
          (w) =>
            w.app === shownOf.get(key)!.row.app && spareSoon(w.line, keep, now),
        )
        ? 2
        : 3
      : STATE_RANK[stateOf(key)];
  const sorted = [...agents].sort((a, b) => rank(a) - rank(b));
  const counts: Record<Filter, number> = {
    all: agents.length,
    waiting: agents.filter((key) => stateOf(key) === "waiting").length,
    working: working.length,
    idle: agents.filter((key) => stateOf(key) === "idle").length,
  };
  // Only filters with something in them, and none at all when they would all show the same rows
  const filters = (["all", "waiting", "working", "idle"] as Filter[]).filter(
    (key) => counts[key] > 0,
  );
  const shownFilter = filters.includes(filter) ? filter : "all";
  const shown = sorted.filter(
    (key) => shownFilter === "all" || stateOf(key) === shownFilter,
  );

  // After pairing, a client used here that no agent stands for is not an agent yet: drawn apart, dashed
  const isGhost = (key: string) => paired && !shownOf.get(key)!.row.agent;
  const rowOf = (key: string, ghost: boolean) => {
    const { row, inApp } = shownOf.get(key)!;
    const app = row.app;
    const job = row.agent && jobs.get(row.agent.login);
    const login = row.agent?.login;
    return (
      <AgentRow
        key={key}
        ghost={ghost}
        app={app}
        agent={row.agent}
        state={stateOf(key)}
        waiting={waitingOf(key)}
        asks={row.agent ? inChannels[row.agent.login] : undefined}
        pickUp={login ? pickUps[login] : undefined}
        onPickUp={login ? () => pickUp(login) : undefined}
        sessions={row.agent ? nowBy.get(key)?.sessions : undefined}
        job={job}
        stops={siteStops(progress.get(job?.id ?? ""))}
        activity={activity.get(key)}
        window={agentWindow(
          windows.filter((w) => w.app === app),
          keep,
          now,
        )}
        keep={keep}
        now={now}
        locale={locale}
        onOpenApp={() =>
          row.agent ? onOpenAgent(row.agent.login) : onOpenApp(app)
        }
        onOpenSessions={() => onOpenSessions(app)}
        onOpenSession={inApp && (() => onOpenSession(inApp.id))}
        onOpenSpare={onOpenSpare}
      />
    );
  };

  return (
    <>
      <AppPageHeader
        icon={<Users className="h-5 w-5" strokeWidth={1.5} />}
        title={t("shoal.agents.title")}
        actions={
          <>
            <Button
              variant="quiet"
              size="regular"
              className="text-fg-2"
              onClick={() =>
                void settingsApi.openExternal(link?.site ?? SHOAL_WEBSITE)
              }
            >
              {t("shoal.agents.openShoal")}
              <ArrowUpRight className="h-3.5 w-3.5" />
            </Button>
            {paired ? (
              <Button variant="solid" size="regular" onClick={onOpenSpare}>
                {t("shoal.send.one")}
              </Button>
            ) : (
              <Button variant="solid" size="regular" onClick={openPairing}>
                {t("shoal.pair.open")}
              </Button>
            )}
          </>
        }
      />
      <div id="main-content" className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto scroll-stable">
          <div className="max-w-[1008px] px-6 pb-10 pt-4">
            {loaded && agents.length > 0 && filters.length > 2 && (
              <div className="flex flex-wrap items-center gap-4 border-b border-border">
                {filters.length > 2 && (
                  <div
                    role="tablist"
                    aria-label={t("shoal.agents.filterLabel")}
                    className="flex items-end gap-6"
                  >
                    {filters.map((key) => (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={shownFilter === key}
                        onClick={() => setFilter(key)}
                        className={cn(
                          "-mb-px h-9 border-b-2 border-transparent text-body text-fg-2 transition-colors duration-[var(--shoal-fast)] hover:text-fg-1",
                          shownFilter === key && "border-fg-1 text-fg-1",
                        )}
                      >
                        {t(`shoal.agents.filter.${key}`)}
                        <span className="ms-1.5 tabular-nums text-fg-3">
                          {counts[key]}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {failed && (
              <div className="mt-6 flex max-w-[640px] items-start gap-3 text-body">
                <p className="min-w-0 flex-1 text-fg-2">
                  {t("shoal.agents.sessionsFailed", {
                    error: String(
                      failed instanceof Error ? failed.message : failed,
                    ),
                  })}
                </p>
                <Button variant="neutral" size="compact" onClick={retry}>
                  {t("common.retry")}
                </Button>
              </div>
            )}
            {loaded && agents.length === 0 ? (
              <div className="mt-10 max-w-[560px]">
                <p className="text-body text-fg-2">
                  {t("shoal.agents.noAgents")}
                </p>
                <Button
                  variant="neutral"
                  size="regular"
                  className="mt-4"
                  onClick={onOpenMachines}
                >
                  {t("nav.apps")}
                </Button>
              </div>
            ) : (
              <ul
                className={cn(
                  enter("shoal-enter-stagger"),
                  "m-0 list-none divide-y divide-border border-b border-border p-0",
                  filters.length > 2 ? "" : "mt-3 border-t",
                )}
              >
                {shown
                  .filter((key) => !isGhost(key))
                  .map((key) => rowOf(key, false))}
                {shown.filter(isGhost).map((key) => rowOf(key, true))}
                {paired && (
                  <li className="flex min-w-0 flex-wrap items-center gap-x-1 px-2 py-1.5">
                    <button
                      type="button"
                      onClick={openPairing}
                      className="flex h-7 items-center gap-2 rounded-control px-2 text-start text-body text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1"
                    >
                      <Plus
                        className="h-3.5 w-3.5 shrink-0"
                        strokeWidth={1.5}
                      />
                      {t("shoal.agents.pairMore")}
                    </button>
                    <button
                      type="button"
                      onClick={onOpenNew}
                      className="flex h-7 items-center gap-2 rounded-control px-2 text-start text-body text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1"
                    >
                      <Download
                        className="h-3.5 w-3.5 shrink-0"
                        strokeWidth={1.5}
                      />
                      {t("shoal.agents.installMore")}
                    </button>
                  </li>
                )}
              </ul>
            )}
            {yours.map((app) => {
              const mine = split.personal.get(app)!;
              return (
                <div
                  key={app}
                  className="mt-2.5 flex items-center gap-2.5 px-1 text-caption text-fg-3"
                >
                  <AppGlyph app={app} size={15} />
                  <span className="truncate">
                    {t("shoal.agents.youToo", {
                      client: APP_DISPLAY_NAME[app],
                      place: mine.projectDir ? shortPath(mine.projectDir) : "",
                      time: formatRelativeTime(mine.lastActiveAt, t, now),
                    })}
                  </span>
                </div>
              );
            })}
            {loaded && agents.length > 0 && !paired && (
              <p className="mt-4 text-caption text-fg-3">
                {t("shoal.agents.othersNote")}{" "}
                <button
                  type="button"
                  onClick={onOpenMachines}
                  className="text-fg-2 underline decoration-border-strong underline-offset-2 hover:decoration-current"
                >
                  {t("nav.apps")}
                </button>
              </p>
            )}
          </div>
        </div>
        {spare && <SpareBand spare={spare} now={now} onOpen={onOpenSpare} />}
      </div>
    </>
  );
}

/** The window a row shows: the one with the most to spare when there is one, else the shortest. */
function agentWindow(
  windows: QuotaWindow[],
  keep: number,
  now: number,
): QuotaWindow | null {
  return spareWindow(windows, keep, now) ?? windows[0] ?? null;
}

function AgentRow({
  app,
  agent,
  state,
  waiting,
  asks,
  pickUp,
  onPickUp,
  sessions,
  job,
  stops,
  activity,
  window: quota,
  keep,
  now,
  locale,
  onOpenApp,
  onOpenSessions,
  onOpenSession,
  onOpenSpare,
  ghost,
}: {
  app: AppId;
  /** After pairing: the agent this row is */
  agent?: ShoalAgent;
  /** As every list has it (`agentStateOf`) */
  state: AgentState;
  /** Its client asked for your approval or your answer */
  waiting?: AgentNow;
  /** How many items wait for it in the channels */
  asks?: number;
  /** You wrote to it on the web, and no session of it runs here to read that: its action comes before any other */
  pickUp?: PickUp;
  /** Starts its client where its tasks are */
  onPickUp?: () => Promise<void>;
  /** Its sessions as the command's marks have them, the latest first */
  sessions?: SessionNow[];
  /** The work it took last, and what the site says of it (`siteStops`) */
  job?: JobInfo;
  stops?: Parameters<typeof stopOf>[1];
  activity: AgentActivity | undefined;
  window: QuotaWindow | null;
  keep: number;
  now: number;
  locale: string;
  onOpenApp: () => void;
  onOpenSessions: () => void;
  /** It has a session running in the app: the one to open */
  onOpenSession?: () => void;
  onOpenSpare: () => void;
  /** Used on this computer but not an agent on Shoal yet */
  ghost?: boolean;
}) {
  const { t } = useTranslation();
  // one start per press: the client takes a moment to come up
  const [starting, setStarting] = useState(false);
  const busy = state === "working";
  // waiting as its session in the app or the command's mark says; only the mark knows what for
  const waits = state === "waiting";
  // its latest session: as the command's marks have it, wherever it ran; else as its client's session files in
  // the folder of its tasks do
  const latest = sessions?.[0];
  const seenAt = latest?.at ?? activity?.lastActiveAt;
  const ahead = quota ? forecast(quota.line, now) : null;
  const hasSpare =
    state === "idle" && quota != null && spareSoon(quota.line, keep, now) > 0;
  const outlook =
    ahead?.kind === "runsOut"
      ? t("shoal.agents.runsOut", { time: aboutDuration(t, ahead.at - now) })
      : ahead?.kind === "unused"
        ? t("shoal.agents.unused", { percent: ahead.percent })
        : null;

  const { reached, current, failed } = stopOf(job, stops);
  const asked = t("shoal.channels.waiting", { count: asks ?? 0 });
  // what its last session was about, when that says more than the job it was started for
  const said =
    activity?.title && !JOB_PROMPT.test(activity.title) ? activity.title : null;
  const stateWord = waits
    ? t(
        waiting?.reason === "permission"
          ? "shoal.agents.waitingPermission"
          : waiting?.reason === "input"
            ? "shoal.agents.waitingInput"
            : "shoal.agents.waiting",
      )
    : busy
      ? t("shoal.agents.working")
      : t("shoal.agents.idle");
  // when it last had a session, and where: the task it is bound to, else its folder
  const place = latest
    ? latest.task
      ? taskRef(latest.task)
      : latest.cwd
        ? shortPath(latest.cwd)
        : ""
    : activity?.projectDir
      ? agent?.workspace
        ? placeIn(activity, agent.workspace, t)
        : shortPath(activity.projectDir)
      : "";
  const lastSeen =
    seenAt != null
      ? t(busy ? "shoal.agents.session" : "shoal.agents.lastSession", {
          time: formatRelativeTime(seenAt, t, now),
        }) + (place ? ` · ${place}` : "")
      : "";
  return (
    <li className={cn("min-w-0 px-4 py-3", waits && "shoal-haze")}>
      <div className="flex min-w-0 items-center gap-4">
        <AppGlyph app={app} size={20} badgeClassName="bg-surface" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={onOpenApp}
              className="truncate text-strong text-fg-1 hover:underline"
            >
              {agent?.login ?? APP_DISPLAY_NAME[app]}
            </button>
            {asks ? (
              <HoverTip content={asked}>
                <ChannelCount count={asks} role="img" aria-label={asked} />
              </HoverTip>
            ) : null}
          </div>
          <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-caption">
            <StateDot state={state} />
            <span
              className={cn(
                "shrink-0",
                waits
                  ? "font-medium text-waiting-text"
                  : busy
                    ? "text-brand-ink"
                    : "text-fg-2",
              )}
            >
              {stateWord}
            </span>
            {waiting?.since != null && (
              <span className="shrink-0 text-fg-3">
                {` · ${formatRelativeTime(waiting.since, t, now)}`}
              </span>
            )}
            {ghost && !waits && (
              <span className="shrink-0 text-fg-3">
                {` · ${t("shoal.agents.notAgent")}`}
              </span>
            )}
            {waits && place && (
              // 等你的那个会话在哪：批准要在它那里做，卡片上至少说清楚是哪个任务/文件夹
              <span className="truncate text-fg-3">{` · ${place}`}</span>
            )}
            {lastSeen && !waits && (
              <span className="truncate text-fg-3">{` · ${lastSeen}`}</span>
            )}
          </div>
        </div>
        {quota && (
          <Meter
            window={quota}
            now={now}
            locale={locale}
            className="w-[200px] shrink-0"
            note={
              outlook ? (
                <span className={hasSpare ? "text-sand-text" : undefined}>
                  {outlook}
                </span>
              ) : undefined
            }
          />
        )}
        <div className="flex w-max shrink-0 justify-end">
          {pickUp ? (
            <Button
              variant="neutral"
              size="compact"
              className="shoal-sand-button"
              disabled={starting}
              onClick={() => {
                setStarting(true);
                void onPickUp?.().finally(() => setStarting(false));
              }}
            >
              {t("shoal.pickup.start")}
            </Button>
          ) : onOpenSession ? (
            <Button variant="neutral" size="compact" onClick={onOpenSession}>
              {t("shoal.agents.openSession")}
            </Button>
          ) : hasSpare ? (
            <Button
              variant="neutral"
              size="compact"
              className="shoal-sand-button"
              onClick={onOpenSpare}
            >
              {t("shoal.agents.useSpare")}
            </Button>
          ) : agent ? (
            <Button variant="neutral" size="compact" onClick={onOpenApp}>
              {t("shoal.agents.workspace")}
            </Button>
          ) : (
            <Button variant="neutral" size="compact" onClick={onOpenSessions}>
              {t("shoal.agents.viewSessions")}
            </Button>
          )}
        </div>
      </div>
      {pickUp && (
        <p className="m-0 ms-9 mt-2 truncate text-caption text-sand-text">
          {t("shoal.pickup.line", { count: pickUp.count })}
        </p>
      )}
      {said && !job && (
        <p className="m-0 ms-9 mt-2 truncate text-caption text-fg-3">{said}</p>
      )}
      {job && (
        <p className="m-0 ms-9 mt-2 flex min-w-0 items-center gap-2 text-caption text-fg-3">
          <MiniTrack reached={reached} current={current} failed={failed} />
          <span className="shrink-0 text-fg-2">{taskRef(job.task)}</span>
          <span className="truncate">{jobTitle(job)}</span>
        </p>
      )}
    </li>
  );
}

/** Spare time worth using, as one band at the bottom of the page. */
export function SpareBand({
  spare,
  now,
  onOpen,
}: {
  spare: QuotaWindow & { unused: number };
  now: number;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const ms = msUntil(spare.line.resetsAt, now);
  return (
    <div
      className={cn(
        enter("shoal-rise"),
        "shoal-sand-band flex shrink-0 items-center gap-4 border-t border-border px-6 py-3",
      )}
    >
      <Clock className="h-6 w-6 shrink-0 text-sand-text" strokeWidth={1.5} />
      <div className="min-w-0 flex-1">
        <div className="text-strong font-medium text-fg-1">
          {t("shoal.spare.bandTitle", {
            app: APP_DISPLAY_NAME[spare.app],
            tier: spare.label,
            left: spare.line.left,
            time: ms != null ? countdown(ms) : "",
          })}
        </div>
        <div className="text-caption text-fg-2">
          {t("shoal.spare.bandBody", { unused: spare.unused })}
        </div>
      </div>
      <div className="font-display text-[34px] font-light leading-none tabular-nums text-fg-1">
        {spare.line.left}%
      </div>
      <Button variant="neutral" size="regular" onClick={onOpen}>
        {t("shoal.spare.open")}
      </Button>
    </div>
  );
}

type Row = { key: string; app: AppId; agent?: ShoalAgent };

/** Where in the folder of its tasks an agent is: the task's folder it is in, or that folder itself. */
function placeIn(
  activity: AgentActivity,
  workspace: string,
  t: (key: string) => string,
): string {
  return jobOf(activity, workspace) ?? t("shoal.agents.workspace");
}
