export type ProviderCategory =
  | "official" // the client's own maker
  | "cn_official" // an open model's own maker
  | "cloud_provider" // a cloud (AWS Bedrock and the like)
  | "aggregator" // a site that resells many
  | "third_party" // another provider
  | "custom" // the person's own address
  | "local"; // a server on this computer (Ollama, LM Studio and the like)

/**
 * A model source (card) of a client, as the database keeps it. Typed here is what the page reads; a card carries more
 * (what an earlier version saved with it), and the page sends back the card it was given.
 */
export interface Provider {
  id: string;
  name: string;
  /** The client's settings on this source: for Claude Code its settings.json, for Codex `{ auth, config }` */
  settingsConfig: Record<string, any>;
  category?: ProviderCategory;
  sortIndex?: number;
  meta?: ProviderMeta;
  /** How a session starts on it, as the backend works it out (`shoal_sources::card::kind`) */
  kind?: SourceKind;
}

/**
 * `own`: the client as it is on this computer, its own sign-in and settings; `key`: the card's own address, key and
 * models, for that session alone; `unavailable`: it needed the old app's router, an account the old app managed or a
 * switch of the client's own files, and is never started.
 */
export type SourceKind = "own" | "key" | "unavailable";

/** A card's usage query: a coding plan's quota, or a balance */
export interface UsageScript {
  enabled: boolean;
  templateType?:
    | "custom"
    | "general"
    | "newapi"
    | "sub2api"
    | "github_copilot"
    | "token_plan"
    | "balance"
    | "official_subscription";
  /** Minutes between queries; 0 for none */
  autoQueryInterval?: number;
}

// 单个套餐用量数据
export interface UsageData {
  planName?: string; // 套餐名称（可选）
  extra?: string; // 扩展字段，可自由补充需要展示的文本（可选）
  isValid?: boolean; // 套餐是否有效（可选）
  invalidMessage?: string; // 失效原因说明（可选，当 isValid 为 false 时显示）
  total?: number; // 总额度（可选）
  used?: number; // 已用额度（可选）
  remaining?: number; // 剩余额度（可选）
  unit?: string; // 单位（可选）
}

// 用量查询结果（支持多套餐）
export interface UsageResult {
  success: boolean;
  data?: UsageData[]; // 改为数组，支持返回多个套餐
  error?: string;
}

export type AuthBindingSource = "provider_config" | "managed_account";

export interface AuthBinding {
  source: AuthBindingSource;
  authProvider?: string;
  accountId?: string;
}

// 供应商元数据（字段名与后端一致，保持 snake_case）
export interface ProviderMeta {
  usage_script?: UsageScript;
  /** The format the address speaks; one that is not the client's own needed the router */
  apiFormat?:
    | "anthropic"
    | "openai_chat"
    | "openai_responses"
    | "gemini_native";
  authBinding?: AuthBinding;
  /** The address is a whole endpoint, used as it is: only the router could */
  isFullUrl?: boolean;
  /** Names a managed OAuth account's card (`isOAuthProviderType`) */
  providerType?: string;
  /** The Copilot account of an early card */
  githubAccountId?: string;
  claudeDesktopMode?: "direct" | "proxy";
}

// 主页面显示的应用配置
export interface VisibleApps {
  claude: boolean;
  "claude-desktop": boolean;
  codex: boolean;
  gemini: boolean;
  grokbuild: boolean;
  opencode: boolean;
  openclaw: boolean;
  hermes: boolean;
  pi: boolean;
  mcode: boolean;
  kimi: boolean;
  dsh?: boolean;
  agy: boolean;
  omp: boolean;
  copilot?: boolean;
  "qwen-code"?: boolean;
  cursor?: boolean;
}

/** 用量金额的显示方式；对应 Rust `UsageDisplaySettings`。值由前端校验兜底。 */
export interface UsageDisplaySettings {
  /** 显示币种（见 `DISPLAY_CURRENCIES`），缺省为 USD */
  currency?: string;
  /** 1 美元折多少目标币种，按币种存 */
  exchangeRates?: Record<string, number>;
  /** The old sidebar Today picker. The sidebar no longer shows today's usage (it is under Tools · Usage); the backend still keeps the field */
  sidebarTodayItems?: string[];
  /** 请求日志列显隐：只存用户改过的列（列 id → 是否显示） */
  requestLogColumns?: Record<string, boolean>;
  /** 用量趋势图的样式（见 `TREND_CHART_TYPES`），缺省为柱形图 */
  trendChartType?: string;
}

// 应用设置类型（用于设置对话框与 Tauri API）
// 存储在本地 ~/.shoal-workbench/settings.json，不随数据库同步
/**
 * The app's settings, as the page reads and saves them (`~/.shoal-workbench/settings.json`). The file may hold more
 * (what an earlier version kept): the page sends back what it was given, so those stay.
 */
export interface Settings {
  /** Show the icon in the system tray (the macOS menu bar) */
  showInTray: boolean;
  /** Closing the window keeps the app in the tray instead of quitting */
  minimizeToTrayOnClose: boolean;
  /** Draw the window's buttons in the app (Linux) */
  useAppWindowControls?: boolean;
  launchOnStartup?: boolean;
  /** Start without showing the main window */
  silentStartup?: boolean;
  usageDashboardRefreshIntervalMs?: number;
  /** The currency and rates amounts are shown in (stored amounts are always US dollars) */
  usageDisplay?: UsageDisplaySettings;
  /** Scan session logs for usage on a timer (on by default); off, only when asked */
  sessionAutoSyncEnabled?: boolean;
  /** Look for new versions of the installed clients at startup (off by default) */
  checkToolUpdatesOnStartup?: boolean;
  /** Notify when a session in the app waits and the app is not in front (on by default) */
  notifyWhenWaiting?: boolean;
  /** What a Claude Code session asks leave for can be allowed or denied on Now, in the side bar, the tray and the notification (on by default) */
  answerOutsideTerminal?: boolean;
  /** Say so when you wrote to one of this computer's agents on the web and no session of it runs here (on by default) */
  notifyPickUp?: boolean;
  /** Keep the computer from idle sleep while a task taken from the site is at work (on by default; macOS) */
  keepAwake?: boolean;
  /** Mark a local project's route folders trusted in the client before a session starts there (on by default) */
  trustLocalProjects?: boolean;
  /** How each client's plan is read, by client id: `credential` asks its vendor with the client's sign-in; a client not listed is read from what it reports itself */
  quotaReadWays?: Record<string, "client" | "credential">;
  /** Quota notices and the keep line, read by the shell too: a notification when a window runs low (on by default); what spare time is for (`ask` lists what fits and says when a window is about to reset with quota unused; `off`); the share of every window kept for yourself (20 by default) */
  quotaNotices?: { low?: boolean; spare?: "ask" | "off"; keep?: number };
  /** The tray icon opens a native menu, not the panel (macOS and Windows; Linux always has the menu) */
  nativeTrayMenu?: boolean;
  /** The first-run welcome was seen */
  firstRunNoticeConfirmed?: boolean;
  /** "en" or "zh"; a language an earlier version saved reads as one of them (`languageOf`) */
  language?: string;
  /** Quota windows say what is left, or what is used (left by default; balances are not affected) */
  quotaDisplay?: "left" | "used";

  /** The clients listed (all by default) */
  visibleApps?: VisibleApps;
  /** The clients' order (ids, written after dragging; one missing goes back by the default order) */
  appOrder?: string[];

  // A config folder per client, when it is not the default one
  claudeConfigDir?: string;
  codexConfigDir?: string;
  geminiConfigDir?: string;
  grokConfigDir?: string;
  opencodeConfigDir?: string;
  openclawConfigDir?: string;
  hermesConfigDir?: string;
  piConfigDir?: string;
  ompConfigDir?: string;
}

export interface SessionMeta {
  providerId: string;
  sessionId: string;
  title?: string;
  summary?: string;
  projectDir?: string | null;
  createdAt?: number;
  lastActiveAt?: number;
  sourcePath?: string;
  resumeCommand?: string;
}

// ─── 会话阅读页数据模型（对应 Rust session_manager/model.rs） ───

export type ToolKind =
  | "shell"
  | "read"
  | "search"
  | "edit"
  | "write"
  | "web"
  | "mcp"
  | "agent"
  | "ask"
  | "todo"
  | "other";

export type ToolStatus =
  | "success"
  | "error"
  | "interrupted"
  | "pending"
  | "unknown";

export type EventKind =
  | "aborted"
  | "compaction"
  | "model_change"
  | "thinking_level"
  | "hook"
  | "pr_link"
  | "slash_command"
  | "info"
  | "error"
  | "sub_agent"
  | "other";

/** 大内容的「按需取」引用：前端不解析，原样回传给后端 */
export type ContentRef =
  | { kind: "jsonl"; offset: number; len: number; pointer: string }
  | {
      kind: "sqlite";
      table: string;
      id: string;
      column: string;
      pointer: string;
    }
  | { kind: "file"; relPath: string; pointer: string }
  | { kind: "sidecar"; relPath: string };

export type ImageSource =
  | { kind: "inline"; content: ContentRef }
  | { kind: "local_file"; path: string };

export interface ImageRef {
  source: ImageSource;
  mediaType: string;
  /** 解码后的字节数估算 */
  size: number;
  alt?: string;
}

export interface DiffFile {
  path: string;
  op: "add" | "update" | "delete" | "rename";
  added: number;
  removed: number;
}

export interface DiffSummary {
  files: DiffFile[];
  added: number;
  removed: number;
  full?: ContentRef;
}

export interface TextBlock {
  type: "text";
  /** 正文；带 full 时只是预览（超长注入文本） */
  text: string;
  full?: ContentRef;
}

export interface ThinkingBlock {
  type: "thinking";
  /** 可见正文的预览；可能为空（加密/只有签名） */
  text: string;
  summary?: string;
  redacted?: boolean;
  durationMs?: number;
  full?: ContentRef;
}

export interface ToolCallBlock {
  type: "tool_call";
  /** 与 ToolResultBlock.callId 配对 */
  id: string;
  rawName: string;
  kind: ToolKind;
  title: string;
  detail?: string;
  server?: string;
  inputPreview: string;
  inputTotalLen: number;
  inputFull?: ContentRef;
  diff?: DiffSummary;
  byUser?: boolean;
}

export interface ToolResultBlock {
  type: "tool_result";
  /** 为空串表示源数据没有配对信息，显示为通用「工具输出」 */
  callId: string;
  status: ToolStatus;
  preview: string;
  totalLen: number;
  lineCount: number;
  truncated: boolean;
  full?: ContentRef;
  exitCode?: number;
  durationMs?: number;
  images?: ImageRef[];
  savedPath?: string;
}

export interface ImageBlock {
  type: "image";
  image: ImageRef;
}

export interface EventBlock {
  type: "event";
  kind: EventKind;
  /** 说明；带 full 时只是预览（压缩摘要等长文本） */
  text?: string;
  url?: string;
  full?: ContentRef;
}

export interface StepBlock {
  type: "step";
  phase: "start" | "finish";
  tokens?: number;
  costUsd?: number;
  reason?: string;
}

export type SessionBlock =
  | TextBlock
  | ThinkingBlock
  | ToolCallBlock
  | ToolResultBlock
  | ImageBlock
  | EventBlock
  | StepBlock;

export interface MessageMeta {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  durationMs?: number;
  stopReason?: string;
}

export interface SessionMessage {
  role: string;
  /**
   * 旧格式的纯文本内容：只有 blocks 缺失时（旧后端）才下发，
   * 有 blocks 时前端一律从 blocks 推导（见 reader/turns.ts `messageText`）
   */
  content?: string;
  ts?: number;
  id?: string;
  turnId?: string;
  injected?: boolean;
  /** 旧后端 / 尚未迁移的解析器会省略 → 前端按 content 兜底 */
  blocks?: SessionBlock[];
  meta?: MessageMeta;
}

export interface TurnIndex {
  turnId: string;
  firstMessageIndex: number;
  lastMessageIndex: number;
  questionPreview: string;
  ts?: number;
  stepCount: number;
  errorCount: number;
  hasFinalReply: boolean;
  aborted: boolean;
}

export type TranscriptChunk =
  | {
      type: "header";
      total: number;
      turns: TurnIndex[];
      cached: boolean;
      parseMs: number;
    }
  | { type: "messages"; start: number; messages: SessionMessage[] }
  | { type: "done"; payloadBytes: number }
  | { type: "error"; message: string };
