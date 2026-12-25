/**
 * The main window's navigation: one window, no router. The sidebar picks a page; Settings takes the whole window and
 * the sidebar becomes its directory.
 */

export type GlobalPage =
  | "agents"
  | "agent"
  | "session"
  | "new"
  | "now"
  | "idle"
  | "shift"
  | "team"
  | "plans"
  | "usage"
  | "providers"
  | "auth"
  | "sessions"
  | "apps"
  | "local";

export type View = GlobalPage | "settings";

export type SettingsSection = "general" | "appConfig" | "about";

export const SETTINGS_SECTIONS: SettingsSection[] = [
  "general",
  "appConfig",
  "about",
];

/** Accounts hangs under Settings, not the sidebar: while it is open the sidebar is Settings'. */
export function isSettingsView(view: View): boolean {
  return view === "settings" || view === "auth";
}

const GLOBAL_PAGES: GlobalPage[] = [
  "agents",
  "agent",
  "session",
  "new",
  "now",
  "idle",
  "shift",
  "team",
  "plans",
  "usage",
  "providers",
  "auth",
  "sessions",
  "apps",
  "local",
];

export const VIEW_STORAGE_KEY = "shoal-workbench-last-view";
export const APP_STORAGE_KEY = "shoal-workbench-last-app";

/** View names an earlier version stored: the one renamed, and the pages that are gone, which open Model sources. */
const LEGACY_VIEWS: Record<string, View> = {
  terminals: "session",
  workspace: "providers",
  openclawConfig: "providers",
  hermesMemory: "providers",
};

export function parseView(value: string | null | undefined): View | null {
  if (!value) return null;
  if (value in LEGACY_VIEWS) return LEGACY_VIEWS[value];
  if (value === "settings") return "settings";
  if ((GLOBAL_PAGES as string[]).includes(value)) return value as GlobalPage;
  return null;
}

export function readStoredView(): View {
  try {
    return parseView(localStorage.getItem(VIEW_STORAGE_KEY)) ?? "agents";
  } catch {
    return "agents";
  }
}

export function storeView(view: View) {
  try {
    localStorage.setItem(VIEW_STORAGE_KEY, view);
  } catch {
    // not stored: the next start opens Your agents
  }
}
