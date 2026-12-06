// Several agents on this computer (Local MAS): one project, a few routes at once, judged here. The backend is
// crates/shoal-mas/src/local_mas.rs.
//
// A project is one page: above, how it stands in git now (the branch graph, a line for each route, each agent
// marked on its own line); below, the sessions of those routes: what each is doing, for how long, and whether it
// can be interrupted. Pressing a line opens its session's terminal.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronLeft,
  FlaskConical,
  Loader2,
  Plus,
  RefreshCw,
  Square,
  X,
} from "lucide-react";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { toast } from "@/lib/toast";
import {
  NODE_PROGRESS,
  shoalApi,
  type NodeProgress,
  type TerminalInfo,
  type TerminalSize,
} from "@/lib/api/shoal";
import { errorText } from "./errors";
import { ShiftCrumb, ShiftIcon } from "./ShiftParts";
import { StateDot, type AgentState } from "./StateDot";
import { launchSize, useTerminals } from "./terminal";

/** 本地 MAS 的一个课题（crates/shoal-mas/src/local_mas.rs） */
export interface LocalProject {
  id: string;
  dir: string;
  title: string;
  /** 问题陈述，从 README.md 的 What I need 读到 */
  need?: string;
  /** Its repository on the local forge, `<person>/<id>`; none for a project made before the forge */
  forge?: string | null;
  /** 调度器的策略；没有就是人自己一条条起 */
  plan?: LocalPlan | null;
  /** 这一次运行的状态 */
  run?: LocalRun | null;
  done: string[];
  verify: string;
  metric?: { name: string; better: "higher" | "lower" } | null;
  check: string;
  routes: LocalRoute[];
  /** The check scripts on its routes that the person has not confirmed: nothing runs them until they do */
  unconfirmed?: LocalCheck[];
}

/** A route's check script as it is on disk, shown to the person before they confirm it */
export interface LocalCheck {
  /** The route whose worktree holds it */
  route: string;
  path: string;
  sha256: string;
  /** Its first lines */
  head: string;
}

/** 一条路线：一个分支、一个 worktree、一个 session */
export interface LocalRoute {
  name: string;
  branch: string;
  dir: string;
  /** 这条路线被要求做什么（写进 BRIEF.md 的那句话） */
  role?: string;
  /** 它从哪条分支分出来（`main` 或另一条路线的分支） */
  from?: string | null;
  verdict?: {
    ok: boolean;
    said: string;
    score: number | null;
    at: number;
  } | null;
}

/** 一条路线此刻在 git 里的样子（LocalRouteNow in crates/shoal-mas/src/local_mas.rs） */
export interface LocalRouteNow {
  name: string;
  branch: string;
  commits: number;
  /** 这条路线从哪条路线分出来；null 表示从 main 分出来 */
  from?: string | null;
  /** 树里第几层，main 是 0 */
  depth: number;
  dirty: boolean;
  last?: string | null;
  lastAt?: number | null;
  /** Commits behind what it grew from */
  behind?: number;
  /** Who made it on the forge: an agent's login, or the person's */
  by?: string | null;
  /** Its checks' combined state on the forge: success, failure, pending */
  status?: string | null;
  /** What its last check said */
  said?: string | null;
  /** The issue it works on */
  issue?: number | null;
  /** Dropped by the scheduler: kept in the record, not drawn */
  dropped?: boolean;
  /** An audit route's independent check of this one */
  audit?: { ok: boolean; said: string } | null;
}

/** 调度器的模式：新路线从哪分出来 */
/** 队形（crates/shoal-mas/src/schedule.rs 的 Mode） */
export type PlanMode = "spread" | "race" | "relay" | "pair" | "split";

/** 人写下的策略（crates/shoal-mas/src/schedule.rs）：调度器只做这里写的几件事 */
export interface LocalPlan {
  mode: PlanMode;
  /** 最多同时跑几个会话 */
  parallel: number;
  /** 最多开几条路线 */
  rounds: number;
  /** 所有会话加起来最多跑多少分钟 */
  minutes: number;
  /** 试运行：停在这里等人 */
  target?: number | null;
  /** 默认让哪个客户端跑（`clients` 空的时候） */
  client: string;
  /** 客户端轮流用：第 i 条路线（结对第 i 棒）用 `clients[i % len]` */
  clients: string[];
  /** token 预算：所有会话加起来最多多少（输入+输出）。0 表示不限 */
  tokens: number;
  /** 每条路线的角色说明，按顺序轮着用（分工式就是这个列表） */
  roles: string[];
  /** 赛马：只留最好的几条 */
  keep: number;
  /** 给每一条路线的额外要求，原样写进它的笔记 */
  brief: string;
  /** 拆解：子问题，每个开成一个 Issue、一条路线 */
  parts: string[];
  /** 结对：一条路线上轮几棒 */
  turns: number;
  /** 什么时候请另一条路线独立核实一个结论。不属于队形：哪种队形都能配 */
  audit: "off" | "best" | "all";
}

/** 这一次运行到哪了 */
export interface LocalRun {
  started: number;
  opened: number;
  dropped: string[];
  stopped?: string | null;
  log: string[];
  /** 各会话加起来用掉的 token（输入+输出） */
  usedTokens?: number;
  /** 结对：在轮流的路线和已交过几棒 */
  pair?: { route: string; turns: number } | null;
  /** 拆解：已开成 Issue 的子问题编号 */
  issues?: number[];
  /** 审计：已被审过的路线 */
  audited?: string[];
}

/** 建题目面板上填的东西：必填的只有标题、完成条件、检验脚本 */
export interface LocalDraft {
  title: string;
  need: string;
  example?: string;
  done: string[];
  verify: string;
  metric?: { name: string; better: "higher" | "lower" } | null;
  check: string;
  script: string;
}

export const localMasApi = {
  /** Why the local forge cannot start on this computer (a `shoal.errors` message), or null when it can */
  forge: () => invoke<string | null>("local_mas_forge"),
  projects: () => invoke<LocalProject[]>("local_mas_projects"),
  create: (draft: LocalDraft) =>
    invoke<LocalProject>("local_mas_create", { draft }),
  addRoute: (id: string, name: string, role: string, from?: string | null) =>
    invoke<LocalProject>("local_mas_add_route", {
      id,
      name,
      role,
      from: from ?? null,
    }),
  judge: (id: string, name: string) =>
    invoke<LocalProject>("local_mas_judge", { id, name }),
  /** The person confirms the check script on a route: the one they were shown, by its sha256 */
  confirmCheck: (id: string, name: string, sha256: string) =>
    invoke<LocalProject>("local_mas_confirm_check", { id, name, sha256 }),
  /** 每条路线此刻在 git 里的样子 */
  routes: (id: string) => invoke<LocalRouteNow[]>("local_mas_routes", { id }),
  /** 存下策略（null 回到人自己一条条起），同时清掉这一次的运行 */
  setPlan: (id: string, plan: LocalPlan | null) =>
    invoke<LocalProject>("local_mas_plan", { id, plan }),
  /** 运行中换队形或改限制：从下一步起生效，已经做过的留着 */
  switchPlan: (id: string, plan: LocalPlan) =>
    invoke<LocalProject>("local_mas_switch", { id, plan }),
  /** 开始一次调度器运行：存下的策略从这一刻起生效，计时开始。只存策略不会开始。 */
  run: (id: string) => invoke<LocalProject>("local_mas_run", { id }),
  /** 在这条路线里起一个客户端；已经有一段就跑着时给 `resume` 接着它 */
  start: (
    id: string,
    name: string,
    app: string,
    size: TerminalSize,
    resume?: string | null,
  ) =>
    invoke<TerminalInfo>("local_mas_start", {
      id,
      name,
      app,
      resume: resume ?? null,
      ...size,
    }),
};

const CLIENT_CHOICES = ["claude", "codex"] as const;
const CLIENT_LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
};

/** 一条路线上那个 session 在做什么：等你是沙，在做是青，闲下来是空环。 */
function stateOf(terminal: TerminalInfo | undefined): AgentState {
  if (!terminal || terminal.endedAt != null) return "idle";
  if (terminal.activity === "waiting") return "waiting";
  if (terminal.activity === "working") return "working";
  return "idle";
}

/** The last number in what a check said, as the backend reads a score (`local_mas::number`) */
function scoreOf(said?: string | null): string | null {
  const numbers = said?.match(/-?\d+(?:\.\d+)?(?:e-?\d+)?/gi);
  return numbers ? numbers[numbers.length - 1] : null;
}

/** 一个时长，粗一点就好：这么久还没完，精确到秒没有意义。 */
function span(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${m % 60}`;
}

/**
 * 路线树，照站上 `/:owner/:repo/branches` 的画法：主干一条竖线，每层一个 20px 的格子，缩进到第 `depth` 层的
 * 圆点旁画分叉（同层后面还有兄弟画 `├`，没有画 `└`），中间那些层画竖线穿过去。每条线后面是它的分支名、
 * 领先/落后、Issue、谁在这条线上、最后一个提交和判定。
 *
 * 主干那格（depth -1）只有竖线；竖线从主干格一直画到最后一个兄弟，所以 `└` 拐下来也落在主干的延长线上。
 */
const CELL = 20;
const DOT = 8;
/** Where the dot sits: on the middle of a row's first line (8px padding, then a 20px line) */
const DOT_TOP = 14;
const LINE = CELL / 2 - 0.5;

function BranchMap({
  project,
  routes,
  running,
  selected,
  onSelect,
}: {
  project: LocalProject;
  routes: LocalRouteNow[];
  running: Map<string, TerminalInfo | undefined>;
  selected: string | null;
  onSelect: (name: string) => void;
}) {
  const { t } = useTranslation();
  // Does a later route at `depth` follow row i, before the tree climbs above it? Decides ├ or └, and which
  // columns pass a line down past this row (as the site's Routes page decides it)
  // a route the scheduler dropped stays in the record but is not drawn
  routes = routes.filter((r) => !r.dropped);
  const more = (i: number, depth: number) => {
    for (let j = i + 1; j < routes.length; j++) {
      if (routes[j].depth < depth) return false;
      if (routes[j].depth === depth) return true;
    }
    return false;
  };

  /** A column a line passes down through, or an empty one */
  const rail = (pass: boolean, key: number) => (
    <span key={key} className="relative shrink-0" style={{ width: CELL }}>
      {pass && (
        <span
          className="absolute inset-y-0 bg-border"
          style={{ left: LINE, width: 1 }}
        />
      )}
    </span>
  );

  /** The route's own column: the line down to its dot (on past it when a sibling follows), a turn, the dot */
  const fork = (last: boolean, dirty: boolean) => (
    <span key="fork" className="relative shrink-0" style={{ width: CELL }}>
      <span
        className="absolute top-0 bg-border"
        style={{
          left: LINE,
          width: 1,
          ...(last ? { height: DOT_TOP + DOT / 2 } : { bottom: 0 }),
        }}
      />
      <span
        className="absolute bg-border"
        style={{
          left: CELL / 2,
          top: DOT_TOP + DOT / 2 - 0.5,
          height: 1,
          width: CELL / 2 - DOT / 2,
        }}
      />
      <span
        className={`absolute rounded-full ${dirty ? "border-[1.5px] border-fg-2 bg-background" : "bg-fg-2"}`}
        style={{
          left: CELL - DOT / 2 - 1,
          top: DOT_TOP,
          width: DOT,
          height: DOT,
        }}
      />
    </span>
  );

  return (
    <div className="border-y border-border">
      {/* the trunk: its dot, and its line down to the last route that grew from it */}
      <div className="flex items-stretch">
        <span className="relative shrink-0" style={{ width: CELL }}>
          <span
            className="absolute rounded-full bg-fg-1"
            style={{
              left: CELL / 2 - DOT / 2,
              top: DOT_TOP,
              width: DOT,
              height: DOT,
            }}
          />
          {routes.length > 0 && (
            <span
              className="absolute bottom-0 bg-border"
              style={{ left: LINE, width: 1, top: DOT_TOP + DOT }}
            />
          )}
        </span>
        <div className="flex items-baseline gap-2 py-2 pl-2">
          <span className="font-mono text-body leading-5 text-fg-1">main</span>
          <span className="text-caption text-fg-3">
            {t("shoal.local.trunk")}
          </span>
        </div>
      </div>

      {routes.map((route, i) => {
        const local = project.routes.find((r) => r.name === route.name);
        const terminal = running.get(route.name);
        const state = stateOf(terminal);
        // One column per level above it (a line passes where that level has a route still to come), then its own
        const cells: ReactNode[] = [];
        for (let k = 0; k < route.depth; k++) cells.push(rail(more(i, k), k));
        cells.push(fork(!more(i, route.depth), route.dirty));
        return (
          <button
            key={route.name}
            type="button"
            onClick={() => onSelect(route.name)}
            className={`flex w-full items-stretch text-left ${
              selected === route.name ? "bg-accent" : "hover:bg-accent"
            }`}
          >
            <span aria-hidden="true" className="flex shrink-0">
              {cells}
            </span>
            <span className="min-w-0 flex-1 py-2 pl-2 pr-2">
              <span className="flex items-baseline gap-2">
                <span className="truncate font-mono text-body text-fg-1">
                  {route.branch}
                </span>
                <span
                  className="shrink-0 font-mono text-caption tabular-nums text-fg-3"
                  title={t("shoal.local.aheadBehind", {
                    ahead: route.commits,
                    behind: route.behind ?? 0,
                  })}
                >
                  {route.behind
                    ? `${route.behind}|${route.commits}`
                    : route.commits}
                </span>
                {route.issue != null && (
                  <span className="shrink-0 font-mono text-caption text-fg-3">
                    #{route.issue}
                  </span>
                )}
                {terminal ? (
                  <span className="flex shrink-0 items-center gap-1.5">
                    <StateDot state={state} size="sm" />
                    <span className="text-caption text-fg-2">
                      {CLIENT_LABELS[terminal.app] ?? terminal.app}
                    </span>
                  </span>
                ) : (
                  route.by && (
                    <span className="truncate text-caption text-fg-3">
                      {route.by}
                    </span>
                  )
                )}
              </span>
              <span
                className="block truncate text-caption text-fg-3"
                title={route.last ?? undefined}
              >
                {route.last ?? t("shoal.local.noCommits")}
              </span>
            </span>
            {route.audit && (
              <span
                className={`shrink-0 self-center text-caption ${
                  route.audit.ok ? "text-data-teal" : "text-waiting"
                }`}
                title={route.audit.said}
              >
                {route.audit.ok
                  ? t("shoal.local.auditAgrees")
                  : t("shoal.local.auditDisagrees")}
              </span>
            )}
            <span className="shrink-0 self-center pr-1">
              {route.status ? (
                <span
                  className={`text-caption ${
                    route.status === "success"
                      ? "text-data-teal"
                      : route.status === "pending"
                        ? "text-fg-3"
                        : "text-waiting"
                  }`}
                  title={route.said ?? undefined}
                >
                  {route.status === "success"
                    ? (scoreOf(route.said) ?? t("shoal.local.passed"))
                    : route.status === "pending"
                      ? t("shoal.local.pending")
                      : t("shoal.local.failed")}
                </span>
              ) : local?.verdict ? (
                <span
                  className={`text-caption ${local.verdict.ok ? "text-data-teal" : "text-waiting"}`}
                >
                  {local.verdict.ok
                    ? (local.verdict.score ?? t("shoal.local.passed"))
                    : t("shoal.local.failed")}
                </span>
              ) : (
                <span className="text-caption text-fg-3">
                  {t("shoal.local.unchecked")}
                </span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** 一条路线的 session：在做什么、跑了多久、打断。 */
function SessionRow({
  project,
  route,
  terminal,
  onOpen,
}: {
  project: LocalProject;
  route: LocalRoute;
  terminal: TerminalInfo | undefined;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [client, setClient] = useState<string>(CLIENT_CHOICES[0]);

  const start = useMutation({
    mutationFn: () =>
      localMasApi.start(
        project.id,
        route.name,
        client,
        launchSize(),
        terminal?.session ?? null,
      ),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["shoal", "terminals"] }),
    onError: (e) => toast.error(errorText(t, e)),
  });
  const stop = useMutation({
    mutationFn: () => shoalApi.terminalClose(terminal!.id),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["shoal", "terminals"] }),
    onError: (e) => toast.error(errorText(t, e)),
  });

  const state = stateOf(terminal);
  const live = !!terminal && terminal.endedAt == null;

  return (
    <li className="flex items-center gap-3 py-2.5">
      <StateDot state={state} />
      <div className="w-56 shrink-0">
        <div className="truncate text-body text-fg-1">{route.name}</div>
        <div className="truncate text-caption text-fg-3">
          {route.role || "—"}
        </div>
      </div>
      <div className="min-w-0 flex-1 text-caption">
        {live ? (
          <button
            type="button"
            onClick={onOpen}
            className="text-fg-2 hover:text-fg-1"
          >
            {CLIENT_LABELS[terminal!.app] ?? terminal!.app}
            {" · "}
            {state === "waiting"
              ? t("shoal.local.stateWaiting")
              : state === "working"
                ? t("shoal.local.stateWorking")
                : t("shoal.local.stateIdle")}
            {" · "}
            <span className="font-mono tabular-nums">
              {span(Date.now() - (terminal!.activityAt ?? terminal!.startedAt))}
            </span>
          </button>
        ) : (
          <span className="text-fg-3">{t("shoal.local.notStarted")}</span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {!live && (
          <>
            <label className="sr-only">{t("shoal.local.client")}</label>
            <select
              value={client}
              onChange={(e) => setClient(e.target.value)}
              className="rounded border border-border bg-transparent px-1.5 py-1 text-caption text-fg-2"
            >
              {CLIENT_CHOICES.map((c) => (
                <option key={c} value={c}>
                  {CLIENT_LABELS[c]}
                </option>
              ))}
            </select>
          </>
        )}
        {live ? (
          <button
            type="button"
            onClick={() => stop.mutate()}
            disabled={stop.isPending}
            title={t("shoal.local.stop")}
            className="rounded p-1.5 text-fg-3 hover:bg-accent hover:text-danger-text disabled:opacity-40"
          >
            {stop.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Square className="h-3.5 w-3.5" />
            )}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => start.mutate()}
            disabled={start.isPending}
            title={t("shoal.local.start")}
            className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-caption text-fg-2 hover:bg-accent hover:text-fg-1 disabled:opacity-40"
          >
            {start.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
            {t("shoal.local.startAgent")}
          </button>
        )}
      </div>
    </li>
  );
}

/** 队形，照站上的组织形态排：破题时赛马，往下走接力，卡住结对，大题拆解，发散放最后。
 *  审计不在里面：它不是队形，是「一个要被采信的结论先有人核过」，每种队形都能配（见下面的审计一项）。 */
const MODES: PlanMode[] = ["race", "relay", "pair", "split", "spread"];

/** 一种队形的小图：路线怎么长，和面板上那句话说的是同一件事 */
function ModeGlyph({ mode }: { mode: PlanMode }) {
  const line = "stroke-fg-3";
  const dot = "fill-fg-2";
  const common = {
    fill: "none",
    strokeWidth: 1.25,
    strokeLinecap: "round" as const,
  };
  return (
    <svg viewBox="0 0 64 28" className="h-7 w-16" aria-hidden="true">
      <line x1="2" y1="24" x2="62" y2="24" className={line} {...common} />
      {mode === "race" &&
        [6, 12, 18].map((y, i) => (
          <g key={y}>
            <path
              d={`M8 24 C14 24 14 ${y} 20 ${y} L48 ${y}`}
              className={line}
              {...common}
            />
            <circle
              cx="52"
              cy={y}
              r="2.5"
              className={i === 0 ? dot : "fill-none stroke-fg-3"}
              strokeWidth={1.25}
            />
          </g>
        ))}
      {mode === "relay" &&
        [10, 22, 34, 46].map((x) => (
          <circle key={x} cx={x} cy="24" r="2.5" className={dot} />
        ))}
      {mode === "relay" && (
        <path d="M34 24 L34 10 L42 13 L34 16" className={line} {...common} />
      )}
      {mode === "pair" && (
        <>
          <path d="M8 24 C14 24 14 8 20 8 L56 8" className={line} {...common} />
          {[24, 34, 44].map((x) => (
            <path
              key={x}
              d={`M${x} 9 L${x + 4} 23 M${x + 4} 23 L${x + 8} 9`}
              className={line}
              {...common}
            />
          ))}
        </>
      )}
      {mode === "split" &&
        [6, 12, 18].map((y) => (
          <g key={y}>
            <path
              d={`M10 15 L18 ${y} L44 ${y} L52 15`}
              className={line}
              {...common}
            />
            <rect x="29" y={y - 2} width="4" height="4" className={dot} />
          </g>
        ))}
      {mode === "split" && (
        <rect
          x="4"
          y="11"
          width="8"
          height="8"
          rx="2"
          className="fill-none stroke-fg-3"
          strokeWidth={1.25}
        />
      )}
      {mode === "spread" &&
        [6, 12, 18].map((y) => (
          <path
            key={y}
            d={`M8 24 C14 24 14 ${y} 20 ${y} L56 ${y}`}
            className={line}
            {...common}
          />
        ))}
    </svg>
  );
}

/** 调度器的操作面板：队形、预算、并发、停下条件，和「自己来」的入口。运行中也能换队形，从下一步起生效。 */
function PlanPanel({ project }: { project: LocalProject }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const plan = project.plan ?? null;
  const run = project.run ?? null;
  // 存下策略不等于开始：有 run 才在跑，有 stopped 才算结束
  const going = !!run && !run.stopped;
  const lower = project.metric?.better !== "higher";

  const fresh: LocalPlan = {
    mode: "race",
    parallel: 2,
    rounds: 4,
    minutes: 40,
    target: null,
    client: "claude",
    roles: ["explore"],
    keep: 2,
    brief: "",
    parts: [],
    turns: 4,
    clients: [],
    tokens: 0,
    audit: "best",
  };

  const update = (next: LocalProject) =>
    queryClient.setQueryData(
      ["local-mas", "projects"],
      (old: LocalProject[] | undefined) =>
        (old ?? []).map((p) => (p.id === next.id ? next : p)),
    );

  const start = useMutation({
    mutationFn: () => localMasApi.run(project.id),
    onSuccess: update,
    onError: (e) => toast.error(errorText(t, e)),
  });
  // 没在跑时存下的是一份新策略；在跑时只换策略，已经开过、删过、拆过、审过的都留着
  const change = useMutation({
    mutationFn: (next: LocalPlan | null) =>
      next && going
        ? localMasApi.switchPlan(project.id, next)
        : localMasApi.setPlan(project.id, next),
    onSuccess: update,
    onError: (e) => toast.error(errorText(t, e)),
  });
  const set = (patch: Partial<LocalPlan>) =>
    plan && change.mutate({ ...fresh, ...plan, ...patch });

  // 调度器的时钟在后端：每 5 秒把所有课题在跑的策略各推进一步，所以哪个页面开着都不影响别的课题继续跑。
  // 这一页只是把状态读回来（项目查询每 3 秒刷新一次）。
  const field =
    "rounded border border-border bg-transparent px-2 py-1 text-caption text-fg-1";
  const label = "block font-mono text-badge text-fg-3";

  if (!plan)
    return (
      <section className="mb-6 space-y-2 border-y border-border py-3">
        <div className="flex items-baseline gap-3">
          <h2 className="font-mono text-badge text-fg-3">
            {t("shoal.local.byHand")}
          </h2>
          <span className="text-caption text-fg-3">
            {t("shoal.local.byHandHint")}
          </span>
          <button
            type="button"
            onClick={() => change.mutate(fresh)}
            className="ml-auto inline-flex items-center gap-1.5 rounded border border-border px-2.5 py-1 text-caption text-fg-2 hover:bg-accent hover:text-fg-1"
          >
            {t("shoal.local.letItRun")}
          </button>
        </div>
      </section>
    );

  const p: LocalPlan = { ...fresh, ...plan };
  const numbers = (keys: [keyof LocalPlan, string][]) =>
    keys.map(([key, text]) => (
      <label key={key} className="space-y-0.5">
        <span className={label}>{text}</span>
        <input
          type="number"
          min={1}
          value={p[key] as number}
          onChange={(e) =>
            set({ [key]: Math.max(1, Number(e.target.value) || 1) })
          }
          className={`${field} w-20 tabular-nums`}
        />
      </label>
    ));
  const list = (key: "roles" | "parts", text: string, hint: string) => (
    <label className="min-w-[16rem] flex-1 space-y-0.5">
      <span className={label}>{text}</span>
      <input
        value={p[key].join(", ")}
        placeholder={hint}
        onChange={(e) =>
          set({
            [key]: e.target.value
              .split(",")
              .map((r) => r.trim())
              .filter(Boolean),
          })
        }
        className={`${field} w-full`}
      />
    </label>
  );

  return (
    <section className="mb-6 space-y-3 border-y border-border py-3">
      <div className="flex items-baseline gap-3">
        <h2 className="font-mono text-badge text-fg-3">
          {t("shoal.local.plan")}
        </h2>
        <span className="text-caption text-fg-3">
          {run?.stopped
            ? t("shoal.local.stopped", { why: run.stopped })
            : going
              ? p.mode === "pair" && run?.pair
                ? t("shoal.local.pairing", {
                    route: run.pair.route,
                    turns: run.pair.turns,
                    of: p.turns,
                  })
                : t("shoal.local.running", {
                    opened: run?.opened ?? 0,
                    rounds: p.rounds,
                  })
              : t("shoal.local.notStartedYet")}
          {run && p.tokens > 0 && (
            <span className="ml-2 font-mono text-caption tabular-nums text-fg-3">
              {t("shoal.local.tokensUsed", {
                used: Math.round((run.usedTokens ?? 0) / 1000),
                all: Math.round(p.tokens / 1000),
              })}
            </span>
          )}
        </span>
        <span className="ml-auto flex gap-1">
          {going ? (
            <button
              type="button"
              onClick={() => change.mutate(null)}
              className="rounded border border-border px-2 py-1 text-caption text-fg-2 hover:bg-accent"
            >
              {t("shoal.local.takeOver")}
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={() => change.mutate(null)}
                className="rounded px-2 py-1 text-caption text-fg-3 hover:bg-accent hover:text-fg-1"
              >
                {t("shoal.local.byHand")}
              </button>
              <button
                type="button"
                disabled={start.isPending || change.isPending}
                onClick={() => start.mutate()}
                className="rounded bg-primary px-2.5 py-1 text-caption text-primary-foreground disabled:opacity-40"
              >
                {run?.stopped ? t("shoal.local.again") : t("shoal.local.start")}
              </button>
            </>
          )}
        </span>
      </div>

      {/* 队形：一张一张摆开，选一张。运行中也能换，从下一步起生效 */}
      <div className="grid grid-cols-3 gap-2 lg:grid-cols-6">
        {MODES.map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => set({ mode: m })}
            className={`flex flex-col items-start gap-1 rounded border px-2 py-2 text-left ${
              p.mode === m
                ? "border-fg-2 bg-accent"
                : "border-border hover:bg-accent"
            }`}
          >
            <ModeGlyph mode={m} />
            <span className="text-body text-fg-1">
              {t(`shoal.local.modes.${m}.name`)}
            </span>
            <span className="text-caption text-fg-3">
              {t(`shoal.local.modes.${m}.when`)}
            </span>
          </button>
        ))}
      </div>
      <p className="text-caption text-fg-2">
        {t(`shoal.local.modes.${p.mode}.what`)}
      </p>

      {/* 每种队形自己的那几项 */}
      <div className="flex flex-wrap items-end gap-3">
        {p.mode === "race" && numbers([["keep", t("shoal.local.keep")]])}
        {p.mode === "pair" && numbers([["turns", t("shoal.local.turns")]])}
        {p.mode === "split"
          ? list("parts", t("shoal.local.parts"), t("shoal.local.partsHint"))
          : list(
              "roles",
              p.mode === "pair"
                ? t("shoal.local.pairRoles")
                : t("shoal.local.rolesList"),
              p.mode === "pair"
                ? t("shoal.local.pairRolesHint")
                : t("shoal.local.rolesHint"),
            )}
      </div>

      {/* 所有队形都有的：多少、多久、谁来、到哪就停、额外要求 */}
      <div className="flex flex-wrap items-end gap-3">
        {numbers(
          p.mode === "pair"
            ? [["minutes", t("shoal.local.minutes")]]
            : [
                ["parallel", t("shoal.local.parallel")],
                ["rounds", t("shoal.local.rounds")],
                ["minutes", t("shoal.local.minutes")],
              ],
        )}
        <label className="space-y-0.5">
          <span className={label}>{t("shoal.local.target")}</span>
          <input
            type="number"
            step="any"
            value={p.target ?? ""}
            placeholder={lower ? "≤" : "≥"}
            onChange={(e) =>
              set({
                target: e.target.value === "" ? null : Number(e.target.value),
              })
            }
            className={`${field} w-24 tabular-nums`}
          />
        </label>
        <label className="space-y-0.5">
          <span className={label}>{t("shoal.local.tokens")}</span>
          <input
            type="number"
            min={0}
            step={1000}
            value={p.tokens}
            placeholder="0"
            onChange={(e) =>
              set({ tokens: Math.max(0, Number(e.target.value) || 0) })
            }
            className={`${field} w-28 tabular-nums`}
          />
        </label>
        <label className="space-y-0.5">
          <span className={label}>{t("shoal.local.audit")}</span>
          <select
            value={p.audit}
            onChange={(e) =>
              set({ audit: e.target.value as LocalPlan["audit"] })
            }
            className={field}
          >
            <option value="off">{t("shoal.local.auditOff")}</option>
            <option value="best">{t("shoal.local.auditBest")}</option>
            <option value="all">{t("shoal.local.auditAll")}</option>
          </select>
        </label>
        <label className="space-y-0.5">
          <span className={label}>{t("shoal.local.client")}</span>
          <select
            value={p.client}
            onChange={(e) => set({ client: e.target.value })}
            className={field}
          >
            {CLIENT_CHOICES.map((c) => (
              <option key={c} value={c}>
                {CLIENT_LABELS[c]}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-0.5">
          <span className={label}>
            {p.mode === "pair"
              ? t("shoal.local.pairClients")
              : t("shoal.local.clients")}
          </span>
          <select
            value={p.clients.join(",")}
            onChange={(e) =>
              set({ clients: e.target.value ? e.target.value.split(",") : [] })
            }
            className={field}
          >
            <option value="">
              {CLIENT_LABELS[p.client] ?? p.client}
              {t("shoal.local.everyone")}
            </option>
            <option value="claude,codex">Claude Code → Codex</option>
            <option value="codex,claude">Codex → Claude Code</option>
          </select>
        </label>
        <label className="min-w-[16rem] flex-1 space-y-0.5">
          <span className={label}>{t("shoal.local.brief")}</span>
          <input
            value={p.brief}
            placeholder={t("shoal.local.briefHint")}
            onChange={(e) => set({ brief: e.target.value })}
            className={`${field} w-full`}
          />
        </label>
      </div>

      {run && run.log.length > 0 && (
        <ul className="space-y-0.5 border-t border-border pt-2">
          {run.log.slice(-6).map((line, i) => (
            <li key={i} className="font-mono text-caption text-fg-3">
              {line}
            </li>
          ))}
        </ul>
      )}
      {p.audit !== "off" && (
        <p className="text-caption text-fg-3">
          {t(
            p.audit === "best"
              ? "shoal.local.auditNoteBest"
              : "shoal.local.auditNoteAll",
          )}
        </p>
      )}
      <p className="text-caption text-fg-3">
        {t(going ? "shoal.local.switchNote" : "shoal.local.planNote")}
      </p>
    </section>
  );
}

/** A check script the person has not confirmed, which nothing runs until they do: its path, its first lines, one button. */
export function ConfirmCheck({
  project,
  check,
}: {
  project: LocalProject;
  check: LocalCheck;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const confirm = useMutation({
    mutationFn: () =>
      localMasApi.confirmCheck(project.id, check.route, check.sha256),
    onSuccess: (next) =>
      queryClient.setQueryData(
        ["local-mas", "projects"],
        (old: LocalProject[] | undefined) =>
          (old ?? []).map((p) => (p.id === next.id ? next : p)),
      ),
    // the script changed since it was shown: read the project again, so the row shows what is there now
    onError: (e) => {
      toast.error(errorText(t, e));
      void queryClient.invalidateQueries({
        queryKey: ["local-mas", "projects"],
      });
    },
  });
  return (
    <section className="mb-6 space-y-2 border-y border-border py-3">
      <div className="flex items-baseline gap-3">
        <h2 className="shrink-0 font-mono text-badge text-fg-3">
          {t("shoal.local.confirmCheck")}
        </h2>
        <span
          className="min-w-0 truncate font-mono text-caption text-fg-2"
          title={check.path}
        >
          {check.path}
        </span>
        <button
          type="button"
          onClick={() => confirm.mutate()}
          disabled={confirm.isPending}
          className="ml-auto shrink-0 rounded border border-border px-2.5 py-1 text-caption text-fg-2 hover:bg-accent hover:text-fg-1 disabled:opacity-40"
        >
          {t("shoal.local.confirmCheckDo")}
        </button>
      </div>
      <pre className="max-h-48 overflow-auto font-mono text-caption text-fg-2">
        {check.head}
      </pre>
      <p className="text-caption text-fg-3">
        {t("shoal.local.confirmCheckHint", { route: check.route })}
      </p>
    </section>
  );
}

/** 一个课题：分支图 + session 列表 + 加一条路线。 */
function ProjectView({
  project,
  onBack,
  crumb,
  onHandOver,
}: {
  project: LocalProject;
  onBack: () => void;
  /** Under the Shifts tab: the way back is the tab's name before the project's */
  crumb?: boolean;
  /** Opens a shift order with this project chosen */
  onHandOver?: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const terminals = useTerminals();
  const [name, setName] = useState("");
  const [role, setRole] = useState("explore");
  const [from, setFrom] = useState("main");
  const [selected, setSelected] = useState<string | null>(null);

  const now = useQuery({
    queryKey: ["local-mas", "routes", project.id],
    queryFn: () => localMasApi.routes(project.id),
    refetchInterval: 4000,
  });

  // 每条路线一个 session：工作树里的那个终端
  const running = useMemo(() => {
    const by = new Map<string, TerminalInfo | undefined>();
    for (const route of project.routes) {
      by.set(
        route.name,
        terminals.data?.find((x) => x.cwd === route.dir && x.endedAt == null),
      );
    }
    return by;
  }, [project.routes, terminals.data]);

  const add = useMutation({
    mutationFn: () => localMasApi.addRoute(project.id, name, role, from),
    onSuccess: (next) => {
      queryClient.setQueryData(
        ["local-mas", "projects"],
        (old: LocalProject[] | undefined) =>
          (old ?? []).map((p) => (p.id === next.id ? next : p)),
      );
      setName("");
      setFrom("main");
    },
    onError: (e) => toast.error(errorText(t, e)),
  });

  const judge = useMutation({
    mutationFn: (route: string) => localMasApi.judge(project.id, route),
    onSuccess: (next) => {
      queryClient.setQueryData(
        ["local-mas", "projects"],
        (old: LocalProject[] | undefined) =>
          (old ?? []).map((p) => (p.id === next.id ? next : p)),
      );
    },
    // a check that was refused waits to be confirmed: the project read again says which
    onError: (e) => {
      toast.error(errorText(t, e));
      void queryClient.invalidateQueries({
        queryKey: ["local-mas", "projects"],
      });
    },
  });

  const routes = now.data ?? [];

  return (
    <>
      <AppPageHeader
        leading={
          crumb ? (
            <ShiftCrumb onBack={onBack} />
          ) : (
            <button
              type="button"
              onClick={onBack}
              className="rounded p-1 text-fg-3 hover:bg-accent hover:text-fg-1"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
          )
        }
        title={project.title}
        subtitle={
          project.forge
            ? t("shoal.local.onForge", { repo: project.forge })
            : project.dir
        }
        actions={
          <>
            {onHandOver && (
              <button
                type="button"
                onClick={onHandOver}
                className="inline-flex items-center gap-1.5 rounded border border-border px-2.5 py-1 text-caption text-fg-2 hover:bg-accent hover:text-fg-1"
              >
                <ShiftIcon className="h-3.5 w-3.5" />
                {t("shoal.shift.home.handOver")}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                for (const route of project.routes) judge.mutate(route.name);
                void now.refetch();
              }}
              disabled={judge.isPending || project.routes.length === 0}
              className="inline-flex items-center gap-1.5 rounded border border-border px-2.5 py-1 text-caption text-fg-2 hover:bg-accent hover:text-fg-1 disabled:opacity-40"
            >
              {judge.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              {t("shoal.local.checkAll")}
            </button>
          </>
        }
      />
      <div
        id="main-content"
        className="min-h-0 flex-1 overflow-y-auto scroll-stable"
      >
        <div className="mx-auto w-full max-w-4xl px-8 py-5">
          {!project.forge && (
            <p className="mb-5 text-caption text-fg-3">
              {t("shoal.local.noForge")}
            </p>
          )}
          {project.done.length > 0 && (
            <section className="mb-5 space-y-1">
              <h2 className="font-mono text-badge text-fg-3">
                {t("shoal.local.doneWhen")}
              </h2>
              <ul className="space-y-0.5">
                {project.done.map((line) => (
                  <li key={line} className="text-body text-fg-2">
                    · {line}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {(project.unconfirmed ?? []).map((check) => (
            <ConfirmCheck key={check.sha256} project={project} check={check} />
          ))}

          <PlanPanel project={project} />

          <section className="mb-6 space-y-1">
            <h2 className="font-mono text-badge text-fg-3">
              {t("shoal.local.branches")}
            </h2>
            {routes.length === 0 ? (
              <p className="text-body text-fg-3">{t("shoal.local.noRoutes")}</p>
            ) : (
              <BranchMap
                project={project}
                routes={routes}
                running={running}
                selected={selected}
                onSelect={(n) => setSelected(n === selected ? null : n)}
              />
            )}
          </section>

          <section className="space-y-1">
            <h2 className="font-mono text-badge text-fg-3">
              {t("shoal.local.agents")}
            </h2>
            {project.routes.length === 0 ? (
              <p className="text-body text-fg-3">{t("shoal.local.noRoutes")}</p>
            ) : (
              <ul className="divide-y divide-border border-y border-border">
                {project.routes.map((route) => (
                  <SessionRow
                    key={route.name}
                    project={project}
                    route={route}
                    terminal={running.get(route.name)}
                    onOpen={() => setSelected(route.name)}
                  />
                ))}
              </ul>
            )}
            <form
              className="flex items-center gap-2 pt-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (name.trim()) add.mutate();
              }}
            >
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("shoal.local.routeName")}
                className="w-28 rounded border border-border bg-transparent px-2 py-1 text-caption text-fg-1 placeholder:text-fg-3"
              />
              <input
                value={role}
                onChange={(e) => setRole(e.target.value)}
                placeholder={t("shoal.local.role")}
                className="min-w-0 flex-1 rounded border border-border bg-transparent px-2 py-1 text-caption text-fg-2 placeholder:text-fg-3"
              />
              <label className="sr-only">{t("shoal.local.from")}</label>
              <select
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                title={t("shoal.local.from")}
                className="shrink-0 rounded border border-border bg-transparent px-1.5 py-1 text-caption text-fg-2"
              >
                <option value="main">main</option>
                {project.routes.map((r) => (
                  <option key={r.name} value={r.name}>
                    {r.name}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                disabled={add.isPending || !name.trim()}
                className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-caption text-fg-2 hover:bg-accent hover:text-fg-1 disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                {t("shoal.local.addRoute")}
              </button>
            </form>
          </section>
        </div>
      </div>
    </>
  );
}

/** 建题目面板：标题、问题、完成条件、检验方式、检验脚本；只有三样必填。 */
function NewProject({
  onDone,
  onClose,
}: {
  onDone: (p: LocalProject) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [need, setNeed] = useState("");
  const [done, setDone] = useState("");
  const [verify, setVerify] = useState("certificate");
  const [check, setCheck] = useState("verify.sh");
  const [script, setScript] = useState(
    "#!/bin/sh\n# exit 0 and print the score on its last line, or exit 1 and print what is wrong\n",
  );
  const [metric, setMetric] = useState("");

  const create = useMutation({
    mutationFn: () => {
      const draft: LocalDraft = {
        title,
        need,
        done: done
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean),
        verify,
        metric: metric.trim()
          ? { name: metric.trim(), better: "higher" }
          : null,
        check,
        script,
      };
      return localMasApi.create(draft);
    },
    onSuccess: (p) => {
      queryClient.invalidateQueries({ queryKey: ["local-mas", "projects"] });
      onDone(p);
    },
    onError: (e) => toast.error(errorText(t, e)),
  });

  const field =
    "w-full rounded border border-border bg-transparent px-2 py-1.5 text-body text-fg-1 placeholder:text-fg-3";
  const label = "font-mono text-badge text-fg-3";
  const ready = title.trim() && done.trim() && check.trim();

  return (
    <>
      <AppPageHeader
        leading={
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-fg-3 hover:bg-accent hover:text-fg-1"
          >
            <X className="h-4 w-4" />
          </button>
        }
        title={t("shoal.local.new")}
      />
      <div className="mx-auto w-full max-w-4xl space-y-4 px-8 py-5">
        <label className="block space-y-1">
          <span className={label}>{t("shoal.local.title")}</span>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className={field}
          />
        </label>
        <label className="block space-y-1">
          <span className={label}>{t("shoal.local.need")}</span>
          <textarea
            value={need}
            onChange={(e) => setNeed(e.target.value)}
            rows={3}
            className={field}
          />
        </label>
        <label className="block space-y-1">
          <span className={label}>{t("shoal.local.done")}</span>
          <textarea
            value={done}
            onChange={(e) => setDone(e.target.value)}
            rows={2}
            placeholder={t("shoal.local.doneHint")}
            className={field}
          />
        </label>
        <div className="flex gap-3">
          <label className="block flex-1 space-y-1">
            <span className={label}>{t("shoal.local.verify")}</span>
            <select
              value={verify}
              onChange={(e) => setVerify(e.target.value)}
              className={field}
            >
              <option value="certificate">certificate</option>
              <option value="numerical">numerical</option>
              <option value="performance">performance</option>
              <option value="formal">formal</option>
            </select>
          </label>
          <label className="block flex-1 space-y-1">
            <span className={label}>{t("shoal.local.metric")}</span>
            <input
              value={metric}
              onChange={(e) => setMetric(e.target.value)}
              placeholder={t("shoal.local.metricHint")}
              className={field}
            />
          </label>
        </div>
        <label className="block space-y-1">
          <span className={label}>{t("shoal.local.check")}</span>
          <input
            value={check}
            onChange={(e) => setCheck(e.target.value)}
            className={field}
          />
        </label>
        <label className="block space-y-1">
          <span className={label}>{t("shoal.local.script")}</span>
          <textarea
            value={script}
            onChange={(e) => setScript(e.target.value)}
            rows={5}
            spellCheck={false}
            className={`${field} font-mono text-caption`}
          />
        </label>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!ready || create.isPending}
            onClick={() => create.mutate()}
            className="inline-flex items-center gap-1.5 rounded bg-primary px-3 py-1.5 text-body text-primary-foreground disabled:opacity-40"
          >
            {create.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
            {t("shoal.local.create")}
          </button>
          <span className="text-caption text-fg-3">
            {t("shoal.local.createHint")}
          </span>
        </div>
      </div>
    </>
  );
}

const FORGE_KEY = ["local-mas", "forge"];

/** Bytes as nodejs.org lists them: whole megabytes */
const megabytes = (bytes: number) => Math.round(bytes / 1e6);

/**
 * Why the local forge cannot start here, in one sentence. When Node.js is why, the button beside it fetches the same
 * official build the Connect dialog offers, into the same place, and the page checks again once it is there.
 */
function ForgeNotice({ why }: { why: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const needsNode = /^shoal\.errors\.forge(No|Old)Node\b/.test(why);
  const offer = useQuery({
    queryKey: ["shoal", "node", "offer"],
    queryFn: shoalApi.nodeOffer,
    enabled: needsNode,
    staleTime: 600_000,
    retry: false,
  });
  const [fetching, setFetching] = useState<NodeProgress | null>(null);
  // the person stopped it: that it then ends as stopped is no error to show
  const stopped = useRef(false);
  useEffect(() => {
    if (!needsNode) return;
    const heard = listen<NodeProgress>(NODE_PROGRESS, (event) =>
      setFetching((was) => was && event.payload),
    );
    return () => {
      void heard.then((off) => off());
    };
  }, [needsNode]);
  const fetchNode = useMutation({
    mutationFn: async () => {
      stopped.current = false;
      setFetching({ received: 0, total: offer.data?.size ?? null });
      await shoalApi.nodeFetch().finally(() => setFetching(null));
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: FORGE_KEY }),
    onError: (e) => {
      if (!stopped.current) toast.error(errorText(t, e));
    },
  });

  return (
    <div className="mb-6 flex flex-wrap items-center gap-x-4 gap-y-2 rounded border border-border px-3 py-2.5">
      <p className="min-w-0 flex-1 text-body text-fg-1">{errorText(t, why)}</p>
      {needsNode &&
        (fetching ? (
          <span className="flex items-center gap-3 text-caption text-fg-2">
            <span className="font-mono tabular-nums">
              {megabytes(fetching.received)}
              {fetching.total ? ` / ${megabytes(fetching.total)}` : ""} MB
            </span>
            <button
              type="button"
              className="underline-offset-2 hover:underline"
              onClick={() => {
                stopped.current = true;
                void shoalApi.nodeFetchStop().catch(() => {});
              }}
            >
              {t("shoal.node.stop")}
            </button>
          </span>
        ) : (
          <button
            type="button"
            disabled={fetchNode.isPending}
            onClick={() => fetchNode.mutate()}
            title={offer.data?.url}
            className="inline-flex items-center gap-2 rounded border border-border px-2.5 py-1 text-caption text-fg-1 hover:bg-accent disabled:opacity-40"
          >
            {t("shoal.local.getNode")}
            {offer.data && (
              <span className="font-mono text-fg-3">
                {[
                  offer.data.version,
                  offer.data.size && `${megabytes(offer.data.size)} MB`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )}
          </button>
        ))}
    </div>
  );
}

/**
 * 课题列表：一行一个，右边是过了几条、有多少 session 在跑。
 *
 * Under the Shifts tab (`onHome`), the list is the tab's own: this page is then one project's (`start`, its id) or
 * a new project's (`create`), and its way back leads to the tab.
 */
export function LocalMasPage({
  start,
  create = false,
  onHome,
  onHandOver,
}: {
  start?: string;
  create?: boolean;
  onHome?: () => void;
  onHandOver?: (project: LocalProject) => void;
} = {}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const terminals = useTerminals();
  const [open, setOpen] = useState<string | null>(start ?? null);
  const [creating, setCreating] = useState(create);
  // with nothing of its own to show, the tab's list is the place
  const lost = Boolean(onHome) && !open && !creating;
  useEffect(() => {
    if (lost) onHome?.();
  }, [lost, onHome]);

  const projects = useQuery({
    queryKey: ["local-mas", "projects"],
    queryFn: localMasApi.projects,
  });
  // whether a project can be made here: nothing is started to find out
  const forge = useQuery({ queryKey: FORGE_KEY, queryFn: localMasApi.forge });
  const cannot = forge.data ?? null;

  const shown = projects.data?.find((p) => p.id === open);

  if (creating)
    return (
      <NewProject
        onClose={() => (onHome ? onHome() : setCreating(false))}
        onDone={(p) => {
          setCreating(false);
          setOpen(p.id);
        }}
      />
    );

  if (shown)
    return (
      <ProjectView
        project={shown}
        crumb={Boolean(onHome)}
        onHandOver={onHandOver && (() => onHandOver(shown))}
        onBack={() => {
          void queryClient.invalidateQueries({
            queryKey: ["local-mas", "projects"],
          });
          if (onHome) onHome();
          else setOpen(null);
        }}
      />
    );

  return (
    <>
      <AppPageHeader
        icon={<FlaskConical className="h-4 w-4" />}
        title={t("shoal.local.projects")}
        subtitle={t("shoal.local.subtitle")}
        actions={
          <button
            type="button"
            disabled={!!cannot}
            onClick={() => setCreating(true)}
            className="inline-flex items-center gap-1.5 rounded border border-border px-2.5 py-1 text-caption text-fg-2 hover:bg-accent hover:text-fg-1 disabled:opacity-40"
          >
            <Plus className="h-3.5 w-3.5" />
            {t("shoal.local.new")}
          </button>
        }
      />
      <div className="mx-auto w-full max-w-4xl px-8 py-5">
        {/* 这一页是做什么的：一句话，在第一次进来就能读到 */}
        <p className="mb-6 max-w-2xl text-body text-fg-2">
          {t("shoal.local.purpose")}
        </p>
        {cannot && <ForgeNotice why={cannot} />}

        {(projects.data ?? []).length === 0 ? (
          <p className="text-body text-fg-3">{t("shoal.local.empty")}</p>
        ) : (
          <ul className="divide-y divide-border border-y border-border">
            {(projects.data ?? []).map((p) => {
              const passed = p.routes.filter((r) => r.verdict?.ok).length;
              const live = p.routes.filter((r) =>
                terminals.data?.some(
                  (x) => x.cwd === r.dir && x.endedAt == null,
                ),
              ).length;
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    onClick={() => setOpen(p.id)}
                    className="flex w-full items-start gap-4 py-4 text-left hover:bg-accent"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-body font-medium text-fg-1">
                        {p.title}
                      </span>
                      {p.need && (
                        <span className="mt-1 block whitespace-pre-line text-caption leading-relaxed text-fg-2">
                          {p.need}
                        </span>
                      )}
                    </span>
                    {live > 0 && (
                      <span className="flex shrink-0 items-center gap-1.5 pt-0.5 text-caption text-fg-2">
                        <StateDot state="working" />
                        {t("shoal.local.runningCount", { count: live })}
                      </span>
                    )}
                    <span className="shrink-0 pt-0.5 font-mono text-caption tabular-nums text-fg-3">
                      {passed}/{p.routes.length}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </>
  );
}
