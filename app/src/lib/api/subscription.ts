import { invoke } from "@tauri-apps/api/core";
import type { SubscriptionQuota } from "@/types/subscription";
import type { Tide } from "@/shoal/tide";

export const subscriptionApi = {
  /** `refresh`: a person asked, so it is read now whatever the backend's cadence says */
  getQuota: (tool: string, refresh?: boolean): Promise<SubscriptionQuota> =>
    invoke("get_subscription_quota", refresh ? { tool, refresh } : { tool }),
  /** What each plan's windows came to, as the shell keeps it on disk */
  history: (): Promise<Tide> => invoke("quota_history"),
  /** Hands the shell the record an earlier version kept in the page's own storage; answers the history with it in */
  importHistory: (tide: unknown): Promise<Tide> =>
    invoke("quota_history_import", { tide }),
};
