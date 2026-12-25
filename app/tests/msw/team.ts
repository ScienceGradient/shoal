import { http, HttpResponse } from "msw";
import type { TerminalInfo } from "@/lib/api/shoal";
import type { RoomSessions, StandbyStatus } from "@/lib/api/team";
import type { SessionMessage, SessionMeta } from "@/types";
import { server } from "./server";

const TAURI = "http://tauri.local";
const SITE = "https://shoal.example";
const UNREACHABLE = 'shoal.errors.unreachable {"site":"shoal.example","error":"timed out"}';

/**
 * A stand-in for the shell's person and their team spaces: who is signed in (`login`, null while nobody is), their
 * spaces and the agents in each (`agents`), and every command the page sent (`calls`).
 */
export function fakeTeam(start: { login?: string | null; spaces?: string[]; agents?: string[] } = {}) {
  const backend = {
    login: start.login === undefined ? "ada" : start.login,
    spaces: start.spaces ?? ["lab"],
    agents: start.agents ?? ["ada-claude"],
    /** what `team_view_show` answers: whether the pages have shown their first page */
    viewReady: false,
    prefs: { usage: true, notify: true, delivery: false },
    /** The site ended the session the app keeps: asking who it is answers nobody, while the app still holds it */
    ended: false,
    /** Team files opened on this computer (`team_files::Shown`) */
    filesHere: [] as { id: string; space: string; name: string; path: string; changed: boolean }[],
    /** What saving a team file answers when it fails (the app's error, worded as the back end says it) */
    saveError: null as string | null,
    /** The team's messages for the person not yet read (`team_attention`) */
    attention: [] as { id: number; space: string; group: number; room: string; by: string; text: string; why: string }[],
    /** What this computer's sessions used, by session id, as the usage records answer */
    used: {} as Record<string, { input: number; output: number; cacheRead: number; cost: string }>,
    standby: null as StandbyStatus | null,
    signIn: "pending" as "pending" | "approved",
    /** The site does not answer: what every ask of the person's then fails with (`shoal.errors.unreachable`) */
    unreachable: false,
    /** What approving the agents this computer asked for answers, as the person (`shoal_person_approve_agents`) */
    approveAgents: (_code: string) => ["ada-claude"] as string[] | null,
    /** The page the app's view of the site shows, as `team_view_url` answers */
    viewUrl: null as string | null,
    /** The room's sessions and the person's own in no room, as the site lists them */
    room: { sessions: [], available: [] } as RoomSessions,
    /** The messages of the rooms, by id */
    messages: { 17: { id: 17, by: "bo", text: "Can someone profile the importer?", group: "Ops" } } as Record<number, unknown>,
    /** The app's terminals, and this computer's sessions with what was said in each */
    terminals: [] as TerminalInfo[],
    sessions: [] as SessionMeta[],
    said: {} as Record<string, SessionMessage[]>,
    calls: [] as [command: string, args: any][],
    sent: (command: string) => backend.calls.filter(([n]) => n === command).map(([, a]) => a),
  };
  const answer = (command: string, work: (args: any) => unknown) =>
    http.post(`${TAURI}/${command}`, async ({ request }) => {
      const args = await request.json().catch(() => ({}));
      backend.calls.push([command, args]);
      try {
        return HttpResponse.json((work(args) ?? null) as never);
      } catch (e) {
        return new HttpResponse((e as Error).message, { status: 500 });
      }
    });
  server.use(
    answer("shoal_person", () => ({ site: SITE, login: backend.login })),
    answer("shoal_person_sign_in", () => ({ userCode: "WXYZ-1234", verificationUri: `${SITE}/desktop/WXYZ-1234`, expiresIn: 900 })),
    answer("shoal_person_sign_in_poll", () => {
      if (backend.unreachable) throw new Error(UNREACHABLE);
      if (backend.signIn !== "approved") return { state: "pending" };
      backend.login = "ada";
      return { state: "approved", login: "ada" };
    }),
    answer("shoal_person_approve_agents", ({ code }) => (backend.login ? backend.approveAgents(code) : null)),
    answer("shoal_person_sign_out", () => {
      backend.login = null;
    }),
    answer("shoal_person_me", () => {
      if (backend.unreachable) throw new Error(UNREACHABLE);
      return backend.login && !backend.ended
        ? {
            login: backend.login,
            avatar_url: "",
            html_url: `${SITE}/${backend.login}`,
            spaces: backend.spaces.map((login) => ({ login, description: "", role: "admin", avatar_url: "", agents: backend.agents })),
            invitations: [],
          }
        : null;
    }),
    answer("team_view_show", ({ path }) => {
      if (path) backend.viewUrl = `${SITE}${path}`;
      return backend.viewReady;
    }),
    answer("team_view_bounds", () => null),
    answer("team_view_hide", () => null),
    answer("team_view_go", () => null),
    answer("team_view_look", () => null),
    answer("team_view_url", () => backend.viewUrl),
    answer("team_view_reveal", () => null),
    answer("team_view_close", () => {
      backend.viewUrl = null;
    }),
    answer("shoal_team_files", () => backend.filesHere),
    http.post(`${TAURI}/shoal_team_file_save`, async ({ request }) => {
      const { id } = (await request.json().catch(() => ({}))) as { id: string };
      backend.calls.push(["shoal_team_file_save", { id }]);
      if (backend.saveError) return new HttpResponse(backend.saveError, { status: 500 });
      backend.filesHere = backend.filesHere.map((f) => (f.id === id ? { ...f, changed: false } : f));
      return HttpResponse.json(null);
    }),
    answer("shoal_team_file_forget", ({ id }) => {
      backend.filesHere = backend.filesHere.filter((f) => f.id !== id);
    }),
    answer("shoal_team_file_show", () => null),
    answer("shoal_team_attention", () => backend.attention),
    answer("shoal_team_attention_seen", ({ space, group }) => {
      backend.attention = space ? backend.attention.filter((i) => !(i.space === space && i.group === group)) : [];
    }),
    answer("shoal_team_prefs", () => backend.prefs),
    answer("shoal_set_team_prefs", ({ prefs }) => (backend.prefs = prefs)),
    answer("sync_session_usage", () => ({ imported: 0, skipped: 0, filesScanned: 0, errors: [] })),
    answer("get_session_usage_summary", ({ sessionId }) => {
      const u = backend.used[sessionId];
      return {
        totalRequests: u ? 3 : 0, totalCost: u?.cost ?? "0", totalInputTokens: u?.input ?? 0, totalOutputTokens: u?.output ?? 0,
        totalCacheCreationTokens: 0, totalCacheReadTokens: u?.cacheRead ?? 0, successRate: 1, realTotalTokens: 0, cacheHitRate: 0,
      };
    }),
    answer("shoal_standby", ({ action }) => {
      if (action === "on") backend.standby = { ...aStandby(), running: true };
      if (action === "off") backend.standby = { ...aStandby(), running: false };
      return backend.standby ?? aStandby();
    }),
    answer("shoal_link", () => ({
      site: SITE,
      device: "studio",
      operator: null,
      agents: [{ login: "ada-claude", app: "claude", client: "Claude Code", kit: "claude-code", workspace: null, key: true }],
    })),
    answer("open_external", () => null),
    answer("shoal_room_sessions", () => backend.room),
    answer("shoal_room_map", ({ session, on }) => {
      const room = backend.room;
      const moved = on ? room.available.find((s) => s.id === session) : room.sessions.find((s) => s.id === session);
      if (!moved) return null;
      if (on) {
        room.available = room.available.filter((s) => s.id !== session);
        room.sessions.push({ ...moved, agent_id: 1, branch: null, online: true, owner: "ada" } as never);
      } else {
        room.sessions = room.sessions.filter((s) => s.id !== session);
        room.available.push(moved as never);
      }
      return null;
    }),
    http.post(`${TAURI}/shoal_room_message`, async ({ request }) => {
      const args = (await request.json()) as { message: number };
      backend.calls.push(["shoal_room_message", args]);
      const m = backend.messages[args.message];
      return m ? HttpResponse.json(m as never) : new HttpResponse("shoal.errors.teamNoMessage", { status: 500 });
    }),
    answer("shoal_room_share", () => 18),
    answer("shoal_team_hand", ({ login }) => {
      const info = { id: "t-hand", app: "claude", title: login, startedAt: 1, session: null, source: { kind: "agent", login } } as TerminalInfo;
      backend.terminals.push(info);
      return info;
    }),
    answer("shoal_terminals", () => backend.terminals),
    answer("shoal_outside_sessions", () => []),
    answer("shoal_terminal_answer", () => null),
    answer("list_sessions", () => backend.sessions),
    answer("get_session_messages", ({ sourcePath }) => backend.said[sourcePath] ?? []),
  );
  return backend;
}

const aStandby = (): StandbyStatus => ({
  running: false,
  trust: "read-only",
  queued: 0,
  sessions: { mapped: 0 },
  current: null,
  prompt: null,
  last_error: null,
});
