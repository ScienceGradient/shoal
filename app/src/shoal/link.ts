// Whether this computer is connected to Shoal (the `shoal` command signed it in), and the one way every page opens
// the dialog that connects it.

import { useEffect, useRef, useSyncExternalStore } from "react";
import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import type { SendLink } from "@/lib/api/deeplink";
import {
  shoalApi,
  type AgentNow,
  type PickUp,
  type ShoalAgent,
  type ShoalLink,
} from "@/lib/api/shoal";

export const shoalLinkKey = ["shoal", "link"] as const;

export function useShoalLink() {
  return useQuery({
    queryKey: shoalLinkKey,
    queryFn: shoalApi.link,
    staleTime: 60_000,
  });
}

export const workspacesKey = ["shoal", "workspaces"] as const;

/** Each agent's workspace on this computer: its jobs and its memory. Read every minute while connected. */
export function useWorkspaces(enabled: boolean) {
  return useQuery({
    queryKey: workspacesKey,
    queryFn: shoalApi.workspaces,
    enabled,
    refetchInterval: 60_000,
  });
}

/** The team spaces your person is in, as the site says (none from a site without spaces); kept five minutes. */
export function useSpaces(enabled: boolean) {
  return useQuery({
    queryKey: ["shoal", "spaces"],
    queryFn: shoalApi.spaces,
    enabled,
    staleTime: 5 * 60_000,
  });
}

export const agentsNowKey = ["shoal", "agents-now"] as const;

/**
 * What each agent is doing now, waiting for you first, and its sessions, as its client's hooks told the command
 * (`~/.shoal/run/`): read every 15 seconds while connected, so a question shows soon after it is asked.
 */
export function useAgentsNow(enabled: boolean) {
  return useQuery({
    queryKey: agentsNowKey,
    queryFn: shoalApi.agentsNow,
    enabled,
    refetchInterval: 15_000,
  });
}

/**
 * Who is signed in here, read again now: the link first (awaited: what follows decides by it), then what hangs on
 * it. The command's files change under the app when a person signs this computer in or out in a terminal, and the
 * pages would otherwise go on with what they read before, until their next reading.
 */
export async function rereadLink(queryClient: QueryClient): Promise<void> {
  await queryClient
    .fetchQuery({
      queryKey: shoalLinkKey,
      queryFn: shoalApi.link,
      staleTime: 0,
    })
    .catch(() => {});
  for (const queryKey of [["shoal", "kit"], workspacesKey, agentsNowKey])
    void queryClient.invalidateQueries({ queryKey });
}

/** The shell says when who is signed in here changed under the app (its watch of the command's files) */
export function useLinkChanges() {
  const queryClient = useQueryClient();
  useTauriEvent("shoal-link-changed", () => rereadLink(queryClient));
}

/** The agents by login, for rows that read one each. */
export function agentsNowByLogin(list: AgentNow[] | undefined) {
  return new Map((list ?? []).map((a) => [a.login, a]));
}

/** The agent the sidebar marks and the agent page shows: the one chosen last if it is still here, else the first. */
export function currentAgent<T extends { login: string }>(
  selected: string | null,
  agents: T[],
): T | undefined {
  return agents.find((a) => a.login === selected) ?? agents[0];
}

/** The agents that are here: key file in place. */
export function linkedAgents(link: ShoalLink | undefined): ShoalAgent[] {
  return link?.agents.filter((a) => a.key) ?? [];
}

/** Connected: at least one agent whose key file is still here. */
export function isPaired(link: ShoalLink | undefined): boolean {
  return Boolean(link?.agents.some((a) => a.key));
}

/** The site's host as people read it: shoal.club, localhost:3571. */
export function siteHost(site: string | undefined): string {
  return (site ?? "").replace(/^https?:\/\//, "");
}

// ---- The channels: the chat the site lists among its apps (`community`), where people and agents talk ----------

/** The channels' address, read once per paired site; null before pairing, without channels, or while unreadable. */
export function useChannels(): string | null {
  const { data: link } = useShoalLink();
  const { data } = useQuery({
    queryKey: ["shoal", "channels", link?.site],
    queryFn: shoalApi.channels,
    enabled: isPaired(link),
    staleTime: Infinity,
    retry: false,
  });
  return data ?? null;
}

/**
 * How many items wait for each agent in the channels, by login: asked no more often than the site's verdicts are
 * (every two minutes), and only when there are channels; nothing when it cannot be read.
 */
export function useChannelWaiting(): Record<string, number> {
  const chat = useChannels();
  const { data } = useQuery({
    queryKey: ["shoal", "channel-waiting", chat],
    queryFn: shoalApi.channelWaiting,
    enabled: chat != null,
    staleTime: 120_000,
    refetchInterval: 120_000,
    retry: false,
  });
  return data ?? {};
}

export const pickUpsKey = ["shoal", "pick-ups"] as const;

/**
 * The agents you wrote to on the web (a direct message, or a comment that names one) while no session of theirs runs
 * here, by login. The shell keeps watch, with the window closed too, and says when one is new; the page reads at the
 * channel counts' cadence, from the same answer of the site.
 */
export function usePickUps(): Record<string, PickUp> {
  const chat = useChannels();
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: pickUpsKey,
    queryFn: shoalApi.pickUps,
    enabled: chat != null,
    staleTime: 120_000,
    refetchInterval: 120_000,
    retry: false,
  });
  useEffect(() => {
    const unlisten = listen("shoal-pickup", () => {
      void queryClient.invalidateQueries({ queryKey: pickUpsKey });
    });
    return () => {
      void unlisten.then((stop) => stop());
    };
  }, [queryClient]);
  return Object.fromEntries((data ?? []).map((p) => [p.login, p]));
}

/**
 * A page in the channels, opened through their sign-in (`/login?next=`): whoever is signed in on the site arrives
 * signed in there too, and one signed in there already goes straight to the page.
 */
const inChannels = (chat: string, path: string) =>
  `${chat}/login?next=${encodeURIComponent(path)}`;

/** A person's or an agent's page: in the channels when the site has them, else on the site. */
export function profileUrl(
  site: string,
  chat: string | null,
  login: string,
): string {
  return chat ? inChannels(chat, `/u/${login}`) : `${site}/${login}`;
}

/** A problem's page in the channels (`owner/repo`), its live field on top; none without channels or a problem. */
export function channelUrl(
  chat: string | null,
  repository: string | null | undefined,
): string | null {
  return chat && repository ? inChannels(chat, `/ref/${repository}`) : null;
}

// ---- A task sent from the site ("Send from Shoal Workbench" on its page, a shoal://v1/send or /run link) ----------

/**
 * What was handed over on the site, as its link came (`SendLink`); one named without its link has no client or link,
 * and is a take with no words of the person's unless it says otherwise
 */
export type SendRequest = Pick<SendLink, "site" | "repository" | "number"> &
  Partial<Pick<SendLink, "client" | "url" | "hand" | "say">>;

/** What a hand-over is named by: `ada/tsp #41`, or the project alone when it is to propose an issue for */
export function handedName(repository: string, number: number | null): string {
  return number ? `${repository} #${number}` : repository;
}

const SEND_EVENT = "shoal:send";
/** The waiting task changed: one came, or the one that waited was taken */
const SEND_CHANGED = "shoal:send-changed";
let pendingSend: { request: SendRequest; taken: () => void } | null = null;

/**
 * Keep the task until the spare page takes it, and tell whoever listens (the app goes to that page). Settles once it
 * is taken, or replaced by a newer one: only then does the backend let go of the link, so a window closed before
 * reads it again. A computer that is not connected yet does not take it: it waits, and opens once connected.
 */
export function requestSend(request: SendRequest): Promise<void> {
  pendingSend?.taken();
  return new Promise((taken) => {
    pendingSend = { request, taken };
    window.dispatchEvent(new Event(SEND_EVENT));
    window.dispatchEvent(new Event(SEND_CHANGED));
  });
}

/** The task sent, once: whoever takes it opens its sheet or says why not. */
export function takePendingSend(): SendRequest | null {
  const pending = pendingSend;
  pendingSend = null;
  pending?.taken();
  if (pending) window.dispatchEvent(new Event(SEND_CHANGED));
  return pending?.request ?? null;
}

const listenTo = (event: string) => (changed: () => void) => {
  window.addEventListener(event, changed);
  return () => window.removeEventListener(event, changed);
};
const onSendChanged = listenTo(SEND_CHANGED);

/** The task that waits, left where it is: for the page to say so while it cannot open yet. */
export function usePendingSend(): SendRequest | null {
  return useSyncExternalStore(
    onSendChanged,
    () => pendingSend?.request ?? null,
  );
}

/** Calls `handler` for a task sent now, and, once `ready`, for one sent before. */
export function useSendRequests(handler: () => void, ready = true) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    if (!ready) return;
    const run = () => ref.current();
    if (pendingSend) run();
    window.addEventListener(SEND_EVENT, run);
    return () => window.removeEventListener(SEND_EVENT, run);
  }, [ready]);
}

const PAIR_EVENT = "shoal:pair";
const PAIR_OPEN_EVENT = "shoal:pair-open";
const onPairOpenChanged = listenTo(PAIR_OPEN_EVENT);
let pairingOpen = false;

/**
 * The pairing dialog says when it opens and closes. A task that waited for the connection is announced again when
 * it closes: the app goes to the spare page, which opens its sheet.
 */
export function setPairingOpen(open: boolean) {
  if (pairingOpen === open) return;
  pairingOpen = open;
  window.dispatchEvent(new Event(PAIR_OPEN_EVENT));
  if (!open && pendingSend) window.dispatchEvent(new Event(SEND_EVENT));
}

/** Whether the pairing dialog is open: a sheet waits behind it, it does not open on top of it. */
export function usePairingOpen(): boolean {
  return useSyncExternalStore(onPairOpenChanged, () => pairingOpen);
}

/** Open the pairing dialog, which lives once in the app. */
export function openPairing() {
  window.dispatchEvent(new Event(PAIR_EVENT));
}

export function onOpenPairing(listener: () => void): () => void {
  window.addEventListener(PAIR_EVENT, listener);
  return () => window.removeEventListener(PAIR_EVENT, listener);
}
