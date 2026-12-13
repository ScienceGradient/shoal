import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowUpRight,
  ChevronRight,
  FolderOpen,
  SquareTerminal,
} from "lucide-react";
import type { AppId } from "@/lib/api";
import { settingsApi } from "@/lib/api";
import { shoalApi, type JobInfo } from "@/lib/api/shoal";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AppGlyph } from "@/components/shell/AppGlyph";
import { Button } from "@/components/ui/button";
import {
  formatRelativeTime,
  getLocaleFromLanguage,
  getResolvedLang,
} from "@/components/usage/format";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import {
  agentStateLabel,
  homePath,
  quotaWindows,
  runningJobs,
  useAgentQuotas,
  useTick,
} from "./agents";
import {
  agentsNowByLogin,
  currentAgent,
  isPaired,
  linkedAgents,
  profileUrl,
  useAgentsNow,
  useChannels,
  useShoalLink,
  useWorkspaces,
} from "./link";
import { enter } from "./motion";
import { errorText } from "./errors";
import { Meter } from "./Meter";
import { useSelectedAgent } from "./prefs";
import { MiniTrack } from "./MiniTrack";
import { siteStops, useProgress } from "./progress";
import { stopOf } from "./sessions";
import { StateDot } from "./StateDot";
import { useSaid } from "./story";
import { JobTurn, Receipt } from "./TaskStory";
import { launchSize, showTerminal } from "./terminal";

/**
 * The site is asked about the newest jobs only (their lines, and how far each got, for whose turn it is); the
 * marks on this computer answer for every job
 */
const FROM_SITE = 12;

/**
 * One agent's page: its jobs on the left, each the clone of a task in a folder of its own under ~/Shoal (a project
 * handed over to propose an issue for among them), how far it got, whose turn it is once it stopped, the last
 * thing the agent said of it and, once it stopped or delivered, its receipt (a job of the earlier app's workspace
 * is listed, and is not started from here); on the right the folder, the first lines of an earlier workspace's
 * memory and when it last pushed, and the quota it shares with you.
 */
export function AgentPage({ onOpenSpare }: { onOpenSpare: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = getLocaleFromLanguage(getResolvedLang(i18n));
  const { data: link } = useShoalLink();
  const chat = useChannels();
  const paired = isPaired(link);
  const agents = linkedAgents(link);
  const selected = useSelectedAgent();
  const agent = currentAgent(selected, agents);
  const { data: workspaces } = useWorkspaces(paired);
  const place = workspaces?.find((w) => w.login === agent?.login);
  const { data: agentsNow } = useAgentsNow(Boolean(agent));
  const marks = useMemo(() => agentsNowByLogin(agentsNow), [agentsNow]);
  const now = useTick(30_000);
  const app = agent?.app as AppId | undefined;
  const quotas = useAgentQuotas(app ? [app] : []);
  const windows = useMemo(() => quotaWindows(t, quotas), [t, quotas]);
  const said = useSaid(place?.jobs ?? [], agent?.login, FROM_SITE);
  const progress = useProgress((place?.jobs ?? []).slice(0, FROM_SITE));
  // the job whose receipt is open under its row, one at a time
  const [receipt, setReceipt] = useState<string | null>(null);

  if (!agent || !app) {
    return (
      <div className="px-6 py-10 text-body text-fg-2">
        {t("shoal.agent.none")}
      </div>
    );
  }
  const jobs = place?.jobs ?? [];
  // every job a session is on now, waiting for you included, as the command's marks say: none of them may be started
  // a second time
  const running = runningJobs(
    marks.get(agent.login)?.sessions,
    agent.workspace ?? "",
    now,
  );
  const launch = (job?: string) =>
    void shoalApi
      .launchInApp(agent.login, job, launchSize())
      .then(showTerminal)
      .catch((e) =>
        toast.error(t("shoal.agent.launchFailed", { error: errorText(t, e) })),
      );
  // a task's clone sits in the folder of the tasks itself; a job of the earlier app's workspace does not, and the
  // command does not start it
  const earlier = (job: JobInfo) =>
    job.dir != null && job.dir.replace(/[\\/][^\\/]+$/, "") !== place?.dir;

  return (
    <>
      <AppPageHeader
        icon={<AppGlyph app={app} size={20} />}
        title={agent.login}
        subtitle={`${agent.client} · ${t("shoal.agent.on", { device: link?.device ?? "" })}`}
        actions={
          <>
            <Button
              variant="quiet"
              size="regular"
              className="text-fg-2"
              onClick={() =>
                void settingsApi.openExternal(
                  profileUrl(link?.site ?? "", chat, agent.login),
                )
              }
            >
              {t("shoal.agent.onWeb")}
              <ArrowUpRight className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="quiet"
              size="regular"
              onClick={() =>
                void shoalApi
                  .openWorkspace(agent.login)
                  .catch((e) => toast.error(errorText(t, e)))
              }
              disabled={!agent.workspace}
            >
              <FolderOpen className="h-4 w-4" />
              {t("shoal.agent.openWorkspace")}
            </Button>
            <Button
              variant="solid"
              size="regular"
              onClick={() => launch()}
              disabled={!agent.workspace}
            >
              <SquareTerminal className="h-4 w-4" />
              {t("shoal.agent.launch")}
            </Button>
          </>
        }
      />
      <div
        id="main-content"
        className="min-h-0 flex-1 overflow-y-auto scroll-stable"
      >
        <div
          className={cn(
            enter("shoal-enter-stagger"),
            "grid max-w-[1480px] grid-cols-1 gap-8 px-6 pb-10 pt-4 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]",
          )}
        >
          <section>
            <h2 className="font-mono text-badge text-fg-3">
              {t("shoal.agent.jobs")}
            </h2>
            {jobs.length === 0 ? (
              <div className="mt-3 border-y border-border py-5 text-body text-fg-2">
                {t("shoal.agent.noJobs")}{" "}
                <button
                  type="button"
                  className="text-fg-1 underline decoration-border-strong underline-offset-2 hover:decoration-current"
                  onClick={onOpenSpare}
                >
                  {t("nav.idle")}
                </button>
              </div>
            ) : (
              <ul className="mt-2 divide-y divide-border border-y border-border">
                {jobs.map((job) => {
                  const active = running.get(job.id);
                  const lines = said.get(job.id) ?? [];
                  const open = receipt === job.id;
                  // how far it got, where it has stops of its own: a review and a proposal deliver none
                  const stops =
                    job.hand === "review" || job.hand === "propose"
                      ? null
                      : stopOf(job, siteStops(progress.get(job.id)));
                  // a task's clone that stopped, or delivered: what it came to can be read
                  const receipted =
                    !earlier(job) &&
                    job.task != null &&
                    (Boolean(job.pushed) || !active);
                  return (
                    <li key={job.id} className="py-3">
                      <div className="flex items-center gap-3">
                        <StateDot state={active?.state ?? "idle"} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-body text-fg-1">
                            {job.title}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-caption text-fg-3">
                            <span className="font-mono">{job.id}</span>
                            {job.branch && <span>· {job.branch}</span>}
                            {/* a project to propose an issue for has nothing to push */}
                            {job.hand !== "propose" && (
                              <span>
                                ·{" "}
                                {job.pushed
                                  ? t("shoal.agent.pushed")
                                  : t("shoal.agent.notPushed")}
                              </span>
                            )}
                            <span>
                              ·{" "}
                              {formatRelativeTime(job.modified * 1000, t, now)}
                            </span>
                            {job.url && (
                              <button
                                type="button"
                                className="text-fg-2 hover:text-fg-1"
                                onClick={() =>
                                  void settingsApi.openExternal(job.url!)
                                }
                              >
                                · {job.task ?? t("shoal.agent.task")} ↗
                              </button>
                            )}
                          </div>
                          {/* the last thing it said of the job (the open receipt holds it instead), and its receipt */}
                          {(lines[0] || receipted) && (
                            <div className="mt-1 flex min-w-0 items-baseline gap-2 text-caption">
                              {lines[0] && !open && (
                                <>
                                  <span
                                    className="story-voice truncate text-fg-2"
                                    title={lines[0].text}
                                  >
                                    {lines[0].text}
                                  </span>
                                  {lines[0].at > 0 && (
                                    <span className="shrink-0 text-fg-3">
                                      {formatRelativeTime(lines[0].at, t, now)}
                                    </span>
                                  )}
                                </>
                              )}
                              {receipted && (
                                <button
                                  type="button"
                                  aria-expanded={open}
                                  onClick={() =>
                                    setReceipt(open ? null : job.id)
                                  }
                                  className="inline-flex shrink-0 items-center gap-0.5 self-center rounded-control text-fg-2 transition-colors hover:text-fg-1"
                                >
                                  {/* its track leads into its receipt */}
                                  {stops && (
                                    <span className="me-1.5 inline-flex">
                                      <MiniTrack {...stops} />
                                    </span>
                                  )}
                                  {t("shoal.story.receipt.open")}
                                  <ChevronRight
                                    aria-hidden="true"
                                    className={cn(
                                      "h-3 w-3 text-fg-3 transition-transform duration-[var(--shoal-fast)]",
                                      open && "rotate-90",
                                    )}
                                  />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                        {earlier(job) ? (
                          <span className="text-caption text-fg-3">
                            {t("shoal.agent.earlier")}
                          </span>
                        ) : active ? (
                          // Its session is open in a terminal: a second one would edit the same branch
                          <span
                            className={cn(
                              "text-caption",
                              active.state === "waiting"
                                ? "font-medium text-waiting-text"
                                : "text-success-text",
                            )}
                          >
                            {agentStateLabel(t, active.state, active.reason)}
                          </span>
                        ) : (
                          <>
                            {/* a job at work says so itself; one that stopped, whose turn it is */}
                            <JobTurn
                              job={job}
                              login={agent.login}
                              state="ended"
                              progress={progress.get(job.id)}
                            />
                            <Button
                              variant="neutral"
                              size="compact"
                              onClick={() => launch(job.id)}
                            >
                              {t("shoal.agent.resume")}
                            </Button>
                          </>
                        )}
                      </div>
                      {open && (
                        <Receipt
                          job={job}
                          login={agent.login}
                          lines={lines}
                          state={active?.state ?? "ended"}
                          className="ms-5 mt-3 border-b-0"
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="space-y-3">
            <h2 className="font-mono text-badge text-fg-3">
              {t("shoal.agent.workspace")}
            </h2>
            <div className="rounded-panel border border-border px-4 py-3 text-caption text-fg-2">
              <div className="flex justify-between gap-3 py-0.5">
                <span>{t("shoal.agent.where")}</span>
                <span className="truncate font-mono text-fg-1">
                  {agent.workspace
                    ? homePath(agent.workspace)
                    : t("shoal.agent.noWorkspace")}
                </span>
              </div>
              {place?.memory && (
                <>
                  <div className="flex justify-between gap-3 py-0.5">
                    <span>{t("shoal.agent.memory")}</span>
                    <span>
                      {t("shoal.agent.memoryLine", {
                        size: `${(place.memory.bytes / 1024).toFixed(1)} KB`,
                        time: place.memory.pushedAt
                          ? formatRelativeTime(
                              place.memory.pushedAt * 1000,
                              t,
                              now,
                            )
                          : t("shoal.agent.never"),
                      })}
                    </span>
                  </div>
                  <pre className="mt-2 whitespace-pre-wrap font-mono text-[11.5px] leading-5 text-fg-2">
                    {place.memory.head.join("\n")}
                  </pre>
                </>
              )}
            </div>
            {windows.length > 0 && (
              <div className="flex flex-col gap-4 rounded-panel border border-border px-4 py-3.5">
                {windows.map((w) => (
                  <Meter
                    key={w.line.key}
                    window={w}
                    now={now}
                    locale={locale}
                  />
                ))}
                <p className="m-0 text-caption text-fg-3">
                  {t("shoal.agent.shared")}
                </p>
              </div>
            )}
          </section>
        </div>
      </div>
    </>
  );
}
