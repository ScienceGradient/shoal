import type { ReactNode } from "react";
import { createElement } from "react";
import type { AppId } from "@/lib/api";
import type { SessionMeta } from "@/types";

export const UNKNOWN_PROJECT_DIR_KEY = "__unknown_project_dir__";
export const TEMPORARY_PROJECT_DIR_KEY = "__temporary_project_dirs__";

/**
 * Scratch folders: many one-off sessions, kept out of the project list. Only the system temp roots count (macOS
 * /var/folders, /tmp, /var/tmp; Windows %TEMP% and Windows\Temp), not any folder that happens to be called temp.
 */
const TEMPORARY_DIR =
  /^(?:\/private)?\/(?:var\/folders|tmp|var\/tmp)\/|^[a-z]:\\(?:users\\[^\\]+\\appdata\\local\\temp|windows\\temp)\\/i;

/** 会话来源：10 个应用（Claude Desktop 没有自己的会话记录，用 Claude Code 的）。 */
export const SESSION_APP_IDS = [
  "claude",
  "codex",
  "opencode",
  "hermes",
  "gemini",
  "pi",
  "omp",
  "grokbuild",
  "openclaw",
  "mcode",
  "kimi",
  "dsh",
  "agy",
] as const satisfies readonly AppId[];

export type SessionAppId = (typeof SESSION_APP_IDS)[number];

export const isSessionAppId = (value: string): value is SessionAppId =>
  (SESSION_APP_IDS as readonly string[]).includes(value);

/** 「会话记录在哪里」对话框：各来源的默认位置（改过配置目录的按改过的读）。 */
export const SESSION_SOURCE_PATHS: Record<SessionAppId, string[]> = {
  claude: ["~/.claude/projects"],
  codex: ["~/.codex/sessions", "~/.codex/archived_sessions"],
  gemini: ["~/.gemini/tmp/<project>/chats"],
  grokbuild: ["~/.grok/sessions", "~/.grok/archived_sessions"],
  opencode: ["~/.local/share/opencode"],
  openclaw: ["~/.openclaw/agents/<agent>/sessions"],
  hermes: ["~/.hermes/state.db", "~/.hermes/sessions"],
  pi: ["~/.pi/agent/sessions"],
  omp: ["~/.omp/agent/sessions"],
  mcode: ["~/.minimax"],
  kimi: ["~/.kimi-code/sessions"],
  dsh: ["~/.dsh/sessions/<project>/<session>/session.v*.jsonl[.zstd]"],
  agy: [
    "~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs",
  ],
};

/** MiniMax Code 的会话只能在 MiniMax Code 里删（后端也会拒绝）。 */
export const canDeleteSession = (session: SessionMeta) =>
  Boolean(session.sourcePath) &&
  !["mcode", "agy", "kimi", "dsh"].includes(session.providerId);

export interface SessionProjectGroup {
  key: string;
  projectDir: string | null;
  label: string;
  sessions: SessionMeta[];
  latest: number;
  /** The group of all scratch folders; `label` already says how many */
  temporary?: boolean;
  /** A family of run folders folded into one group (named after their shared folder): how many folders */
  folders?: number;
}

/** Folders with this many sessions or fewer count as one-off runs, and this many of them under one folder fold. */
const RUN_SESSIONS = 2;
const RUN_FAMILY = 4;
const FAMILY_KEY_PREFIX = "__run_family__:";

/**
 * The folders two and three levels above a run folder, the higher first, that could hold its family; never the root
 * or a home folder (a family folder has at least three names, like ~/work/benchmarks).
 */
const familyFolders = (projectDir: string) => {
  const separator = projectDir.includes("\\") ? "\\" : "/";
  const parts = projectDir.replace(/[\\/]+$/, "").split(/[\\/]/);
  return [3, 2]
    .filter((up) => parts.length - up >= 4)
    .map((up) => parts.slice(0, parts.length - up).join(separator));
};

export type SessionTimeBucket = "today" | "yesterday" | "thisWeek" | "earlier";

export interface SessionTimeGroup {
  bucket: SessionTimeBucket;
  sessions: SessionMeta[];
}

export const getSessionKey = (session: SessionMeta) =>
  `${session.providerId}:${session.sessionId}:${session.sourcePath ?? ""}`;

export const getSessionTime = (session: SessionMeta) =>
  session.lastActiveAt ?? session.createdAt ?? 0;

export const sortSessionsByTime = (sessions: SessionMeta[]) =>
  [...sessions].sort((a, b) => getSessionTime(b) - getSessionTime(a));

/** Codex / Grok Build 把归档的会话放在 archived_sessions 目录下。 */
export const isArchivedSession = (session: SessionMeta) =>
  (session.providerId === "codex" || session.providerId === "grokbuild") &&
  /[\\/]archived_sessions[\\/]/.test(session.sourcePath ?? "");

export const getBaseName = (value?: string | null) => {
  if (!value) return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  const normalized = trimmed.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || trimmed;
};

/** 家目录写成 ~，路径短一些。 */
export const shortenHomePath = (value: string) =>
  value
    .replace(/^\/Users\/[^/]+(?=\/|$)/, "~")
    .replace(/^\/home\/[^/]+(?=\/|$)/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, "~");

/** 「10月1日 08:12」这类短格式，跟随系统语言。 */
export const formatShortDateTime = (value?: number) => {
  if (!value) return "";
  return new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};

/** 阅读页里单条消息的时间：月日 + 时分，不是今年的再带上年份（如「10月1日 16:29」） */
export const formatMessageTime = (value?: number) => {
  if (!value) return "";
  const date = new Date(value);
  return date.toLocaleString(undefined, {
    ...(date.getFullYear() !== new Date().getFullYear()
      ? { year: "numeric" as const }
      : {}),
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};

export const formatClock = (value?: number) => {
  if (!value) return "";
  return new Date(value).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
};

export const formatRelativeTime = (
  value: number | undefined,
  t: (key: string, options?: Record<string, unknown>) => string,
) => {
  if (!value) return "";
  const now = Date.now();
  const diff = now - value;
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);

  if (minutes < 1) return t("sessionManager.justNow");
  if (minutes < 60) return t("sessionManager.minutesAgo", { count: minutes });
  if (hours < 24) return t("sessionManager.hoursAgo", { count: hours });
  if (days < 7) return t("sessionManager.daysAgo", { count: days });
  return new Date(value).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
};

export const formatSessionTitle = (session: SessionMeta) => {
  return (
    session.title ||
    getBaseName(session.projectDir) ||
    session.sessionId.slice(0, 8)
  );
};

/** 第二行的「最后：…」：summary 和标题相同时不写。 */
export const getSessionLastText = (session: SessionMeta) => {
  const summary = session.summary?.trim();
  if (!summary) return "";
  if (summary === formatSessionTitle(session).trim()) return "";
  return summary;
};

/**
 * 分组用的目录 key：去掉末尾分隔符；Windows 路径（盘符或 UNC 开头）不分大小写、
 * `/` 统一成 `\`，`D:\demo` 和 `d:/demo/` 归为同一组。只用来比较，显示仍用原路径。
 */
const getProjectDirKey = (projectDir: string) => {
  const isWindowsPath = /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/.test(projectDir);
  if (!isWindowsPath) return projectDir.replace(/(.)\/+$/, "$1");
  return projectDir
    .replace(/\//g, "\\")
    .replace(/(.)\\+$/, "$1")
    .toLowerCase();
};

/**
 * Groups sessions by project folder (across apps when "All apps" is picked). Groups go by their latest session; the
 * scratch folders fold into one group after the projects, unknown folders come last; sessions keep their order.
 */
export const groupSessionsByProject = (
  sessions: SessionMeta[],
  unknownDirectoryLabel: string,
  temporaryLabel: (folders: number) => string = (folders) =>
    `${folders} temporary folders`,
): SessionProjectGroup[] => {
  const groups = new Map<string, SessionProjectGroup>();
  const temporaryDirs = new Set<string>();

  sessions.forEach((session) => {
    const projectDir = session.projectDir?.trim() || null;
    const temporary = projectDir !== null && TEMPORARY_DIR.test(projectDir);
    if (temporary) temporaryDirs.add(getProjectDirKey(projectDir));
    const key = temporary
      ? TEMPORARY_PROJECT_DIR_KEY
      : projectDir
        ? getProjectDirKey(projectDir)
        : UNKNOWN_PROJECT_DIR_KEY;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        projectDir: temporary ? null : projectDir,
        label: projectDir
          ? getBaseName(projectDir) || projectDir
          : unknownDirectoryLabel,
        sessions: [],
        latest: 0,
        temporary: temporary || undefined,
      };
      groups.set(key, group);
    }
    group.sessions.push(session);
    group.latest = Math.max(group.latest, getSessionTime(session));
  });

  const temporaryGroup = groups.get(TEMPORARY_PROJECT_DIR_KEY);
  if (temporaryGroup) temporaryGroup.label = temporaryLabel(temporaryDirs.size);

  // Run folders (a benchmark's runs, a batch of worktrees): many folders with a session or two each under one folder
  // would bury the projects, so they fold into one group named after the highest folder that holds enough of them
  const runs = Array.from(groups.values()).filter(
    (group) =>
      group.projectDir &&
      !group.temporary &&
      group.sessions.length <= RUN_SESSIONS,
  );
  const held = new Map<string, number>();
  runs.forEach((group) =>
    familyFolders(group.projectDir!).forEach((folder) => {
      const key = getProjectDirKey(folder);
      held.set(key, (held.get(key) ?? 0) + 1);
    }),
  );
  runs.forEach((group) => {
    const folder = familyFolders(group.projectDir!).find(
      (candidate) => (held.get(getProjectDirKey(candidate)) ?? 0) >= RUN_FAMILY,
    );
    if (!folder) return;
    const key = FAMILY_KEY_PREFIX + getProjectDirKey(folder);
    const family = groups.get(key) ?? {
      key,
      projectDir: folder,
      label: getBaseName(folder) || folder,
      sessions: [],
      latest: 0,
      folders: 0,
    };
    family.sessions.push(...group.sessions);
    family.latest = Math.max(family.latest, group.latest);
    family.folders = (family.folders ?? 0) + 1;
    groups.set(key, family);
    groups.delete(group.key);
  });
  groups.forEach((group) => {
    if (group.folders)
      group.sessions.sort((a, b) => getSessionTime(b) - getSessionTime(a));
  });

  // Folders with the same name (every run's ws/, several app/) would read as one project: name those with their
  // parent folder too
  const named = new Map<string, number>();
  groups.forEach((group) => {
    if (group.projectDir)
      named.set(group.label, (named.get(group.label) ?? 0) + 1);
  });
  groups.forEach((group) => {
    if (group.projectDir && (named.get(group.label) ?? 0) > 1) {
      const parts = group.projectDir
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .filter(Boolean);
      group.label = parts.slice(-2).join("/") || group.label;
    }
  });

  // Projects, then folded run folders, then scratch folders, then sessions without a folder
  const rank = (group: SessionProjectGroup) =>
    group.folders ? 1 : group.temporary ? 2 : group.projectDir === null ? 3 : 0;
  return Array.from(groups.values()).sort(
    (a, b) => rank(a) - rank(b) || b.latest - a.latest,
  );
};

const startOfDay = (value: number) => {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

/** 本周从周一算起。 */
export const getSessionTimeBucket = (
  value: number,
  now = Date.now(),
): SessionTimeBucket => {
  const today = startOfDay(now);
  const day = startOfDay(value);
  if (day >= today) return "today";
  const yesterday = startOfDay(today - 12 * 3600000);
  if (day >= yesterday) return "yesterday";
  const weekday = (new Date(today).getDay() + 6) % 7; // 周一 = 0
  const weekStart = startOfDay(today - weekday * 86400000 + 12 * 3600000);
  return day >= weekStart ? "thisWeek" : "earlier";
};

/** 按时间平铺：今天 / 昨天 / 本周 / 更早（传入的会话已按时间倒序）。 */
export const groupSessionsByTime = (
  sessions: SessionMeta[],
  now = Date.now(),
): SessionTimeGroup[] => {
  const order: SessionTimeBucket[] = [
    "today",
    "yesterday",
    "thisWeek",
    "earlier",
  ];
  const buckets = new Map<SessionTimeBucket, SessionMeta[]>();
  sessions.forEach((session) => {
    const bucket = getSessionTimeBucket(getSessionTime(session), now);
    const list = buckets.get(bucket) ?? [];
    list.push(session);
    buckets.set(bucket, list);
  });
  return order
    .filter((bucket) => buckets.has(bucket))
    .map((bucket) => ({ bucket, sessions: buckets.get(bucket)! }));
};

/** 进入项目目录成功后才恢复会话。Windows PowerShell 5.1 不支持 &&。 */
export const buildCdResumeCommand = (
  projectDir: string,
  command: string,
  windows: boolean,
) => {
  if (windows) {
    // PowerShell 也把弯单引号当作引号。-LiteralPath 让方括号等按原样匹配。
    const dir = projectDir.replace(/['\u2018-\u201b]/g, "$&$&");
    return `if (Set-Location -LiteralPath '${dir}' -PassThru) { ${command} }`;
  }
  return `cd '${projectDir.replace(/'/g, `'\\''`)}' && ${command}`;
};

export const highlightText = (text: string, query: string): ReactNode => {
  if (!query) return text;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(${escaped})`, "gi"));
  if (parts.length === 1) return text;
  return parts.map((part, i) =>
    i % 2 === 1
      ? createElement(
          "mark",
          {
            key: i,
            className: "rounded-sm bg-warning-soft px-0.5 text-inherit",
          },
          part,
        )
      : part,
  );
};

export const countMatches = (text: string, query: string) => {
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;
  const haystack = text.toLowerCase();
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at >= 0) {
    count += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
};
