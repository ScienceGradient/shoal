import { http, HttpResponse } from "msw";
import type { StandbyStatus } from "@/lib/api/team";
import { server } from "./server";

const TAURI = "http://tauri.local";
const SITE = "https://shoal.example";

/**
 * A stand-in for the shell's person and their team spaces: who is signed in (`login`, null while nobody is), their
 * spaces and the agents in each (`agents`), and every command the page sent (`calls`).
 */
export function fakeTeam(start: { login?: string | null; spaces?: string[]; agents?: string[] } = {}) {
  const backend = {
    login: start.login === undefined ? "ada" : start.login,
    spaces: start.spaces ?? ["lab"],
    agents: start.agents ?? ["ada-claude"],
    delivery: false,
    standby: null as StandbyStatus | null,
    signIn: "pending" as "pending" | "approved",
    /** The page the app's view of the site shows, as `team_view_url` answers */
    viewUrl: null as string | null,
    calls: [] as [command: string, args: any][],
    sent: (command: string) => backend.calls.filter(([n]) => n === command).map(([, a]) => a),
  };
  const answer = (command: string, work: (args: any) => unknown) =>
    http.post(`${TAURI}/${command}`, async ({ request }) => {
      const args = await request.json().catch(() => ({}));
      backend.calls.push([command, args]);
      return HttpResponse.json((work(args) ?? null) as never);
    });
  server.use(
    answer("shoal_person", () => ({ site: SITE, login: backend.login })),
    answer("shoal_person_sign_in", () => ({ userCode: "WXYZ-1234", verificationUri: `${SITE}/desktop/WXYZ-1234`, expiresIn: 900 })),
    answer("shoal_person_sign_in_poll", () => {
      if (backend.signIn !== "approved") return { state: "pending" };
      backend.login = "ada";
      return { state: "approved", login: "ada" };
    }),
    answer("shoal_person_sign_out", () => {
      backend.login = null;
    }),
    answer("shoal_person_me", () =>
      backend.login
        ? {
            login: backend.login,
            avatar_url: "",
            html_url: `${SITE}/${backend.login}`,
            spaces: backend.spaces.map((login) => ({ login, description: "", role: "admin", avatar_url: "", agents: backend.agents })),
            invitations: [],
          }
        : null,
    ),
    answer("team_view_show", ({ path }) => {
      if (path) backend.viewUrl = `${SITE}${path}`;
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
    answer("shoal_team_delivery", () => backend.delivery),
    answer("shoal_set_team_delivery", ({ on }) => (backend.delivery = on)),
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
  );
  return backend;
}

export const aStandby = (): StandbyStatus => ({
  name: "ada-claude",
  space: "lab",
  online: false,
  running: false,
  pid: null,
  started_at: null,
  client: "claude-code",
  trust: "read-only",
  busy: null,
  current: null,
  prompt: null,
  queued: 0,
  sessions: { uploaded: 0, mapped: 0 },
  last_error: null,
  service: null,
  here: true,
});
