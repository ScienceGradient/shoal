import { renderHook, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";
import {
  parseTrayNavigation,
  useTrayNavigation,
} from "@/hooks/useTrayNavigation";
import { server } from "../msw/server";
import { emitTauriEvent } from "../msw/tauriMocks";

const TAURI_ENDPOINT = "http://tauri.local";

/** 后端留下的导航：取一次就清空（同 `tray::take_tray_navigation`） */
function pendingNavigation(initial: unknown) {
  let pending: unknown = initial;
  server.use(
    http.post(`${TAURI_ENDPOINT}/take_tray_navigation`, () => {
      const value = pending;
      pending = null;
      return HttpResponse.json(value as any);
    }),
  );
  return (next: unknown) => {
    pending = next;
  };
}

describe("parseTrayNavigation", () => {
  it("opens a session running in the app", () => {
    expect(parseTrayNavigation({ session: "t3" })).toEqual({ session: "t3" });
  });

  it("keeps known sections, pages and agents", () => {
    expect(parseTrayNavigation({ section: "general" })).toEqual({
      section: "general",
    });
    expect(parseTrayNavigation({ page: "idle" })).toEqual({ page: "idle" });
    expect(parseTrayNavigation({ agent: "bo-claude" })).toEqual({
      agent: "bo-claude",
    });
  });

  it("drops unknown targets", () => {
    expect(parseTrayNavigation({ room: { space: "lab", group: 4 } })).toEqual({ room: { space: "lab", group: 4 } });
    expect(parseTrayNavigation({ room: { space: "lab", group: 0 } })).toBeNull();
    expect(parseTrayNavigation(null)).toBeNull();
    expect(parseTrayNavigation({ section: "nope" })).toBeNull();
    expect(parseTrayNavigation({ section: "routing" })).toBeNull();
    expect(parseTrayNavigation({ page: "settings" })).toBeNull();
  });
});

describe("useTrayNavigation", () => {
  it("takes a navigation left before the window existed", async () => {
    pendingNavigation({ page: "agents" });
    const onNavigate = vi.fn();
    renderHook(() => useTrayNavigation(onNavigate));
    await waitFor(() =>
      expect(onNavigate).toHaveBeenCalledWith({ page: "agents" }),
    );
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("takes the navigation again on every tray-navigate event", async () => {
    const leave = pendingNavigation(null);
    const onNavigate = vi.fn();
    renderHook(() => useTrayNavigation(onNavigate));
    // 挂载时取过一次（空的），监听已经挂上
    await waitFor(() => expect(onNavigate).not.toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));

    leave({ session: "t3" });
    emitTauriEvent("tray-navigate", null);
    await waitFor(() =>
      expect(onNavigate).toHaveBeenCalledWith({ session: "t3" }),
    );
  });
});
