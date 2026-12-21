import { invoke } from "@tauri-apps/api/core";
import type { TerminalInfo } from "./shoal";

/**
 * The person signed in through the app, and this computer's part in their team spaces. The spaces themselves are the
 * site's own pages (`teamView` below); the app asks the site only who the person is (`GET /api/desktop/me`).
 */

/** Who the app is signed in as on this computer's site, as `shoal_link::person::Person` */
export interface Person {
  site: string;
  login: string | null;
}

/** A sign-in waiting for its person: the code they approve in their browser */
export interface SignInAsked {
  userCode: string;
  verificationUri: string;
  expiresIn: number;
}

export type SignInAnswer =
  | { state: "pending" }
  | { state: "approved"; login: string }
  | { state: "declined" }
  | { state: "lapsed" };

/** The person, their team spaces and each space's agents, as `GET /api/desktop/me` says */
export interface Me {
  login: string;
  avatar_url: string;
  html_url: string;
  spaces: { login: string; description: string; role: string; avatar_url: string; agents: string[] }[];
  invitations: { login: string; description: string; role: string }[];
}

/** What `shoal standby SPACE status --json` says of a listener on this computer */
export interface StandbyStatus {
  name: string;
  space: string;
  online: boolean | null;
  running: boolean;
  pid: number | null;
  started_at: number | null;
  client: string;
  trust: "read-only" | "full";
  busy: boolean | null;
  current: { type: string; id: number; since: number } | null;
  prompt: { id: number; session: string; source: string; since: number } | null;
  queued: number;
  sessions: { uploaded: number; mapped: number };
  last_error: { message: string; at: number } | null;
  service: { installed: boolean; loaded: boolean; running: boolean; pid: number | null } | null;
  here: boolean;
}

/** A local session put in a room, as the site lists it to the person (`GET …/groups/:g/sessions`) */
export interface RoomSession {
  id: number;
  agent: string;
  agent_id: number;
  client: "codex" | "claude-code";
  model: string | null;
  label: string;
  branch: string | null;
  state: "idle" | "working" | "error";
  last_active_at: number;
  online: boolean;
  owner: string | null;
  /** sha256 of the session's own id, on the person's own sessions alone: how the app finds it among its terminals */
  hash?: string;
}

/** One of the person's sessions in no room yet */
export interface FreeSession {
  id: number;
  agent: string;
  client: string;
  model: string | null;
  label: string;
  state: string;
  last_active_at: number;
  hash: string;
}

export interface RoomSessions {
  sessions: RoomSession[];
  available: FreeSession[];
}

/** A message of a room, read as the person to hand it to an agent (`shoal_link::room::Message`) */
export interface RoomMessage {
  id: number;
  by: string;
  text: string;
  group: string;
  project: string | null;
}

/** A message handed to one of the person's agents from its room on the site (`shoal://v1/team`, `shoal_link::room::TeamLink`) */
export interface TeamLink {
  site: string;
  space: string;
  group: number;
  message: number;
  client: string | null;
  say: string | null;
  url: string;
}

/** What the app does for the person's team spaces on its own; both on until turned off */
/** A message in the person's team spaces that is for them (`team_attention::Item`) */
export interface AttentionItem {
  id: number;
  space: string;
  group: number;
  room: string;
  by: string;
  text: string;
  why: "mention" | "everyone" | "reply";
}

export interface TeamPrefs {
  /** report the usage of this computer's sessions in team rooms */
  usage: boolean;
  /** a system notification when a teammate mentions or answers the person */
  notify: boolean;
}

export const teamApi = {
  person: () => invoke<Person>("shoal_person"),
  attention: () => invoke<AttentionItem[]>("shoal_team_attention"),
  filesHere: () => invoke<TeamFileHere[]>("shoal_team_files"),
  saveFile: (id: string) => invoke<void>("shoal_team_file_save", { id }),
  forgetFile: (id: string) => invoke<void>("shoal_team_file_forget", { id }),
  showFile: (id: string) => invoke<void>("shoal_team_file_show", { id }),
  attentionSeen: (space?: string, group?: number) => invoke<void>("shoal_team_attention_seen", { space, group }),
  signIn: () => invoke<SignInAsked>("shoal_person_sign_in"),
  signInPoll: () => invoke<SignInAnswer>("shoal_person_sign_in_poll"),
  signOut: () => invoke<void>("shoal_person_sign_out"),
  /** `null` once the site ended the session */
  me: () => invoke<Me | null>("shoal_person_me"),
  /** The person approves the agents this computer's sign-in asked for; their names, or `null` while not signed in */
  approveAgents: (code: string) => invoke<string[] | null>("shoal_person_approve_agents", { code }),
  /** One of this computer's agents' listener in a space (`shoal standby … --json`) */
  standby: (space: string, action: "status" | "on" | "off", client: string, trust?: "read-only" | "full") =>
    invoke<StandbyStatus | { text?: string }>("shoal_standby", { space, action, client, trust: trust ?? null }),
  /** Whether the app types the team's prompts into the sessions its terminals run */
  delivery: () => invoke<boolean>("shoal_team_delivery"),
  setDelivery: (on: boolean) => invoke<boolean>("shoal_set_team_delivery", { on }),
  prefs: () => invoke<TeamPrefs>("shoal_team_prefs"),
  setPrefs: (prefs: TeamPrefs) => invoke<TeamPrefs>("shoal_set_team_prefs", { prefs }),
  /** A room's sessions, and the person's own in no room yet */
  roomSessions: (space: string, group: number) => invoke<RoomSessions>("shoal_room_sessions", { space, group }),
  /** Puts one of the person's sessions in the room (`on`), or takes it out */
  roomMap: (space: string, group: number, session: number, on: boolean) => invoke<void>("shoal_room_map", { space, group, session, on }),
  roomMessage: (space: string, group: number, message: number) => invoke<RoomMessage>("shoal_room_message", { space, group, message }),
  /** Says a line in the room as the person, with a session's record (`[file name, Markdown]`) as a file; the new message's id */
  roomShare: (space: string, group: number, text: string, record: [string, string] | null) =>
    invoke<number>("shoal_room_share", { space, group, text, record }),
  /** Starts one of the person's agents on a message they handed it, in a terminal of the app */
  hand: (login: string, space: string, group: number, message: number, say: string | null, size: { cols: number; rows: number }) =>
    invoke<TerminalInfo>("shoal_team_hand", { login, space, group, message, say, ...size }),
};

/** The room a page of the site shows: `/spaces/lab/chat?group=4` is group 4 of `lab` */
export function roomOf(url: string): { space: string; group: number } | null {
  try {
    const u = new URL(url);
    const m = u.pathname.match(/^\/spaces\/([^/]+)\/chat\/?$/);
    const group = Number(u.searchParams.get("group"));
    return m && Number.isSafeInteger(group) && group > 0 ? { space: decodeURIComponent(m[1]), group } : null;
  } catch {
    return null;
  }
}

/** sha256 of a session's own id, in hex: how the site names a session it was told of (`session_hash`) */
export async function sessionHash(session: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(session));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Where on the main window the Team tab shows the site's pages, in the window's logical pixels */
export interface ViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How the app looks, for the pages to look the same: its language, and `light`, `dark` or `system` */
export interface ViewLook {
  lang: string;
  theme: string;
}

/** What the Team tab hears from the site's pages it shows (`team_view::Heard`) */
export type ViewHeard =
  | { kind: "page"; url: string; loading: boolean }
  | { kind: "signed_out" }
  | { kind: "download"; name: string; path: string; done: boolean; ok: boolean }
  | { kind: "file"; name: string; error: string | null };

/** A team file opened on this computer (`team_files::Shown`) */
export interface TeamFileHere {
  id: string;
  space: string;
  name: string;
  path: string;
  /** Changed here since it was read, or last saved back */
  changed: boolean;
}

/** The event the pages are heard on */
export const VIEW_EVENT = "team-view";

/** The site's own team space pages, laid over the Team tab and signed in as the person (`team_view.rs`) */
export const teamView = {
  show: (bounds: ViewBounds, look: ViewLook, path?: string) => invoke<void>("team_view_show", { bounds, path: path ?? null, look }),
  /** The app's language or theme changed: the pages take it and show again */
  look: (look: ViewLook) => invoke<void>("team_view_look", { look }),
  bounds: (bounds: ViewBounds) => invoke<void>("team_view_bounds", { bounds }),
  hide: () => invoke<void>("team_view_hide"),
  /** A path on the site, or `back`, `forward`, `reload` */
  go: (to: string) => invoke<void>("team_view_go", { to }),
  url: () => invoke<string | null>("team_view_url"),
  reveal: () => invoke<void>("team_view_reveal"),
  close: () => invoke<void>("team_view_close"),
};
