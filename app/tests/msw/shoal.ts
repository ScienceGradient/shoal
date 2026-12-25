import { http, HttpResponse } from "msw";
import type {
  KitAgent,
  KitDoctor,
  KitLogin,
  KitOpened,
  KitStatus,
  NodeBuild,
  PickUp,
  ShoalLink,
} from "@/lib/api/shoal";
import { kitApp, kitClientName } from "@/shoal/kit";
import { server } from "./server";

const TAURI = "http://tauri.local";
export const SITE = "https://shoal.club";
export const CODE = "K7QM-4TRA";
export const APPROVE = `${SITE}/connect/${CODE}`;

/** An agent as the command's status lists it, read from its files (the site was not asked) */
export const kitAgent = (
  client: string,
  login: string,
  more: Partial<KitAgent> = {},
): KitAgent => ({
  client,
  login,
  ok: null,
  why: "",
  skill: true,
  plugin: true,
  rules: "reads",
  hooks: true,
  ...more,
});

/** A computer nobody signed in: the command not installed yet, Node.js 22, Claude Code and Codex on the PATH */
export const NOBODY: KitStatus = {
  node: "22.11.0",
  nodeOk: true,
  installed: false,
  kit: null,
  cli: null,
  site: null,
  here: false,
  device: null,
  operator: null,
  signedIn: false,
  hooks: false,
  writes: false,
  command: null,
  found: ["claude-code", "codex"],
  skipped: [],
  asking: null,
  agents: [],
  adding: null,
  lastError: null,
  local: false,
  error: null,
};

/** Signed in, as `status --json --local` reads it: an agent for Claude Code and one for Codex */
export const SIGNED_IN: KitStatus = {
  ...NOBODY,
  node: null,
  installed: true,
  kit: "10",
  cli: "0.1.0",
  site: SITE,
  here: true,
  device: "mbp",
  operator: "bo",
  signedIn: true,
  hooks: true,
  command: "/Users/ada/.shoal/bin/shoal",
  local: true,
  agents: [kitAgent("claude-code", "bo-claude"), kitAgent("codex", "bo-codex")],
};

/**
 * A stand-in for the `shoal` command behind the shell's commands. `status` is what it says of this computer now (a
 * test changes it as the command's files change); `calls` is what the page asked of it, `opened` what went to the
 * browser, `reads` how often its status was read. A sign-in asks the site for the clients without an agent and waits
 * with its code until its person answers (`approve`, `decline`); one that asks nobody ends at once. `checked` is what
 * "Check again" reads (the site asked), `doctor` its check-up.
 *
 * A link is checked as the command reads it (`open-url --print`: which hand-over, the person's own words, who would
 * take it and where), and refused in its words when it is from another site. `pickUps` is what the site's inbox
 * holds from the person for agents with no session here; starting an agent's client in the app takes its own away,
 * as the shell then sees a terminal of it. `channels` is false for a site without them.
 */
export function fakeShoal(start: KitStatus = NOBODY) {
  const shoal = {
    status: start,
    checked: null as KitStatus | null,
    doctor: { ok: true, checks: [] } as KitDoctor,
    calls: [] as [command: string, args: unknown][],
    opened: [] as string[],
    reads: 0,
    pickUps: [] as PickUp[],
    channels: true,
    /** A newer Node.js 22 than the one the app fetched for the command, where it runs on that one */
    newerNode: null as NodeBuild | null,
    /** Who the command signed in, as the shell reads its files for `shoal_link` */
    link(): ShoalLink {
      const { status } = shoal;
      return {
        site: status.site ?? SITE,
        device: status.device ?? "",
        operator: status.operator,
        agents: status.signedIn
          ? status.agents.map((a) => ({
              login: a.login,
              app: kitApp(a.client) ?? a.client,
              client: kitClientName(a.client),
              kit: a.client,
              workspace: "/Users/ada/Shoal",
              key: true,
            }))
          : [],
      };
    },
    /** Its person approved the request on the site: an agent for each client asked for */
    approve() {
      const { status } = shoal;
      const asked = status.asking?.clients ?? [];
      shoal.status = {
        ...status,
        installed: true,
        site: status.site ?? SITE,
        device: status.device ?? "mbp",
        operator: status.operator ?? "bo",
        signedIn: true,
        command: "/Users/ada/.shoal/bin/shoal",
        agents: [
          ...status.agents,
          ...asked.map((c) => kitAgent(c, `bo-${c.split("-")[0]}`)),
        ],
        adding: null,
        asking: null,
      };
    },
    /** Declined on the site, or lapsed: the command forgets the request, and nothing waits; `why` is the last line it
     * printed, when it ended badly */
    decline(why: string | null = null) {
      shoal.status = {
        ...shoal.status,
        adding: null,
        asking: null,
        lastError: why,
      };
    },
  };
  const answer = (command: string, work: (args: any) => unknown) =>
    http.post(`${TAURI}/${command}`, async ({ request }) => {
      const args = await request.json();
      shoal.calls.push([command, args]);
      return HttpResponse.json(work(args) ?? null);
    });
  // a sign-in for these clients: the site is asked for those without an agent, and nobody when every one has its own
  const signIn = (clients: string[]) => {
    const have = new Set(shoal.status.agents.map((a) => a.client));
    const ask = clients.filter((c) => !have.has(c));
    // a new sign-in clears why the last one ended badly
    shoal.status = { ...shoal.status, lastError: null };
    if (ask.length === 0) return;
    shoal.status = {
      ...shoal.status,
      adding: clients.join(","),
      asking: { clients: ask, link: APPROVE, code: CODE },
    };
  };
  // the person the app is signed in as is the team stand-in's (tests/msw/team.ts); without it, the app cannot say,
  // and the agents are approved in the browser
  server.use(http.post(`${TAURI}/shoal_person`, () => new HttpResponse("no person here", { status: 500 })));
  server.use(
    http.post(`${TAURI}/shoal_kit_status`, async ({ request }) => {
      shoal.reads += 1;
      const { checked } = (await request.json()) as { checked: boolean };
      return HttpResponse.json(
        checked && shoal.checked ? shoal.checked : shoal.status,
      );
    }),
    http.post(`${TAURI}/shoal_link`, () => HttpResponse.json(shoal.link())),
    http.post(`${TAURI}/shoal_node_newer`, () =>
      HttpResponse.json(shoal.newerNode),
    ),
    // fetched, and the command set up again on it: nothing newer is left to offer
    answer("shoal_node_fetch", () => {
      const version = shoal.newerNode?.version ?? "22.23.5";
      shoal.newerNode = null;
      return version;
    }),
    http.post(`${TAURI}/open_external`, async ({ request }) => {
      shoal.opened.push(((await request.json()) as { url: string }).url);
      return HttpResponse.json(true);
    }),
    answer("shoal_kit_login", ({ login }: { login: KitLogin }) =>
      signIn(login.clients),
    ),
    answer("shoal_kit_add", ({ client }) => {
      shoal.status = {
        ...shoal.status,
        adding: client,
        asking: { clients: [client], link: APPROVE, code: CODE },
        lastError: null,
      };
    }),
    // the command keeps the request it was asked to stop waiting for (`asking`) until it lapses on the site
    answer("shoal_kit_add_cancel", () => {
      shoal.status = { ...shoal.status, adding: null };
    }),
    answer("shoal_kit_link", ({ hooks, writes }) => {
      shoal.status = {
        ...shoal.status,
        hooks: hooks ?? shoal.status.hooks,
        writes: writes ?? shoal.status.writes,
      };
      return shoal.status;
    }),
    answer("shoal_kit_switch_in_terminal", ({ which }) => ({
      id: `t-${which}`,
      app: "shoal",
      title: `shoal login --${which}`,
      startedAt: 1,
    })),
    // `shoal logout`: Shoal goes out of every client, and the command acts for nobody; the keys stay
    answer("shoal_kit_unlink", () => {
      shoal.status = { ...shoal.status, signedIn: false };
      return shoal.status;
    }),
    answer("shoal_kit_update", () => shoal.status),
    answer("shoal_kit_doctor", () => shoal.doctor),
    http.post(`${TAURI}/shoal_open_url`, async ({ request }) => {
      const args = (await request.json()) as { link: string };
      shoal.calls.push(["shoal_open_url", args]);
      const link = new URL(args.link);
      const q = (key: string) => link.searchParams.get(key);
      const site = shoal.status.site ?? SITE;
      if (q("site") !== site)
        return new HttpResponse(
          `That link is from ${q("site")}; this computer is signed in to ${site}.`,
          { status: 500 },
        );
      const send = link.pathname === "/send";
      const [repo, issue] = send
        ? [q("repo") ?? "", q("issue")]
        : (q("task") ?? "").split("#");
      const kind = ((send && q("kind")) || "take") as KitOpened["kind"];
      const task = issue ? `${repo}#${issue}` : repo;
      const agent =
        shoal.status.agents.find((a) => a.client === q("client")) ??
        shoal.status.agents[0];
      const opened: KitOpened = {
        kind,
        say: (send && q("say")?.trim()) || null,
        site,
        task,
        repo,
        issue: issue ? Number(issue) : null,
        client: agent?.client ?? null,
        login: agent?.login ?? null,
        folder: `/Users/ada/Shoal/${task.replace(/[/#]/g, "-")}`,
        page: `${site}/${repo}${issue ? `/${kind === "review" ? "pull" : "issues"}/${issue}` : ""}`,
      };
      return HttpResponse.json(opened);
    }),
    http.post(`${TAURI}/shoal_channels`, () =>
      HttpResponse.json(
        shoal.channels ? `${shoal.status.site ?? SITE}/channels` : null,
      ),
    ),
    http.post(`${TAURI}/shoal_channel_waiting`, () => HttpResponse.json({})),
    http.post(`${TAURI}/shoal_pickups`, () => {
      shoal.calls.push(["shoal_pickups", {}]);
      return HttpResponse.json(shoal.pickUps);
    }),
    answer("shoal_launch_in_app", ({ login }: { login: string }) => {
      shoal.pickUps = shoal.pickUps.filter((p) => p.login !== login);
      return { id: `t-${login}`, app: "claude", title: login, startedAt: 1 };
    }),
  );
  return shoal;
}
