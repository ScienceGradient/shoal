import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  CornerDownLeft,
  Download,
  Folder,
  FolderOpen,
  Loader2,
  Plus,
  RefreshCw,
  SlidersHorizontal,
} from "lucide-react";
import type { AppId } from "@/lib/api";
import { providersApi, settingsApi } from "@/lib/api";
import { shoalApi, type ClientStatus, type ShoalAgent } from "@/lib/api/shoal";
import type { ToolInstallationReport } from "@/lib/api/settings";
import type { Provider } from "@/types";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AppGlyph } from "@/components/shell/AppGlyph";
import {
  TOOL_APP_IDS,
  toolDisplayName,
  useToolManagement,
  type ToolLifecycleAction,
  type ToolName,
  type ToolProgress,
  type ToolVersion,
} from "@/components/apps/useToolManagement";
import { ElapsedTime } from "@/components/apps/AppsPage";
import { ToolInstallRow } from "@/components/settings/ToolInstallRow";
import { ToolUpgradeConfirmDialog } from "@/components/settings/ToolUpgradeConfirmDialog";
import {
  fmtInt,
  formatRelativeTime,
  formatTokensShort,
  getLocaleFromLanguage,
  getResolvedLang,
} from "@/components/usage/format";
import { useMoneyFormat } from "@/hooks/useMoneyFormat";
import { useUsageSummaryByApp, useUsageTrends } from "@/lib/query/usage";
import { Button } from "@/components/ui/button";
import { HoverTip } from "@/components/ui/hover-tip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { copyText } from "@/lib/clipboard";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { extractErrorMessage } from "@/utils/errorUtils";
import {
  QUOTA_APPS,
  homePath,
  quotaWindows,
  useAgentQuotasState,
  useTick,
  type QuotaWindow,
} from "./agents";
import { errorText } from "./errors";
import {
  billingKey,
  expiresInDays,
  harnessGroups,
  isPairable,
  isSourced,
  planLabel,
  progressLine,
  rowStep,
  tightest,
  type RowStep,
} from "./harness";
import {
  isPaired,
  linkedAgents,
  openPairing,
  useShoalLink,
  useWorkspaces,
} from "./link";
import { Meter, WindowTable } from "./Meter";
import { KeySource } from "./KeySource";
import {
  isClaimed,
  isScratch,
  sessionJob,
  sessionTitle,
  taskRef,
  type Session,
} from "./sessions";
import { Fish } from "./SessionTile";
import {
  MAX_RECENT,
  PHONE_FLAG,
  SOURCED_CLIENTS,
  launchArgs,
  phoneReady,
  readExtraArgs,
  readPhone,
  readRecent,
  readSkipPermissions,
  sessionSources,
  skipPermissionsFlag,
  writeExtraArgs,
  writePhone,
  writeRecent,
  writeSkipPermissions,
  type Client,
} from "./start";
import { readPref, writePref } from "./prefs";
import {
  folderName,
  launchSize,
  resumable,
  showTerminal,
  useResume,
  useTerminals,
} from "./terminal";

const LAST_KEY = "shoal-workbench:new-session:app";
const RECORD_KEY = "shoal-workbench:new-session:record";
const sourceKey = (app: string) => `shoal-workbench:new-session:source:${app}`;

/** What one row of the page knows */
interface Row {
  tool: ToolName;
  app: AppId;
  name: string;
  info: ToolVersion | undefined;
  report: ToolInstallationReport | undefined;
  busy: ToolLifecycleAction | undefined;
  progress: ToolProgress | undefined;
  step: RowStep;
  /** Started with a model source of the workbench's choosing (Claude Code, Codex) */
  sourced: boolean;
  /** An agent of Shoal can be paired as it (Claude Code, Codex) */
  pairable: boolean;
  sources: Provider[];
  provider: Provider | null;
  /** The chosen source brings its own address and key: the client's sign-in is not used */
  ownKey: boolean;
  status: ClientStatus | undefined;
  windows: QuotaWindow[];
  agent: ShoalAgent | undefined;
  billing: string | null;
}

/**
 * Where a session starts. The folder it opens in is chosen in the header. On the page's one tinted band, the harness
 * Enter opens: which it is and its plan, every window of its subscription as a figure, and the one solid button
 * (open it, which starts its CLI in a terminal in the app, or sign in); its settings open under the figures. Under
 * the band, the other harnesses on this computer one row each (a click puts one on the band), what could be
 * installed folded into one line, the line a pasted key shows in, and the sessions to pick up, which stand beside
 * the rest when the window is wide.
 */
export function NewSessionPage({ onOpenApps }: { onOpenApps?: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = getLocaleFromLanguage(getResolvedLang(i18n));
  const now = useTick(30_000);
  const queryClient = useQueryClient();
  const tools = useToolManagement();

  const [recent, setRecent] = useState<string[]>(readRecent);
  const [dir, setDir] = useState<string | null>(() => readRecent()[0] ?? null);
  const [record, setRecord] = useState(() => readPref(RECORD_KEY) === "1");
  const [picked, setPicked] = useState<ToolName | null>(null);
  const [setup, setSetup] = useState(false);
  const [starting, setStarting] = useState<ToolName | null>(null);
  const [chosen, setChosen] = useState<Record<string, string | null>>(() =>
    Object.fromEntries(
      SOURCED_CLIENTS.map((app) => [app, readPref(sourceKey(app))]),
    ),
  );
  const [skip, setSkip] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(
      SOURCED_CLIENTS.map((app) => [app, readSkipPermissions(app)]),
    ),
  );
  const [extra, setExtra] = useState<Record<string, string>>(() =>
    Object.fromEntries(SOURCED_CLIENTS.map((app) => [app, readExtraArgs(app)])),
  );
  const [phone, setPhone] = useState(readPhone);

  // the harnesses the workbench starts with a source of its choosing (start.ts)
  const sourced = useQueries({
    queries: SOURCED_CLIENTS.map((app) => ({
      queryKey: ["shoal", "session-sources", app],
      queryFn: () => providersApi.getAll(app),
    })),
  });
  const sourcesOf = (app: Client) =>
    sessionSources(sourced[SOURCED_CLIENTS.indexOf(app)].data);

  const status = useQuery({
    queryKey: ["shoal", "clients", "status"],
    queryFn: shoalApi.clientStatus,
    staleTime: 30_000,
  });
  const envKeys = useQuery({
    queryKey: ["shoal", "clients", "env-keys"],
    queryFn: shoalApi.envKeys,
    staleTime: 300_000,
  });
  const { data: terminals } = useTerminals();
  const ended = (terminals ?? []).filter((x) => x.endedAt != null);
  // a sign-in runs in a terminal: when one ends, ask the clients again
  const { refetch: recheck } = status;
  useEffect(() => {
    void recheck();
  }, [ended.length, recheck]);

  const { quotas } = useAgentQuotasState(QUOTA_APPS);
  const windows = useMemo(() => quotaWindows(t, quotas), [t, quotas]);
  const { data: link } = useShoalLink();
  const agents = linkedAgents(link);
  const { data: workspaces } = useWorkspaces(isPaired(link));

  const groups = harnessGroups(
    tools.toolVersionByName,
    tools.installReports,
    tools.isLoadingTools,
  );
  const rowOf = (tool: ToolName): Row => {
    const app = TOOL_APP_IDS[tool];
    const info = tools.toolVersionByName.get(tool);
    const isSource = isSourced(tool);
    const list = isSource ? sourcesOf(tool) : [];
    const provider = list.find((p) => p.id === chosen[tool]) ?? list[0] ?? null;
    const ownKey = provider?.kind === "key";
    const clientStatus = status.data?.find((s) => s.app === tool);
    return {
      tool,
      app,
      name: toolDisplayName(tool),
      info,
      report: tools.installReports?.[tool],
      busy: tools.busyTools.get(tool),
      progress: tools.toolProgress.get(tool),
      step: rowStep({
        tool,
        info,
        loading:
          Boolean(tools.loadingTools[tool]) ||
          (tools.isLoadingTools && !tools.toolVersionByName.has(tool)),
        busy: tools.busyTools.get(tool),
        signedIn: isSource ? clientStatus?.signedIn : undefined,
        ownKey,
      }),
      sourced: isSource,
      pairable: isPairable(tool),
      sources: list,
      provider,
      ownKey,
      status: clientStatus,
      windows: windows.filter((w) => w.app === app),
      agent: agents.find((a) => a.app === app),
      billing: billingKey(tool, envKeys.data ?? [], ownKey),
    };
  };
  const installed = groups.installed.map(rowOf);
  const missing = groups.missing.map(rowOf);

  const choose = async () => {
    try {
      const picked = await settingsApi.pickDirectory(dir ?? undefined);
      if (picked) setDir(picked);
    } catch (e) {
      toast.error(extractErrorMessage(e));
    }
  };

  const open = async (row: Row) => {
    if (starting) return;
    setStarting(row.tool);
    try {
      if (row.sourced && (row.provider || row.pairable)) {
        if (!row.provider) throw new Error(t("shoal.harness.noSource"));
        const typed = (extra[row.tool] ?? "").trim();
        const byPhone = phoneReady(row.tool, row.provider, row.billing);
        const args = launchArgs(typed, byPhone && phone);
        showTerminal(
          await providersApi.openTerminalInApp(
            row.provider.id,
            row.app,
            launchSize(),
            {
              cwd: dir ?? undefined,
              skipPermissions: skip[row.tool] ?? false,
              ...(args ? { extraArgs: args } : {}),
              ...(record ? { record } : {}),
            },
          ),
        );
        writeSkipPermissions(row.app, skip[row.tool] ?? false);
        writeExtraArgs(row.app, typed);
        if (byPhone) writePhone(phone);
      } else {
        showTerminal(
          await shoalApi.openToolInApp(row.tool, launchSize(), {
            cwd: dir ?? undefined,
            record,
          }),
        );
      }
      writePref(LAST_KEY, row.tool);
      writePref(RECORD_KEY, record ? "1" : "0");
      if (dir) {
        const next = [dir, ...recent.filter((d) => d !== dir)].slice(
          0,
          MAX_RECENT,
        );
        setRecent(next);
        writeRecent(next);
      }
    } catch (e) {
      toast.error(
        t("provider.terminalOpenFailed") +
          `: ${errorText(t, extractErrorMessage(e))}`,
      );
    } finally {
      setStarting(null);
    }
  };
  const signIn = (row: Row) => {
    if (starting) return;
    setStarting(row.tool);
    void shoalApi
      .clientSignIn(row.tool, launchSize())
      .then(showTerminal)
      .catch((e) => toast.error(errorText(t, e)))
      .finally(() => setStarting(null));
  };
  const act = (row: Row) => {
    if (row.step === "open") void open(row);
    else if (row.step === "signIn") signIn(row);
    else if (row.step === "install")
      void tools.handleRunToolAction([row.tool], "install");
  };

  // the harness on the page's band, the one Enter opens: the one picked, else the one opened last if it can open,
  // else the first that can
  const last = readPref(LAST_KEY);
  const ready = (r: Row) => r.step === "open" || r.step === "signIn";
  const hero =
    installed.find((r) => r.tool === picked) ??
    installed.find((r) => r.tool === last && ready(r)) ??
    installed.find(ready) ??
    installed[0];
  const others = installed.filter((r) => r.tool !== hero?.tool);
  const actRef = useRef<() => void>(() => {});
  actRef.current = () => {
    if (hero && ready(hero)) act(hero);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey) return;
      const at = e.target as HTMLElement | null;
      if (
        at?.closest(
          "input, textarea, button, summary, [role=radio], [role=checkbox], [role=dialog], [role=menu]",
        )
      )
        return;
      e.preventDefault();
      actRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // a key added is a source of the harness it was added for: chosen there, and that harness's row opened
  const keyAdded = (id: string, client: Client) => {
    writePref(sourceKey(client), id);
    setChosen((c) => ({ ...c, [client]: id }));
    setPicked(client);
    setSetup(true);
    void queryClient.invalidateQueries({
      queryKey: ["shoal", "session-sources"],
    });
    void queryClient.invalidateQueries({ queryKey: ["providers", client] });
  };

  const keyFor = installed.map((r) => r.tool).find(isSourced);
  const earlier = (ended as Session[])
    .filter((s) => resumable(s))
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
    .slice(0, 8);
  const [resuming, resume] = useResume();

  const updatable = tools.updatableToolNames.length;
  const checking = tools.isLoadingTools;
  const dirs = [
    ...(dir && !recent.includes(dir) ? [dir] : []),
    ...recent,
  ].slice(0, 4);
  return (
    <>
      <AppPageHeader
        icon={<Plus className="h-5 w-5" strokeWidth={1.5} />}
        title={t("shoal.nav.new")}
        titleExtra={
          <FolderMenu
            dirs={dirs}
            dir={dir}
            onDir={setDir}
            onChoose={() => void choose()}
          />
        }
        actions={
          <>
            {updatable > 0 && (
              <Button
                variant="neutral"
                size="regular"
                disabled={tools.isAnyBusy}
                onClick={() =>
                  void tools.handleRunToolAction(
                    tools.updatableToolNames,
                    "update",
                  )
                }
              >
                <ArrowUpCircle className="h-3.5 w-3.5" />
                {t("settings.updateAllTools", { count: updatable })}
              </Button>
            )}
            <HoverTip
              content={t(
                checking ? "appsPage.checking" : "appsPage.checkUpdates",
              )}
            >
              <Button
                variant="quiet"
                size="icon"
                aria-label={t("appsPage.checkUpdates")}
                disabled={checking}
                onClick={() => void tools.checkForUpdates()}
              >
                <RefreshCw
                  className={cn("h-4 w-4", checking && "animate-spin")}
                />
              </Button>
            </HoverTip>
          </>
        }
      />
      <div
        id="main-content"
        className="shoal-wide min-h-0 flex-1 overflow-y-auto scroll-stable"
      >
        <div className="shoal-new px-6 pb-10 pt-4">
          <div className="min-w-0">
            {installed.length === 0 && tools.isLoadingTools ? (
              <p className="m-0 flex items-center gap-2 border-y border-border px-4 py-3 text-body text-fg-3">
                <Loader2 className="h-4 w-4 animate-spin" />
                {t("shoal.harness.looking")}
              </p>
            ) : (
              <div
                role="list"
                aria-label={t("shoal.harness.shelf")}
                className="divide-y divide-border border-b border-border"
              >
                {hero && (
                  <Hero
                    row={hero}
                    now={now}
                    locale={locale}
                    starting={starting === hero.tool}
                    onAct={() => act(hero)}
                    open={setup}
                    onToggle={() => setSetup((o) => !o)}
                  >
                    <Setup
                      row={hero}
                      onChoose={(id) => {
                        writePref(sourceKey(hero.tool), id);
                        setChosen((c) => ({ ...c, [hero.tool]: id }));
                      }}
                      record={record}
                      onRecord={setRecord}
                      skip={skip[hero.tool] ?? false}
                      onSkip={(v) => setSkip((s) => ({ ...s, [hero.tool]: v }))}
                      extra={extra[hero.tool] ?? ""}
                      onExtra={(v) =>
                        setExtra((s) => ({ ...s, [hero.tool]: v }))
                      }
                      phone={phone}
                      onPhone={setPhone}
                      onOpenApps={onOpenApps}
                    />
                  </Hero>
                )}
                {others.map((row) => (
                  <HarnessRow
                    key={row.tool}
                    row={row}
                    now={now}
                    locale={locale}
                    starting={starting === row.tool}
                    onAct={() => act(row)}
                    onPick={() => {
                      setPicked(row.tool);
                      setSetup(false);
                    }}
                  />
                ))}
                {/* what could be installed folds into one line, as on Machines & environment, and opens into rows */}
                {missing.length > 0 && (
                  <details
                    role="listitem"
                    className="group/fold"
                    open={installed.length === 0 && !tools.isLoadingTools}
                  >
                    <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 px-4 py-2 text-body text-fg-2 transition-colors hover:bg-subtle [&::-webkit-details-marker]:hidden">
                      <ChevronRight className="h-4 w-4 shrink-0 text-fg-3 transition-transform duration-[var(--shoal-fast)] group-open/fold:rotate-90" />
                      <span className="shrink-0">
                        {t("shoal.harness.moreCount", {
                          count: missing.length,
                        })}
                      </span>
                      <span
                        aria-hidden="true"
                        className="flex min-w-0 items-center gap-2.5 overflow-hidden ps-1 opacity-70 grayscale-[35%] group-open/fold:hidden"
                      >
                        {missing.map((row) => (
                          <AppGlyph key={row.tool} app={row.app} size={16} />
                        ))}
                      </span>
                    </summary>
                    <div className="divide-y divide-border border-t border-border">
                      {missing.map((row) => (
                        <div
                          key={row.tool}
                          className="flex min-h-11 items-center gap-4 py-2 pe-4 ps-11"
                        >
                          <AppGlyph
                            app={row.app}
                            size={18}
                            badgeClassName="bg-surface"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-body text-fg-1">
                              {row.name}
                            </div>
                            <div className="flex min-w-0 items-baseline gap-2 text-caption text-fg-3">
                              {row.busy ? (
                                <Progress progress={row.progress} />
                              ) : (
                                <span className="truncate">
                                  {t(`appsPage.installHint.${row.tool}`, {
                                    defaultValue: "",
                                  })}
                                </span>
                              )}
                            </div>
                          </div>
                          <Go
                            row={row}
                            starting={starting === row.tool}
                            onAct={() => act(row)}
                          />
                        </div>
                      ))}
                    </div>
                  </details>
                )}
                {/* a model source from a key: the client, its address and its key */}
                {keyFor && (
                  <div role="listitem" className="px-1.5 py-1.5">
                    <KeySource
                      app={
                        isSourced(hero?.tool ?? keyFor)
                          ? (hero?.tool as Client)
                          : keyFor
                      }
                      clients={installed.map((r) => r.tool).filter(isSourced)}
                      onAdded={keyAdded}
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          {earlier.length > 0 && (
            <section aria-label={t("shoal.session.resume")} className="min-w-0">
              <h2 className="m-0 px-4 pb-2 pt-1 font-mono text-badge font-medium tracking-[0.08em] text-fg-3">
                {t("shoal.session.resume")}
              </h2>
              <div className="divide-y divide-border border-y border-border">
                {earlier.map((s) => {
                  const job = sessionJob(s, workspaces);
                  const claimed = isClaimed(s, job);
                  const where = claimed
                    ? taskRef(job?.task)
                    : s.cwd && !isScratch(s.cwd)
                      ? folderName(s.cwd)
                      : null;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      disabled={resuming !== null}
                      onClick={() => resume(s.id)}
                      className="flex min-h-11 w-full items-center gap-4 px-4 py-2 text-start transition-colors hover:bg-subtle"
                    >
                      {claimed ? (
                        <Fish className="w-5 shrink-0 text-brand-ink" />
                      ) : (
                        <AppGlyph
                          app={s.app as AppId}
                          size={20}
                          badgeClassName="bg-surface"
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate text-body text-fg-1">
                        {sessionTitle(s, job)}
                      </span>
                      {where && (
                        <span className="min-w-0 shrink truncate font-mono text-badge text-fg-3">
                          {where}
                        </span>
                      )}
                      {resuming === s.id ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-fg-3" />
                      ) : (
                        s.endedAt && (
                          <span className="shrink-0 text-caption tabular-nums text-fg-3">
                            {formatRelativeTime(s.endedAt, t, now)}
                          </span>
                        )
                      )}
                    </button>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </div>
      <ToolUpgradeConfirmDialog
        isOpen={tools.pendingUpgrade !== null}
        plans={tools.pendingUpgrade?.plans ?? []}
        displayName={toolDisplayName}
        onConfirm={tools.handleConfirmUpgrade}
        onCancel={tools.handleCancelUpgrade}
      />
    </>
  );
}

function busyWord(
  t: (key: string) => string,
  busy: ToolLifecycleAction | undefined,
): string | null {
  return busy === "install"
    ? t("shoal.harness.installing")
    : busy === "update"
      ? t("shoal.harness.updating")
      : busy === "uninstall"
        ? t("shoal.harness.uninstalling")
        : null;
}

/** Where the sessions open: the folder used last, the recent ones, or one chosen now. In the page's header. */
function FolderMenu({
  dirs,
  dir,
  onDir,
  onChoose,
}: {
  dirs: string[];
  dir: string | null;
  onDir: (dir: string | null) => void;
  onChoose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="quiet"
          size="regular"
          aria-label={t("shoal.new.folder")}
          className="ms-1 max-w-[260px] gap-2 px-2.5 font-normal text-fg-2 hover:text-fg-1"
        >
          <Folder
            className="h-3.5 w-3.5 shrink-0 text-fg-3"
            strokeWidth={1.5}
          />
          <span className="truncate">
            {dir
              ? folderName(dir)
              : t("provider.openTerminalDialog.noDirTitle")}
          </span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-fg-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="min-w-[280px] max-w-[420px]"
      >
        <DropdownMenuItem className="text-body" onSelect={() => onDir(null)}>
          <span className="w-3.5 shrink-0" />
          <span className="flex-1">
            {t("provider.openTerminalDialog.noDirTitle")}
          </span>
          <Check
            className={cn("h-3.5 w-3.5 shrink-0", dir !== null && "invisible")}
          />
        </DropdownMenuItem>
        {dirs.map((d) => (
          <DropdownMenuItem
            key={d}
            className="text-body"
            onSelect={() => onDir(d)}
          >
            <Folder
              className="h-3.5 w-3.5 shrink-0 text-fg-3"
              strokeWidth={1.5}
            />
            <span className="shrink-0">{folderName(d)}</span>
            <span
              className="min-w-0 flex-1 truncate text-end font-mono text-badge font-normal text-fg-3"
              title={d}
            >
              {homePath(d)}
            </span>
            <Check
              className={cn("h-3.5 w-3.5 shrink-0", dir !== d && "invisible")}
            />
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem className="text-body" onSelect={onChoose}>
          <FolderOpen
            className="h-3.5 w-3.5 shrink-0 text-fg-3"
            strokeWidth={1.5}
          />
          {t("shoal.new.choose")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The harness picked, the first row of the list and the only one open: which it is and the plan it runs on, and the
 * one thing to do next (open it, which starts its CLI in a terminal in the app, or sign in; Enter does it). Under
 * them, every window of its subscription as one dense row (its past windows, this one's bar with where it is in its
 * time, how much is left, when it resets and what this pace comes to), and what it used today, hour by hour. Its
 * settings open under that. One that does not run says why and how to fix it; one being installed says how far.
 */
function Hero({
  row,
  now,
  locale,
  starting,
  onAct,
  open,
  onToggle,
  children,
}: {
  row: Row;
  now: number;
  locale: string;
  starting: boolean;
  onAct: () => void;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const signedIn = row.step === "open" && !row.ownKey;
  const plan = signedIn ? planLabel(row.status?.plan) : undefined;
  const windows = signedIn ? row.windows : [];
  return (
    <section role="listitem" aria-label={row.name} className="px-4 pb-4 pt-3">
      <div className="flex min-h-11 min-w-0 items-center gap-4">
        <AppGlyph app={row.app} size={24} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2.5">
            <h2 className="m-0 truncate font-display text-[18px] font-normal leading-6 text-fg-1">
              {row.name}
            </h2>
            {plan && <PlanMark>{plan}</PlanMark>}
          </div>
          <Note row={row} now={now} copy />
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {row.step !== "loading" && (
            <HoverTip content={t("common.settings")}>
              <Button
                variant="quiet"
                size="icon"
                aria-label={t("common.settings")}
                aria-expanded={open}
                onClick={onToggle}
                className={cn(
                  "text-fg-2",
                  open &&
                    "bg-[color-mix(in_srgb,var(--text-1)_7%,transparent)] text-fg-1",
                )}
              >
                <SlidersHorizontal className="h-4 w-4" strokeWidth={1.5} />
              </Button>
            </HoverTip>
          )}
          <Go row={row} starting={starting} onAct={onAct} main />
        </div>
      </div>
      {row.step === "open" && (
        <WindowTable
          windows={windows}
          now={now}
          locale={locale}
          className="ms-10 mt-2"
        >
          <TodayRow app={row.tool} />
        </WindowTable>
      )}
      {row.billing && row.step === "open" && (
        <p className="m-0 ms-10 mt-2 text-caption text-sand-text">
          {t("shoal.harness.billing", { name: row.billing })}
        </p>
      )}
      {open && (
        <div className="ms-10 mt-3 border-t border-border pt-3">{children}</div>
      )}
    </section>
  );
}

/**
 * What a harness used today, as a row of its window table: an hour a bar (the one now in teal, the hours still to
 * come a baseline), what it would have cost, and how many requests and tokens. Nothing when it used nothing.
 */
function TodayRow({ app }: { app: string }) {
  const { t, i18n } = useTranslation();
  const { moneyShort } = useMoneyFormat();
  const { data: byApp } = useUsageSummaryByApp({ preset: "today" });
  const { data: trend } = useUsageTrends({ preset: "today" }, { appType: app });
  const today = byApp?.find((s) => s.appType === app)?.summary;
  if (!today || today.totalRequests === 0) return null;
  const hours = Array.from({ length: 24 }, () => 0);
  for (const bucket of trend ?? []) {
    const hour = new Date(bucket.date).getHours();
    if (Number.isFinite(hour)) hours[hour] += Number(bucket.totalCost) || 0;
  }
  const peak = Math.max(...hours);
  const now = new Date().getHours();
  return (
    <div className="col-span-full grid min-h-7 grid-cols-subgrid items-center text-caption">
      <span className="truncate text-fg-2">{t("shoal.harness.today")}</span>
      <span
        aria-hidden="true"
        className="col-span-2 flex h-4 items-end gap-[2px]"
      >
        {hours.map((cost, hour) => (
          <span
            key={hour}
            className={cn(
              "flex-1 rounded-[1px]",
              hour > now
                ? "bg-border"
                : hour === now
                  ? "bg-data-teal"
                  : "bg-[color-mix(in_srgb,var(--data-teal)_42%,transparent)]",
            )}
            style={{
              height:
                hour <= now && cost > 0 && peak > 0
                  ? `${Math.max(14, (cost / peak) * 100)}%`
                  : "1px",
            }}
          />
        ))}
      </span>
      <span className="justify-self-end font-medium tabular-nums text-fg-1">
        {moneyShort(today.totalCost)}
      </span>
      <span className="truncate tabular-nums text-fg-3">
        {t("shoal.harness.todayLine", {
          requests: fmtInt(today.totalRequests),
          tokens: formatTokensShort(today.realTotalTokens, i18n.language),
        })}
      </span>
    </div>
  );
}

/**
 * Another harness on this computer, one row: which it is, what its tightest window has left, and its own button.
 * Clicking the row puts it on the band above.
 */
function HarnessRow({
  row,
  now,
  locale,
  starting,
  onAct,
  onPick,
}: {
  row: Row;
  now: number;
  locale: string;
  starting: boolean;
  onAct: () => void;
  onPick: () => void;
}) {
  const { t } = useTranslation();
  const window =
    row.step === "open" && !row.ownKey ? tightest(row.windows) : undefined;
  return (
    <div role="listitem" className="flex min-h-[52px] items-center gap-3 pe-4">
      <button
        type="button"
        onClick={onPick}
        className="flex min-w-0 flex-1 items-center gap-4 self-stretch px-4 py-2 text-start transition-colors hover:bg-subtle"
      >
        <AppGlyph app={row.app} size={20} badgeClassName="bg-surface" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-strong text-fg-1">
            {row.name}
          </span>
          <Note row={row} now={now} />
        </span>
        {row.step === "broken" ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-caption font-medium text-sand-text">
            <AlertTriangle className="h-3.5 w-3.5" />
            {t("appsPage.notRunnable")}
          </span>
        ) : window ? (
          <Meter
            window={window}
            now={now}
            locale={locale}
            className="w-[148px] shrink-0"
          />
        ) : null}
      </button>
      <Go row={row} starting={starting} onAct={onAct} />
    </div>
  );
}

/**
 * The one quiet line under a harness's name, only when there is something to say: how far an install has got, why
 * it does not run (with the command that fixes it), the source it runs on when that is not this computer's own
 * sign-in, or a sign-in about to expire.
 */
function Note({
  row,
  now,
  copy = false,
}: {
  row: Row;
  now: number;
  /** The fixing command can be copied (not inside a button) */
  copy?: boolean;
}) {
  const { t } = useTranslation();
  const busy = busyWord(t, row.busy);
  const install =
    row.report?.installs.find((i) => i.is_path_default) ??
    row.report?.installs[0];
  const error = row.step === "broken" ? row.info?.error : undefined;
  const expires =
    row.step === "open" && !row.ownKey
      ? expiresInDays(row.status?.expiresAt, now)
      : null;
  const said = busy ? (
    <>
      <span className="shrink-0">{busy}</span>
      <Progress progress={row.progress} />
    </>
  ) : error ? (
    /EACCES/.test(error) && install?.path ? (
      <FixCommand command={`chmod +x ${homePath(install.path)}`} copy={copy} />
    ) : (
      <span className="truncate" title={error}>
        {error}
      </span>
    )
  ) : row.step === "desktopOnly" ? (
    <span>{t("shoal.errors.dshTerminalUnavailable")}</span>
  ) : row.ownKey && row.provider ? (
    <span className="truncate">{row.provider.name}</span>
  ) : expires != null ? (
    <span className="truncate text-sand-text">
      {expires === 0
        ? t("shoal.harness.expired")
        : t("shoal.harness.expires", { count: expires })}
    </span>
  ) : null;
  if (!said) return null;
  return (
    <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-caption text-fg-2">
      {said}
    </span>
  );
}

/** A command that fixes a harness, set as code; copied with one click where it is not inside a button */
function FixCommand({ command, copy }: { command: string; copy: boolean }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <span className="flex min-w-0 items-center gap-1">
      <code className="min-w-0 truncate rounded-control bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] px-1.5 py-px font-mono text-badge text-fg-1">
        {command}
      </code>
      {copy && (
        <HoverTip content={t("common.copy")}>
          <button
            type="button"
            aria-label={t("common.copy")}
            onClick={() =>
              void copyText(command).then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              })
            }
            className="grid h-5 w-5 shrink-0 place-items-center rounded-control text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1"
          >
            {copied ? (
              <Check className="h-3 w-3" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
          </button>
        </HoverTip>
      )}
    </span>
  );
}

/**
 * The one thing to do next with a harness: open it, sign in, or install it. On the band it is the page's solid
 * button, the one Enter presses; in a row it is outlined.
 */
function Go({
  row,
  starting,
  onAct,
  main = false,
}: {
  row: Row;
  starting: boolean;
  onAct: () => void;
  main?: boolean;
}) {
  const { t } = useTranslation();
  if (row.step === "loading")
    return <Loader2 className="h-4 w-4 shrink-0 animate-spin text-fg-3" />;
  if (row.busy || row.step === "broken" || row.step === "desktopOnly")
    return null;
  if (row.step === "install" || row.step === "busy")
    return (
      <Button
        variant="neutral"
        size="compact"
        disabled={row.step !== "install"}
        aria-busy={row.step === "busy"}
        onClick={onAct}
      >
        {row.step === "busy" ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Download className="h-3.5 w-3.5" />
        )}
        {row.step === "busy"
          ? t("shoal.harness.installing")
          : row.info?.managed_by === "claude_desktop"
            ? t("appsPage.installStandaloneCli")
            : t("settings.toolInstall")}
      </Button>
    );
  return (
    <Button
      variant={main ? "solid" : "neutral"}
      size={main ? "lg" : "compact"}
      disabled={starting}
      aria-busy={starting}
      onClick={onAct}
      className={main ? "h-9 min-w-[92px] px-4 text-strong" : undefined}
    >
      {starting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
      {row.step === "signIn"
        ? t("shoal.harness.signIn")
        : t("shoal.harness.open")}
      {main && !starting && (
        <CornerDownLeft className="h-3.5 w-3.5 opacity-70" aria-hidden />
      )}
    </Button>
  );
}

/**
 * The settings of the harness on the band, under its figures, in two columns as far as the band is wide, each group
 * under its name: on one side what it runs on (its model sources, the one chosen marked) and where it is (its agent
 * on Shoal, its installs), on the other how it starts. Claude Code on its own sign-in
 * can also be reached from the phone (its Remote Control), which a key cannot: the switch is there only then.
 */
function Setup({
  row,
  onChoose,
  record,
  onRecord,
  skip,
  onSkip,
  extra,
  onExtra,
  phone,
  onPhone,
  onOpenApps,
}: {
  row: Row;
  onChoose: (id: string) => void;
  record: boolean;
  onRecord: (v: boolean) => void;
  skip: boolean;
  onSkip: (v: boolean) => void;
  extra: string;
  onExtra: (v: string) => void;
  phone: boolean;
  onPhone: (v: boolean) => void;
  onOpenApps?: () => void;
}) {
  const { t } = useTranslation();
  const plan = planLabel(row.status?.plan);
  const live = row.step !== "broken" && row.step !== "desktopOnly";
  return (
    <div className="shoal-setup">
      <div className="flex min-w-0 flex-col gap-4">
        {row.sourced && live && (
          <section className="min-w-0">
            <SetupHeading>{t("shoal.harness.runsOn")}</SetupHeading>
            <div role="radiogroup" aria-label={t("shoal.harness.runsOn")}>
              {row.sources.map((p) => {
                const on = p.id === row.provider?.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => onChoose(p.id)}
                    className="-mx-2 flex min-h-8 w-[calc(100%+1rem)] items-center gap-2.5 rounded-control px-2 text-start text-body transition-colors hover:bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)]"
                  >
                    <span className="truncate text-fg-1">{p.name}</span>
                    {p.kind === "own" && plan && <PlanMark>{plan}</PlanMark>}
                    <Check
                      aria-hidden="true"
                      className={cn(
                        "ms-auto h-3.5 w-3.5 shrink-0 text-fg-1",
                        !on && "invisible",
                      )}
                    />
                  </button>
                );
              })}
            </div>
          </section>
        )}
        <section className="min-w-0">
          <SetupHeading>{t("shoal.harness.here")}</SetupHeading>
          {row.pairable &&
            (row.agent ? (
              <div className="flex min-h-8 items-center gap-2 text-body text-fg-1">
                <Fish className="w-[15px] shrink-0 text-brand-ink" />
                <span className="truncate">{row.agent.login}</span>
              </div>
            ) : (
              <div className="flex min-h-8 items-center">
                <Button variant="neutral" size="compact" onClick={openPairing}>
                  {t("shoal.nav.connect")}
                </Button>
              </div>
            ))}
          {(row.report?.installs ?? []).map((inst) => (
            <div key={inst.path} className="flex min-h-8 items-center">
              <div className="min-w-0 flex-1">
                <ToolInstallRow inst={inst} />
              </div>
            </div>
          ))}
          {onOpenApps && (
            <button
              type="button"
              onClick={onOpenApps}
              className="flex min-h-8 items-center gap-0.5 text-start text-caption text-fg-2 hover:text-fg-1"
            >
              {t("nav.apps")}
              <ChevronRight className="h-3.5 w-3.5 shrink-0" />
            </button>
          )}
        </section>
      </div>
      {live && (
        <section className="min-w-0">
          <SetupHeading>{t("shoal.harness.startsWith")}</SetupHeading>
          {row.sourced && row.app !== "opencode" && (
            <label
              title={skipPermissionsFlag(row.app)}
              className="flex min-h-8 cursor-pointer items-center gap-3 text-body text-fg-1"
            >
              <span className="min-w-0 flex-1 truncate">
                {t("provider.openTerminalDialog.skipPermissions")}
              </span>
              <Switch size="sm" checked={skip} onCheckedChange={onSkip} />
            </label>
          )}
          <label className="flex min-h-8 cursor-pointer items-center gap-3 text-body text-fg-1">
            <span className="min-w-0 flex-1 truncate">
              {t("shoal.new.record")}
            </span>
            <Switch size="sm" checked={record} onCheckedChange={onRecord} />
          </label>
          {phoneReady(row.tool, row.provider, row.billing) && (
            <label
              title={`claude ${PHONE_FLAG}`}
              className="flex min-h-8 cursor-pointer items-center gap-3 text-body text-fg-1"
            >
              <span className="min-w-0 flex-1 truncate">
                {t("shoal.new.phone")}
              </span>
              <Switch size="sm" checked={phone} onCheckedChange={onPhone} />
            </label>
          )}
          {row.sourced && (
            <Input
              value={extra}
              onChange={(e) => onExtra(e.target.value)}
              placeholder={t(
                "provider.openTerminalDialog.extraArgsPlaceholder",
              )}
              aria-label={t("provider.openTerminalDialog.extraArgs")}
              className="mt-1.5 font-mono"
              spellCheck={false}
            />
          )}
        </section>
      )}
    </div>
  );
}

/** The name of one group of a harness's settings */
function SetupHeading({ children }: { children: ReactNode }) {
  return (
    <h3 className="m-0 pb-1 text-caption font-medium text-fg-3">{children}</h3>
  );
}

/** Beside what a busy harness is doing: waiting for another one, or how long it has run and the command's latest line */
function Progress({ progress }: { progress: ToolProgress | undefined }) {
  const { t } = useTranslation();
  const said = progressLine(progress);
  return (
    <>
      {progress?.stage === "running" && (
        <ElapsedTime since={progress.startedAt} />
      )}
      {said?.queued && (
        <span className="truncate">{t("appsPage.toolQueued")}</span>
      )}
      {said && !said.queued && (
        <span className="min-w-0 truncate font-mono" title={said.line}>
          {said.line}
        </span>
      )}
    </>
  );
}

/** A plan's name after a harness or a source: the brand's label type (code, spaced), no capsule */
function PlanMark({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 font-mono text-badge font-medium uppercase tracking-[0.08em] text-fg-3">
      {children}
    </span>
  );
}
