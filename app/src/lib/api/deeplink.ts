import { invoke } from "@tauri-apps/api/core";
import type { TeamLink } from "./team";

/** A model source saved from its address and key (`KeySource`) */
export interface DeepLinkImportRequest {
  version: string;
  resource: "provider";
  app?: "claude" | "codex" | "gemini" | "opencode";
  name?: string;
  enabled?: boolean;
  endpoint?: string;
  apiKey?: string;
  model?: string;
  haikuModel?: string;
  sonnetModel?: string;
  opusModel?: string;
}

/** What is handed to an agent, as the site's hand block has it: an issue to take, a pull request to review, or a project to propose an issue for */
export type Hand = "take" | "review" | "propose";

/** A task link as the shell reads it (`shoal_link::jobs::SendLink`), with the link itself */
export interface SendLink {
  site: string;
  repository: string;
  /** The issue to take or the pull request to review; null for a propose */
  number: number | null;
  /** The client the link asks for, by the command's id */
  client: string | null;
  /** The link itself, which the confirmation sheet has the command check */
  url: string;
  hand: Hand;
  /** What the person wrote in the box beside the hand-over on the site */
  say: string | null;
}

/** A link the backend holds until the page has handled it: a task sent from its page on the site, or why not */
export type PendingDeepLink =
  | { kind: "error"; url: string; error: string }
  /** "Send from Shoal Workbench" on an issue's, a pull request's or a problem's page (`shoal://v1/send`), or a run link (`shoal://v1/run`) */
  | ({ kind: "send" } & SendLink)
  /** "Hand to my agent" on a message of a team group (`shoal://v1/team`) */
  | ({ kind: "team" } & TeamLink);

/** A pending link with its number, which acknowledges it and tells a repeat from a new one */
export interface PendingDeepLinkEntry {
  id: number;
  link: PendingDeepLink;
}

export const deeplinkApi = {
  /**
   * Read the deep link waiting for the frontend; the backend keeps it until acked.
   * Called on mount (cold start / rebuilt window) and on every `deeplink-pending` event.
   */
  peekPendingDeeplink: async (): Promise<PendingDeepLinkEntry | null> => {
    return invoke("peek_pending_deeplink");
  },

  /** Clear the pending deep link after it has been shown; a stale id is ignored */
  ackPendingDeeplink: async (id: number): Promise<void> => {
    return invoke("ack_pending_deeplink", { id });
  },

  /** Save a model source; the client's own configuration is not written when `enabled` is false */
  importFromDeeplink: async (
    request: DeepLinkImportRequest,
  ): Promise<{ type: "provider"; id: string }> => {
    return invoke("import_from_deeplink_unified", { request });
  },
};
