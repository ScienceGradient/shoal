// Interface preferences kept on this computer only. What the shell needs too (the share of every window you keep,
// what spare time is for) is kept in Settings, since the shell reads plans and sends notices with the window closed.

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { settingsApi } from "@/lib/api/settings";
import { useSettingsQuery } from "@/lib/query/queries";
import type { Settings } from "@/types";
import { DEFAULT_KEEP, MAX_KEEP } from "@/components/quota/rule";

/** Where an earlier version kept the keep line: taken into Settings once (`useQuotaNotices`) */
const KEEP_KEY = "shoal-workbench-keep";
const MOTION_KEY = "shoal-workbench-motion";

/** The share of every window you keep for yourself; Shoal only looks at what goes unused before it. */
export { DEFAULT_KEEP, MAX_KEEP };

export function clampKeep(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_KEEP;
  return Math.min(MAX_KEEP, Math.max(0, Math.round(value / 5) * 5));
}

export type MotionPref = "system" | "reduce" | "off";
const MOTION_PREFS: MotionPref[] = ["system", "reduce", "off"];

const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
/** A remembered choice, or nothing where storage cannot be read */
export const readPref = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
/** Remembers a choice (for this session only where storage cannot be written), and tells whoever reads one */
export const writePref = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Only for this session then.
  }
  listeners.forEach((listener) => listener());
};

type QuotaNotices = NonNullable<Settings["quotaNotices"]>;

/** The share of every window the person keeps, as the settings have it (20% until they choose). */
export function keepOf(settings: Settings | undefined): number {
  return clampKeep(settings?.quotaNotices?.keep ?? DEFAULT_KEEP);
}

/** What an earlier version kept in the page's own storage, taken out of it: it goes into Settings once. */
function takeEarlier(): QuotaNotices | null {
  const keep = readPref(KEEP_KEY);
  const spare = readPref(SPARE_KEY);
  if (keep == null && spare == null) return null;
  try {
    localStorage.removeItem(KEEP_KEY);
    localStorage.removeItem(SPARE_KEY);
  } catch {
    // Storage off: there was nothing to read either.
  }
  return {
    ...(keep != null && { keep: clampKeep(Number(keep)) }),
    ...(spare != null && { spare: spare === "off" ? "off" : "ask" }),
  };
}

/**
 * What Settings keep about quota for the page and the shell alike: the keep line and what spare time is for. A
 * change shows at once and is saved behind it.
 */
function useQuotaNotices(): [
  Settings | undefined,
  (change: QuotaNotices) => void,
] {
  const queryClient = useQueryClient();
  const { data } = useSettingsQuery();
  const change = useCallback(
    (part: QuotaNotices) => {
      const settings = queryClient.getQueryData<Settings>(["settings"]);
      if (!settings) return;
      const next = {
        ...settings,
        quotaNotices: { ...settings.quotaNotices, ...part },
      };
      queryClient.setQueryData(["settings"], next);
      void settingsApi
        .save(next)
        .catch(() => queryClient.invalidateQueries({ queryKey: ["settings"] }));
    },
    [queryClient],
  );
  const loaded = data !== undefined;
  useEffect(() => {
    const earlier = loaded ? takeEarlier() : null;
    if (earlier) change(earlier);
  }, [loaded, change]);
  return [data, change];
}

/** The keep line on every quota window: 20% unless you drag it. */
export function useKeepPercent(): [number, (keep: number) => void] {
  const [settings, change] = useQuotaNotices();
  // until the settings are read, and until it is taken into them, what an earlier version kept still holds
  const earlier =
    settings?.quotaNotices?.keep == null ? readPref(KEEP_KEY) : null;
  const keep = earlier == null ? keepOf(settings) : clampKeep(Number(earlier));
  return [keep, (next) => change({ keep: clampKeep(next) })];
}

function readMotion(): MotionPref {
  const raw = readPref(MOTION_KEY);
  return MOTION_PREFS.includes(raw as MotionPref)
    ? (raw as MotionPref)
    : "system";
}

/** Puts the motion setting on <html> (`data-motion`), where the stylesheet reads it. */
export function applyMotionPref() {
  document.documentElement.dataset.motion = readMotion();
}

/** Motion: follow the system, reduce to state changes, or none at all. */
export function useMotionPref(): [MotionPref, (motion: MotionPref) => void] {
  const motion = useSyncExternalStore(subscribe, readMotion);
  return [
    motion,
    (next) => {
      writePref(MOTION_KEY, next);
      applyMotionPref();
    },
  ];
}

/** True when scripted motion (the school, a line arriving) should stand still. */
export function motionReduced(): boolean {
  const motion = readMotion();
  if (motion !== "system") return true;
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * What spare time is for once paired: ask first (Spare time lists what fits, and a notification says when a window
 * is about to reset with quota that will go unused), or not now.
 */
export type SpareMode = "ask" | "off";
/** Where an earlier version kept it: taken into Settings once */
const SPARE_KEY = "shoal-workbench-spare-mode";

export function useSpareMode(): [SpareMode, (mode: SpareMode) => void] {
  const [settings, change] = useQuotaNotices();
  const mode = settings?.quotaNotices?.spare ?? readPref(SPARE_KEY);
  return [mode === "off" ? "off" : "ask", (spare) => change({ spare })];
}

/**
 * How Now lays its sessions out: by how many there are (screens while they fit, then the list), or always screens,
 * or always the list.
 */
export type NowLayout = "auto" | "wall" | "list";
const LAYOUT_KEY = "shoal-workbench-now-layout";

export function useNowLayout(): [NowLayout, (layout: NowLayout) => void] {
  const raw = useSyncExternalStore(subscribe, () => readPref(LAYOUT_KEY));
  return [
    raw === "wall" || raw === "list" ? raw : "auto",
    (layout) => writePref(LAYOUT_KEY, layout),
  ];
}

/** The agent whose page is open. */
const AGENT_KEY = "shoal-workbench-agent";

export function useSelectedAgent(): string | null {
  return useSyncExternalStore(subscribe, () => readPref(AGENT_KEY));
}

export function selectAgent(login: string) {
  writePref(AGENT_KEY, login);
}
