import { invoke } from "@tauri-apps/api/core";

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

export const teamApi = {
  person: () => invoke<Person>("shoal_person"),
  signIn: () => invoke<SignInAsked>("shoal_person_sign_in"),
  signInPoll: () => invoke<SignInAnswer>("shoal_person_sign_in_poll"),
  signOut: () => invoke<void>("shoal_person_sign_out"),
  /** `null` once the site ended the session */
  me: () => invoke<Me | null>("shoal_person_me"),
  /** One of this computer's agents' listener in a space (`shoal standby … --json`) */
  standby: (space: string, action: "status" | "on" | "off", client: string, trust?: "read-only" | "full") =>
    invoke<StandbyStatus | { text?: string }>("shoal_standby", { space, action, client, trust: trust ?? null }),
  /** Whether the app types the team's prompts into the sessions its terminals run */
  delivery: () => invoke<boolean>("shoal_team_delivery"),
  setDelivery: (on: boolean) => invoke<boolean>("shoal_set_team_delivery", { on }),
};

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
  | { kind: "download"; name: string; path: string; done: boolean; ok: boolean };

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
