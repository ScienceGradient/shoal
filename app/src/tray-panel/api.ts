import { invoke } from "@tauri-apps/api/core";
import type { AppId } from "@/lib/api/types";

/** The words the backend says in the panel, in the app's language (`tray_panel::TrayPanelState`). */
export interface PanelTexts {
  openMain: string;
  quit: string;
  settings: string;
  configTab: string;
  usageTab: string;
}

export interface PanelQuotaLine {
  text: string;
  /** Percent left; none for a balance, which has no total */
  left: number | null;
  warn: boolean;
  /** When this window resets (ISO 8601) */
  resetsAt: string | null;
}

export interface PanelQuota {
  lines: PanelQuotaLine[];
}

/** A client and what its subscription has left */
export interface PanelApp {
  app: AppId;
  name: string;
  quota: PanelQuota | null;
}

/**
 * Spare time worth saying now, as the page and the notices have it (`shoal_quota::rule::Spare`): a client's window
 * that resets within a day with quota that will go unused at this pace
 */
export interface PanelSpare {
  /** The client's id */
  app: string;
  /** The window's name */
  window: string;
  /** Percent left now */
  left: number;
  /** Percent this pace leaves unused at the reset, and of those what Shoal may use (less what the person keeps) */
  unused: number;
  spare: number;
  /** When the window resets (ISO 8601) */
  resetsAt: string;
  resetsInMs: number;
}

export interface TrayPanelState {
  texts: PanelTexts;
  /** The team's messages for the person not yet read */
  teamUnread: number;
  apps: PanelApp[];
  spare: PanelSpare | null;
}

/** Where this showing goes (`tray_panel::PanelPlacement`), in logical pixels. */
export interface PanelPlacement {
  seq: number;
  platform: string;
  /** The DPI scale of the screen the icon is on; it may differ from the WebView's devicePixelRatio. */
  scaleFactor: number;
  side: "left" | "right";
  edge: "top" | "bottom";
  boundsTop: number;
  boundsBottom: number;
  mainWidth: number;
  radius: number;
  layout: "floating" | "joined";
  glass: "native" | "frosted";
}

export interface CardRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PanelLayout {
  seq: number;
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
  cards: CardRect[];
  dark: boolean | null;
}

export const SHOW_EVENT = "tray-panel-show";
export const CHANGED_EVENT = "tray-panel-changed";

export const trayPanelApi = {
  state: () => invoke<TrayPanelState>("tray_panel_state"),
  placement: () => invoke<PanelPlacement | null>("tray_panel_placement"),
  layout: (layout: PanelLayout) =>
    invoke<void>("tray_panel_layout", { layout }),
  hide: () => invoke<void>("tray_panel_hide"),
  action: (id: string) => invoke<void>("tray_panel_action", { id }),
};
