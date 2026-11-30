import { act, renderHook, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { createElement, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import { loadTide, useTide, type Tide } from "@/shoal/tide";
import { server } from "../msw/server";
import { emitTauriEvent } from "../msw/tauriMocks";
import { createTestQueryClient } from "../utils/testQueryClient";

const STORAGE_KEY = "shoal-workbench-tide";
const TAURI = "http://tauri.local";

const onDisk: Tide = {
  "claude:five_hour": {
    past: [{ resetsAt: "2026-11-02T09:00:00.000Z", used: 64 }],
    current: null,
    readings: [],
  },
};
const kept = {
  "claude:five_hour": {
    past: [{ resetsAt: "2026-11-01T09:00:00.000Z", used: 12 }],
    current: null,
  },
};

/** The shell: answers the history, and takes in what the page hands over */
function shell({ importFails = false } = {}) {
  const asked: { command: string; tide?: unknown }[] = [];
  server.use(
    http.post(`${TAURI}/quota_history`, () => {
      asked.push({ command: "quota_history" });
      return HttpResponse.json(onDisk);
    }),
    http.post(`${TAURI}/quota_history_import`, async ({ request }) => {
      const { tide } = (await request.json()) as { tide: Tide };
      asked.push({ command: "quota_history_import", tide });
      if (importFails) return new HttpResponse("disk full", { status: 500 });
      return HttpResponse.json({
        "claude:five_hour": {
          ...onDisk["claude:five_hour"],
          past: [
            ...tide["claude:five_hour"].past,
            ...onDisk["claude:five_hour"].past,
          ],
        },
      });
    }),
  );
  return asked;
}

afterEach(() => localStorage.removeItem(STORAGE_KEY));

describe("the record of past windows", () => {
  it("is read from the shell, which keeps it on disk", async () => {
    const asked = shell();
    expect(await loadTide()).toEqual(onDisk);
    expect(asked).toEqual([{ command: "quota_history" }]);
  });

  it("hands over what an earlier version kept in the page, once, and loses nothing", async () => {
    const asked = shell();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(kept));
    const tide = await loadTide();
    expect(asked).toEqual([{ command: "quota_history_import", tide: kept }]);
    expect(tide["claude:five_hour"].past.map((w) => w.used)).toEqual([12, 64]);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    // the next time there is nothing left to hand over
    await loadTide();
    expect(asked.at(-1)).toEqual({ command: "quota_history" });
  });

  it("keeps the page's copy when the shell could not take it", async () => {
    shell({ importFails: true });
    localStorage.setItem(STORAGE_KEY, JSON.stringify(kept));
    await expect(loadTide()).rejects.toThrow();
    expect(localStorage.getItem(STORAGE_KEY)).toBe(JSON.stringify(kept));
  });

  it("drops a damaged copy and reads the shell's", async () => {
    const asked = shell();
    localStorage.setItem(STORAGE_KEY, "{ not json");
    expect(await loadTide()).toEqual(onDisk);
    expect(asked).toEqual([{ command: "quota_history" }]);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("follows the shell as readings are written into it, and is empty while the shell cannot be asked", async () => {
    shell();
    const client = createTestQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useTide(), { wrapper });
    expect(result.current).toEqual({});
    await waitFor(() => expect(result.current).toEqual(onDisk));
    const next: Tide = {
      ...onDisk,
      "codex:seven_day": { past: [], current: null },
    };
    act(() => emitTauriEvent("quota-history-updated", next));
    await waitFor(() => expect(result.current).toEqual(next));
  });
});
