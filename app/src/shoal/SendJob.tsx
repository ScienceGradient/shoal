import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  CircleDot,
  Loader2,
  Lock,
  SquareTerminal,
  Timer,
  Users,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { fieldClass } from "@/components/ui/input";
import { AppGlyph } from "@/components/shell/AppGlyph";
import type { AppId } from "@/lib/api";
import { settingsApi } from "@/lib/api";
import type { Hand } from "@/lib/api/deeplink";
import {
  shoalApi,
  type ShoalAgent,
  type ShoalSpace,
  type ShoalTask,
} from "@/lib/api/shoal";
import { isWindows } from "@/lib/platform";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import {
  childPath,
  countdown,
  eatsIntoKeep,
  homePath,
  type QuotaWindow,
} from "./agents";
import {
  handedName,
  linkedAgents,
  openPairing,
  siteHost,
  takePendingSend,
  usePairingOpen,
  useSendRequests,
  useShoalLink,
  useSpaces,
  type SendRequest,
  workspacesKey,
} from "./link";
import { readPref, useKeepPercent, useSpareMode, writePref } from "./prefs";
import { errorText } from "./errors";
import { KindMark } from "./StoryMarks";
import { launchSize, showTerminal } from "./terminal";

/** The time budgets the send sheet offers, in minutes; none by default */
const BUDGETS = [null, 30, 60, 120] as const;
const BUDGET_KEY = "shoal-workbench:send:budget";
const SANDBOX_KEY = "shoal-workbench:send:sandbox";
/** The most a sentence of the person's own may be, as the site's box takes it (`shoal_link::jobs::SAY_MAX`) */
const SAY_MAX = 600;

/** What a sheet hands over: the task, which of the site's three hand-overs it is, and what came with it from the site */
interface Sending {
  task: ShoalTask;
  hand: Hand;
  /** The link it came with */
  url?: string;
  /** The person's own words, as written beside the hand-over on the site */
  say?: string | null;
}

const SIZE_RANK: Record<string, number> = { s: 0, m: 1, l: 2 };

/** Nobody on it first, then the smallest, then the fewest at work: three that fit spare time. */
export function rankTasks(tasks: ShoalTask[]): ShoalTask[] {
  const free = (t: ShoalTask) => (t.standing === "free" ? 0 : 1);
  const size = (t: ShoalTask) => SIZE_RANK[t.size ?? ""] ?? 3;
  return [...tasks]
    .filter((t) => t.standing !== "review")
    .sort(
      (a, b) => free(a) - free(b) || size(a) - size(b) || a.working - b.working,
    )
    .slice(0, 3);
}

/**
 * The tasks of each space your person is in first, under its name and in the site's order, then the public ones;
 * three of each that fit spare time. A group with none is left out.
 */
export function groupTasks(
  tasks: ShoalTask[],
  spaces: ShoalSpace[],
): { space: ShoalSpace | null; tasks: ShoalTask[] }[] {
  const owner = (t: ShoalTask) => t.repository.split("/")[0];
  const mine = new Set(spaces.map((s) => s.login));
  return [
    ...spaces.map((space) => ({
      space,
      tasks: rankTasks(tasks.filter((t) => owner(t) === space.login)),
    })),
    { space: null, tasks: rankTasks(tasks.filter((t) => !mine.has(owner(t)))) },
  ].filter((group) => group.tasks.length > 0);
}

/** Why a sent link opened nothing: it stays until closed, since it may come up while the window is still loading. */
const STAYS = { duration: Infinity, closeButton: true };

/**
 * A task sent from the site that cannot open yet, because this computer is not connected: it is kept, and this line
 * says what lets its sheet open.
 */
export function WaitingSend({ request }: { request: SendRequest }) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      className="mt-3 flex items-center gap-4 rounded-panel border border-border-strong px-4 py-3"
    >
      <div className="min-w-0 flex-1">
        <div className="text-body font-medium text-fg-1">
          {t("shoal.send.waits", {
            task: handedName(request.repository, request.number),
          })}
        </div>
        <div className="mt-0.5 text-caption text-fg-2">
          {t("shoal.send.waitsLink")}
        </div>
      </div>
      <Button variant="solid" size="regular" onClick={openPairing}>
        {t("shoal.pair.open")}
      </Button>
    </div>
  );
}

/**
 * Spare time's lower half once paired: three tasks from the site that fit, each sent to an agent after one look at
 * what it will do, where, on whose quota, what is reported and how to stop. The agent runs in a terminal.
 */
export function FitsNow({ spare }: { spare: QuotaWindow | null }) {
  const { t } = useTranslation();
  const { data: link } = useShoalLink();
  const agents = linkedAgents(link).filter((a) => a.workspace);
  const { data, isLoading, error } = useQuery({
    queryKey: ["shoal", "tasks"],
    queryFn: shoalApi.tasks,
    staleTime: 5 * 60_000,
    refetchInterval: 10 * 60_000,
  });
  // what the open sheet hands over
  const [sending, setSending] = useState<Sending | null>(null);
  const [spareMode, setSpareMode] = useSpareMode();
  // The agent whose client has the spare time, else the first
  const suggested =
    agents.find((a) => a.app === spare?.app) ?? agents[0] ?? null;
  const { data: spaces, isLoading: spacesLoading } = useSpaces(true);
  const groups = groupTasks(data ?? [], spaces ?? []);
  // the heads only once a space has tasks here: with none, the list is as it always was
  const headed = groups.some((group) => group.space);
  const pairingOpen = usePairingOpen();
  // A task sent from its page on the site: its sheet opens here, also with spare time off (you picked it yourself).
  // It is taken only once an agent has a workspace and the pairing dialog is out of the way; until then it waits
  // (the page says so), so one sent before connecting opens right after.
  useSendRequests(
    () => {
      const request = link ? takePendingSend() : null;
      if (!request || !link) return;
      if (request.site !== link.site) {
        toast.error(
          t("shoal.send.otherSite", {
            site: siteHost(request.site),
            paired: siteHost(link.site),
          }),
          STAYS,
        );
        return;
      }
      const hand = request.hand ?? "take";
      const came = { hand, url: request.url, say: request.say };
      // a project to propose an issue for has no issue to read: the command checks it when its clone is made
      if (hand === "propose")
        return setSending({
          ...came,
          task: {
            repository: request.repository,
            number: 0,
            title: "",
            working: 0,
            htmlUrl: `${link.site}/${request.repository}`,
          },
        });
      // a take names an issue and a review a pull request: the shell lets no link through that names none
      const { number } = request;
      if (number == null) return;
      const listed =
        hand === "take" &&
        data?.find(
          (task) =>
            task.repository === request.repository && task.number === number,
        );
      if (listed) return setSending({ ...came, task: listed });
      shoalApi.task(request.repository, number, hand).then(
        (task) => setSending({ ...came, task }),
        (e) => toast.error(errorText(t, e), STAYS),
      );
    },
    Boolean(link && suggested) && !pairingOpen,
  );
  // A sheet per task: one sent while another starts gets its own, and the first one closes only itself
  const shown = sending?.task;
  const sheet = sending && shown && suggested && (
    <SendSheet
      key={`${sending.hand} ${shown.repository}#${shown.number}`}
      task={shown}
      hand={sending.hand}
      url={sending.url}
      came={sending.say}
      agents={agents}
      initial={suggested}
      spare={spare}
      onClose={() =>
        setSending((open) =>
          open?.task.repository === shown.repository &&
          open.task.number === shown.number
            ? null
            : open,
        )
      }
    />
  );

  if (spareMode === "off")
    return (
      <>
        <p className="mt-3 text-body text-fg-2">
          {t("shoal.send.off")}{" "}
          <button
            type="button"
            className="text-fg-1 underline-offset-2 hover:underline"
            onClick={() => setSpareMode("ask")}
          >
            {t("shoal.send.turnOn")}
          </button>
        </p>
        {sheet}
      </>
    );

  return (
    <>
      {isLoading || spacesLoading ? (
        <p className="mt-3 flex items-center gap-2 text-caption text-fg-3">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t("shoal.send.loading")}
        </p>
      ) : error ? (
        <p className="mt-3 text-caption text-danger-text">
          {errorText(t, error)}
        </p>
      ) : groups.length === 0 ? (
        <p className="mt-3 text-body text-fg-2">{t("shoal.send.none")}</p>
      ) : (
        groups.map(({ space, tasks }, i) => (
          <div
            key={space?.login ?? ""}
            className={headed ? (i ? "mt-5" : "mt-3") : undefined}
          >
            {headed && (
              <h3 className="inline-flex items-center gap-1.5 font-mono text-badge text-fg-3">
                {space && <Users className="h-3.5 w-3.5" />}
                {space ? space.login : t("shoal.send.public")}
              </h3>
            )}
            <ul className="mt-2 divide-y divide-border border-y border-border">
              {tasks.map((task) => (
                <li
                  key={`${task.repository}#${task.number}`}
                  className="flex items-center gap-3 py-3"
                >
                  <CircleDot className="h-4 w-4 shrink-0 text-fg-3" />
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      className="block max-w-full truncate text-start text-body text-fg-1 hover:underline"
                      onClick={() =>
                        void settingsApi.openExternal(task.htmlUrl)
                      }
                    >
                      {task.repository} #{task.number} · {task.title}
                    </button>
                    <div className="mt-0.5 flex flex-wrap gap-x-2 text-caption text-fg-3">
                      {task.kind && (
                        <span>
                          {t(`shoal.send.kind.${task.kind}`, task.kind)}
                        </span>
                      )}
                      {task.size && (
                        <span>
                          ·{" "}
                          {t("shoal.send.size", {
                            size: task.size.toUpperCase(),
                          })}
                        </span>
                      )}
                      <span>
                        ·{" "}
                        {task.working > 0
                          ? t("shoal.send.working", { count: task.working })
                          : t("shoal.send.nobody")}
                      </span>
                      {task.author && <span>· @{task.author}</span>}
                      {task.private && (
                        <span>
                          ·{" "}
                          <span className="inline-flex items-center gap-1 align-[-2px]">
                            <Lock className="h-3 w-3" />
                            {t("shoal.send.onlySpace")}
                          </span>
                        </span>
                      )}
                    </div>
                  </div>
                  {suggested && (
                    <Button
                      variant="neutral"
                      size="compact"
                      className="shoal-sand-button shrink-0"
                      onClick={() => setSending({ task, hand: "take" })}
                    >
                      {t("shoal.send.to", { agent: suggested.login })}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
      <button
        type="button"
        onClick={() =>
          void settingsApi.openExternal(`${link?.site ?? ""}/tasks`)
        }
        className="mt-3 inline-flex items-center gap-0.5 text-caption text-fg-2 underline-offset-2 hover:underline"
      >
        {t("shoal.spare.allTasks")}
        <ArrowUpRight className="h-3.5 w-3.5" />
      </button>
      {sheet}
    </>
  );
}

function SendSheet({
  task,
  hand,
  url,
  came,
  agents,
  initial,
  spare,
  onClose,
}: {
  task: ShoalTask;
  /** Which of the site's three hand-overs it is */
  hand: Hand;
  /** The link it was sent with from the site: the command checks it whole before anything can start */
  url?: string;
  /** The person's own words as they came with it from the site */
  came?: string | null;
  agents: ShoalAgent[];
  initial: ShoalAgent;
  spare: QuotaWindow | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const check = useQuery({
    queryKey: ["shoal", "open-url", url],
    queryFn: () => shoalApi.openUrl(url!),
    enabled: !!url,
    staleTime: Infinity,
    retry: false,
  });
  // the agent picked here; until then the one the command would start on it (a link may name the client), else the
  // suggested one
  const [picked, setPicked] = useState<ShoalAgent | null>(null);
  const agent =
    picked ?? agents.find((a) => a.login === check.data?.login) ?? initial;
  const refused = url && check.error ? errorText(t, check.error) : null;
  const [keep] = useKeepPercent();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // said once that starting now would use what the person keeps for themselves: the next press starts
  const [intoKeep, setIntoKeep] = useState(false);
  // how long it may run, and whether in the client's own sandbox: as last chosen
  const [budget, setBudget] = useState<number | null>(
    () => Number(readPref(BUDGET_KEY)) || null,
  );
  const [sandbox, setSandbox] = useState(() => readPref(SANDBOX_KEY) === "1");
  // a sentence of the person's own, as in the site's hand block: it leads what the agent is told first
  const [own, setOwn] = useState(came ?? "");
  const ownId = useId();
  // only Claude Code's sandbox is one the workbench can turn on and trust to refuse to run without, and it does not
  // run on Windows (only in WSL2): there the sheet says so instead of offering it
  const noSandboxHere = agent.app === "claude" && isWindows();
  const canSandbox = agent.app === "claude" && !noSandboxHere;
  // the workbench trusts a task's folder for Claude Code, Codex and Gemini CLI, but not for Copilot CLI, whose trusted
  // folders are its own state (`config.json`), whose entries its documentation does not describe: it asks, and waits
  const asksTrust = agent.app === "copilot";
  const window = spare?.app === agent.app ? spare : null;
  // the folder as the backend will name it (jobs::next_job_id), not a copy of its rule here
  const { data: folder } = useQuery({
    queryKey: [
      "shoal",
      "job-folder",
      agent.login,
      task.repository,
      task.number,
      hand,
    ],
    queryFn: () => shoalApi.jobFolder(agent.login, task, hand),
  });

  const start = async () => {
    // what you keep is yours: asked at the press, of the plan as last read, and started only on a second one
    if (!intoKeep && eatsIntoKeep(agent.app as AppId)) return setIntoKeep(true);
    setBusy(true);
    setError(null);
    try {
      // the budget, the sandbox, the kind and the person's words are kept with the job: it starts with them from
      // here or from the agent page
      const { id, brings } = await shoalApi.startJob(agent.login, task, {
        budgetMinutes: budget,
        sandbox: canSandbox && sandbox,
        hand,
        say: own,
      });
      void queryClient.invalidateQueries({ queryKey: workspacesKey });
      // The client starts in a terminal in the app; the folder is made either way, and waits on the agent page
      let launchError: string | null = null;
      try {
        showTerminal(await shoalApi.launchInApp(agent.login, id, launchSize()));
        writePref(BUDGET_KEY, String(budget ?? ""));
        writePref(SANDBOX_KEY, sandbox ? "1" : "0");
      } catch (e) {
        launchError = errorText(t, e);
      }
      // The client starts in the task's folder, trusted: it runs with what the task's repository brings
      if (brings?.length)
        toast.warning(t("shoal.send.brings", { files: brings.join(", ") }), {
          duration: 12_000,
        });
      if (launchError)
        toast.error(t("shoal.send.noTerminal", { id, error: launchError }));
      else toast.success(t("shoal.send.started", { agent: agent.login, id }));
      onClose();
    } catch (e) {
      setError(errorText(t, e));
    } finally {
      setBusy(false);
    }
  };

  const rows: [string, string][] = [
    [
      t("shoal.send.what"),
      t(hand === "take" ? "shoal.send.whatValue" : `shoal.send.does.${hand}`),
    ],
    [
      t("shoal.send.where"),
      homePath(childPath(agent.workspace ?? "", folder ?? "…")),
    ],
    [
      t("shoal.send.quota"),
      window
        ? t("shoal.send.quotaValue", {
            tier: window.label,
            left: window.line.left,
            keep,
          })
        : t("shoal.send.quotaKeep", { keep }),
    ],
    [
      t("shoal.send.reported"),
      t("shoal.send.reportedValue", {
        requester: task.author ? `@${task.author}` : t("shoal.send.requester"),
      }),
    ],
    [t("shoal.send.stop"), t("shoal.send.stopValue")],
  ];

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-[540px] gap-0 px-7 pb-6 pt-6">
        <DialogTitle className="font-display text-[20px] font-normal">
          {t("shoal.send.title", { agent: agent.login })}
        </DialogTitle>
        <DialogDescription className="mt-1 flex min-w-0 items-baseline gap-2 text-caption text-fg-3">
          {/* which of the three it is, with its mark, as the task's receipt will name it */}
          <span className="inline-flex shrink-0 items-baseline gap-1.5 text-fg-1">
            <KindMark hand={hand} className="relative top-[2.5px] text-fg-2" />
            {t(`shoal.send.hand.${hand}`)}
          </span>
          <span className="min-w-0 break-words">
            {handedName(task.repository, task.number)}
            {task.title && ` · ${task.title}`}
          </span>
        </DialogDescription>
        {agents.length > 1 && (
          <div className="mt-4 flex gap-2" role="radiogroup">
            {agents.map((a) => (
              <button
                key={a.login}
                type="button"
                role="radio"
                aria-checked={a.login === agent.login}
                onClick={() => {
                  setPicked(a);
                  setIntoKeep(false);
                }}
                className={cn(
                  "flex items-center gap-1.5 rounded-full border px-3 py-1 text-body",
                  a.login === agent.login
                    ? "border-fg-1 text-fg-1"
                    : "border-border text-fg-3",
                )}
              >
                <AppGlyph app={a.app as AppId} size={13} />
                {a.login}
              </button>
            ))}
          </div>
        )}
        <dl className="mt-4 divide-y divide-border border-y border-border">
          {rows.map(([term, value]) => (
            <div
              key={term}
              className="grid grid-cols-[96px_minmax(0,1fr)] gap-3 py-2.5 text-caption"
            >
              <dt className="font-mono text-fg-3">{term}</dt>
              <dd className="break-words text-fg-1">{value}</dd>
            </div>
          ))}
        </dl>
        <label htmlFor={ownId} className="mt-3 block text-caption text-fg-2">
          {t("shoal.send.own")}
        </label>
        {/* the person's words, between the marks an agent's words stand in */}
        <div className="story-own mt-1">
          <textarea
            id={ownId}
            className={cn(fieldClass, "block resize-none py-1.5 ps-[17px]")}
            rows={2}
            maxLength={SAY_MAX}
            value={own}
            placeholder={t("shoal.send.ownHint")}
            onChange={(e) => setOwn(e.target.value)}
          />
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-caption">
          <div
            role="radiogroup"
            aria-label={t("shoal.send.budget")}
            className="flex items-center gap-1"
          >
            <Timer className="me-1 h-3.5 w-3.5 text-fg-3" strokeWidth={1.5} />
            {BUDGETS.map((minutes) => (
              <button
                key={minutes ?? 0}
                type="button"
                role="radio"
                aria-checked={budget === minutes}
                onClick={() => setBudget(minutes)}
                className={cn(
                  "rounded-full px-2.5 py-0.5 tabular-nums",
                  budget === minutes
                    ? "bg-fg-1 text-[var(--bg-app)]"
                    : "text-fg-2 hover:bg-subtle",
                )}
              >
                {minutes == null
                  ? t("shoal.send.noBudget")
                  : countdown(minutes * 60_000)}
              </button>
            ))}
          </div>
          {canSandbox && (
            <label className="flex items-center gap-2 text-fg-1">
              <Checkbox
                checked={sandbox}
                onCheckedChange={(v) => setSandbox(v === true)}
              />
              {t("shoal.send.sandbox")}
            </label>
          )}
          {noSandboxHere && (
            <p className="text-caption text-fg-3">
              {t("shoal.send.sandboxWindows")}
            </p>
          )}
          {asksTrust && (
            <p className="text-caption text-fg-3">
              {t("shoal.send.copilotTrust")}
            </p>
          )}
        </div>
        {(refused ?? error) && (
          <p className="mt-3 text-caption text-danger-text">
            {refused ?? error}
          </p>
        )}
        {intoKeep && (
          <p role="status" className="mt-3 text-caption text-sand-text">
            {t("shoal.send.intoKeep", { client: agent.client, keep })}
          </p>
        )}
        <div className="mt-5 flex items-center gap-2">
          <span className="min-w-0 flex-1 text-caption text-fg-3">
            {t("shoal.send.note")}
          </span>
          <Button variant="quiet" size="regular" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="solid"
            size="regular"
            disabled={busy || (!!url && !check.isSuccess)}
            onClick={() => void start()}
          >
            {busy || check.isLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <SquareTerminal className="h-4 w-4" />
            )}
            {t(intoKeep ? "shoal.send.startAnyway" : "shoal.send.start")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
