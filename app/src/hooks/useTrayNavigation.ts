import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { SETTINGS_SECTIONS, type SettingsSection } from "@/lib/navigation";

/** The pages the tray opens directly (the backend's `TRAY_PAGES`) */
export const TRAY_PAGES = ["agents", "idle", "team"] as const;

/** Where the tray sends the main window (the backend's `tray::TrayNavigation`). */
export interface TrayNavigation {
  page?: (typeof TRAY_PAGES)[number];
  /** A paired agent's page: the tray's agent rows */
  agent?: string;
  /** A session running in the app: the tray's rows of Now */
  session?: string;
  section?: SettingsSection;
  /** A team room: the tray's line of the team's messages for the person */
  room?: { space: string; group: number };
}

interface RawTrayNavigation {
  page?: string;
  agent?: string;
  session?: string;
  section?: string;
  room?: { space?: unknown; group?: unknown };
}

export function parseTrayNavigation(
  raw: RawTrayNavigation | null | undefined,
): TrayNavigation | null {
  if (!raw) return null;
  if (raw.session) return { session: raw.session };
  const room = raw.room;
  if (room && typeof room.space === "string" && room.space && Number.isSafeInteger(room.group) && (room.group as number) > 0)
    return { room: { space: room.space, group: room.group as number } };
  if (raw.agent) return { agent: raw.agent };
  const page = TRAY_PAGES.find((p) => p === raw.page);
  if (page) return { page };
  const section = SETTINGS_SECTIONS.find((s) => s === raw.section);
  return section ? { section } : null;
}

/**
 * A row of the tray was clicked: the backend opens the main window first, leaves where to go, and sends
 * `tray-navigate`. The event may come before this listens (a window just created), so it is also asked for on mount.
 */
export function useTrayNavigation(
  onNavigate: (navigation: TrayNavigation) => void,
): void {
  const handlerRef = useRef(onNavigate);
  handlerRef.current = onNavigate;

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;

    const take = async () => {
      try {
        const raw = await invoke<RawTrayNavigation | null>(
          "take_tray_navigation",
        );
        const navigation = parseTrayNavigation(raw);
        if (navigation && !disposed) handlerRef.current(navigation);
      } catch (error) {
        console.error("Failed to take tray navigation", error);
      }
    };

    void (async () => {
      try {
        const off = await listen("tray-navigate", () => void take());
        if (disposed) {
          off();
          return;
        }
        unlisten = off;
      } catch (error) {
        console.error("Failed to subscribe tray-navigate event", error);
      }
      await take();
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}
