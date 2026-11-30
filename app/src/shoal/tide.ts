// The record of past quota windows: how much of each was used by the time it reset. No client keeps this history,
// so the workbench writes it down on this computer from its own readings, and only for windows it read close to
// the reset; the rest stay unknown rather than guessed. The shell writes it (quota-history.json beside the
// settings), window open or not; the page reads it from there.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTauriEvent } from "@/hooks/useTauriEvent";
import { subscriptionApi } from "@/lib/api/subscription";

/** Where an earlier version kept the record, in the page's own storage: handed to the shell once (`loadTide`) */
const STORAGE_KEY = "shoal-workbench-tide";

export interface PastWindow {
  resetsAt: string;
  /** Points used, 0–100. */
  used: number;
}

/** The last reading of the window that is running. */
export interface TideReading {
  resetsAt: string;
  used: number;
  /** When it was read. */
  at: number;
  /** How long the window runs. */
  span: number;
}

export interface TideEntry {
  past: PastWindow[];
  current: TideReading | null;
  /** The running window's readings, thinned. */
  readings?: { at: number; used: number }[];
}

/** By `<app>:<tier>` */
export type Tide = Record<string, TideEntry>;

export const tideKey = ["subscription", "history"] as const;

/**
 * The record as the shell has it. What an earlier version kept in the page's own storage is handed over first and
 * removed here only once the shell has it, so nobody's past windows are lost.
 */
export async function loadTide(): Promise<Tide> {
  let earlier: string | null = null;
  try {
    earlier = localStorage.getItem(STORAGE_KEY);
  } catch {
    // Storage off: nothing was kept there.
  }
  if (earlier == null) return subscriptionApi.history();
  let tide: unknown = null;
  try {
    tide = JSON.parse(earlier);
  } catch {
    // A damaged record has nothing to hand over.
  }
  const record = tide
    ? await subscriptionApi.importHistory(tide)
    : await subscriptionApi.history();
  localStorage.removeItem(STORAGE_KEY);
  return record;
}

const NOTHING: Tide = {};

/** The record, kept current as the shell writes readings into it (`quota-history-updated`). */
export function useTide(): Tide {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: tideKey,
    queryFn: loadTide,
    staleTime: Infinity,
    retry: false,
  });
  useTauriEvent<Tide>("quota-history-updated", (tide) => {
    queryClient.setQueryData(tideKey, tide);
  });
  return data ?? NOTHING;
}
