import type { AppId } from "@/lib/api/types";
import type { Provider, SessionMessage, SessionMeta, Settings } from "@/types";

const deepClone = <T>(value: T): T => structuredClone(value);

type ProvidersByApp = Partial<Record<AppId, Record<string, Provider>>>;

const createDefaultProviders = (): ProvidersByApp => ({
  claude: {
    "claude-1": {
      id: "claude-1",
      name: "Claude Default",
      settingsConfig: {},
      category: "official",
      sortIndex: 0,
      kind: "own",
    },
    "claude-2": {
      id: "claude-2",
      name: "Claude Custom",
      settingsConfig: {},
      category: "custom",
      sortIndex: 1,
      kind: "key",
    },
  },
  codex: {
    "codex-1": {
      id: "codex-1",
      name: "Codex Default",
      settingsConfig: {},
      category: "official",
      sortIndex: 0,
      kind: "own",
    },
    "codex-2": {
      id: "codex-2",
      name: "Codex Secondary",
      settingsConfig: {},
      category: "custom",
      sortIndex: 1,
      kind: "key",
    },
  },
  gemini: {
    "gemini-1": {
      id: "gemini-1",
      name: "Gemini Default",
      settingsConfig: {
        env: {
          GEMINI_API_KEY: "test-key",
          GOOGLE_GEMINI_BASE_URL: "https://generativelanguage.googleapis.com",
        },
      },
      category: "official",
      sortIndex: 0,
      kind: "key",
    },
  },
});

const createDefaultSettings = (): Settings => ({
  showInTray: true,
  minimizeToTrayOnClose: true,
  claudeConfigDir: "/default/claude",
  codexConfigDir: "/default/codex",
  language: "zh",
});

let providers = createDefaultProviders();
let settingsState = createDefaultSettings();
const sessionMessageKey = (providerId: string, sourcePath: string) =>
  `${providerId}:${sourcePath}`;

const createDefaultSessions = (): SessionMeta[] => {
  const now = Date.now();
  return [
    {
      providerId: "codex",
      sessionId: "codex-session-1",
      title: "Codex Session One",
      summary: "Codex summary",
      projectDir: "/mock/codex",
      createdAt: now - 2000,
      lastActiveAt: now - 1000,
      sourcePath: "/mock/codex/session-1.jsonl",
      resumeCommand: "codex resume codex-session-1",
    },
    {
      providerId: "claude",
      sessionId: "claude-session-1",
      title: "Claude Session One",
      summary: "Claude summary",
      projectDir: "/mock/claude",
      createdAt: now - 4000,
      lastActiveAt: now - 3000,
      sourcePath: "/mock/claude/session-1.jsonl",
      resumeCommand: "claude --resume claude-session-1",
    },
  ];
};

const createDefaultSessionMessages = (): Record<string, SessionMessage[]> => ({
  [sessionMessageKey("codex", "/mock/codex/session-1.jsonl")]: [
    {
      role: "user",
      content: "First codex message",
      ts: Date.now() - 1000,
    },
  ],
  [sessionMessageKey("claude", "/mock/claude/session-1.jsonl")]: [
    {
      role: "user",
      content: "First claude message",
      ts: Date.now() - 3000,
    },
  ],
});

let sessionsState = createDefaultSessions();
let sessionMessagesState = createDefaultSessionMessages();

// A deep link the backend holds until the page has handled it
let pendingDeepLink: { id: number; link: unknown } | null = null;
let nextPendingDeepLinkId = 1;

export const setPendingDeepLink = (link: unknown) => {
  pendingDeepLink = { id: nextPendingDeepLinkId++, link };
};

export const peekPendingDeepLink = () => pendingDeepLink;

export const ackPendingDeepLink = (id: number) => {
  if (pendingDeepLink?.id === id) pendingDeepLink = null;
};

export const resetProviderState = () => {
  pendingDeepLink = null;
  providers = createDefaultProviders();
  sessionsState = createDefaultSessions();
  sessionMessagesState = createDefaultSessionMessages();
  settingsState = createDefaultSettings();
};

export const getProviders = (appType: AppId) =>
  deepClone(providers[appType] ?? {});

export const setProviders = (
  appType: AppId,
  data: Record<string, Provider>,
) => {
  providers[appType] = deepClone(data);
};

export const updateProvider = (appType: AppId, provider: Provider) => {
  const list = providers[appType];
  if (!list?.[provider.id]) return;
  list[provider.id] = deepClone(provider);
};

export const deleteProvider = (appType: AppId, providerId: string) => {
  delete providers[appType]?.[providerId];
};

export const getSettings = () => deepClone(settingsState);

export const setSettings = (data: Partial<Settings>) => {
  settingsState = { ...settingsState, ...data };
};

export const listSessions = () => deepClone(sessionsState) as SessionMeta[];

export const getSessionMessages = (providerId: string, sourcePath: string) =>
  deepClone(
    sessionMessagesState[sessionMessageKey(providerId, sourcePath)] ?? [],
  ) as SessionMessage[];

export const deleteSession = (
  providerId: string,
  sessionId: string,
  sourcePath: string,
) => {
  sessionsState = sessionsState.filter(
    (session) =>
      !(
        session.providerId === providerId &&
        session.sessionId === sessionId &&
        session.sourcePath === sourcePath
      ),
  );
  delete sessionMessagesState[sessionMessageKey(providerId, sourcePath)];
  return true;
};

/** Adds sessions on top of the defaults: a client joins the sidebar once it has a session here. */
export const addSessions = (sessions: SessionMeta[]) => {
  sessionsState = [...sessionsState, ...deepClone(sessions)] as SessionMeta[];
};

export const setSessionFixtures = (
  sessions: SessionMeta[],
  messages: Record<string, SessionMessage[]>,
) => {
  sessionsState = deepClone(sessions) as SessionMeta[];
  sessionMessagesState = deepClone(messages) as Record<
    string,
    SessionMessage[]
  >;
};
