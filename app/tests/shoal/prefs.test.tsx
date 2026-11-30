import { act, renderHook, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { createElement, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import type { Settings } from "@/types";
import { keepOf, useKeepPercent, useSpareMode } from "@/shoal/prefs";
import { server } from "../msw/server";
import { createTestQueryClient } from "../utils/testQueryClient";

const TAURI = "http://tauri.local";
const KEEP_KEY = "shoal-workbench-keep";
const SPARE_KEY = "shoal-workbench-spare-mode";

/** Settings as the shell keeps them: answers what it has and takes what the page saves */
function shell(settings: Settings) {
  const saved: Settings[] = [];
  let now = settings;
  server.use(
    http.post(`${TAURI}/get_settings`, () => HttpResponse.json(now)),
    http.post(`${TAURI}/save_settings`, async ({ request }) => {
      now = ((await request.json()) as { settings: Settings }).settings;
      saved.push(now);
      return HttpResponse.json(true);
    }),
  );
  return saved;
}

function both() {
  const client = createTestQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  return renderHook(() => ({ keep: useKeepPercent(), spare: useSpareMode() }), {
    wrapper,
  });
}

const base = { showInTray: true, minimizeToTrayOnClose: true } as Settings;

afterEach(() => {
  localStorage.removeItem(KEEP_KEY);
  localStorage.removeItem(SPARE_KEY);
});

describe("the keep line and the spare mode", () => {
  it("are a fifth and ask-first until chosen, and are read from Settings, where the shell reads them", async () => {
    shell(base);
    const fresh = both();
    expect(fresh.result.current.keep[0]).toBe(20);
    expect(fresh.result.current.spare[0]).toBe("ask");
    fresh.unmount();

    shell({ ...base, quotaNotices: { low: true, spare: "off", keep: 35 } });
    const set = both();
    await waitFor(() => expect(set.result.current.keep[0]).toBe(35));
    expect(set.result.current.spare[0]).toBe("off");
    expect(keepOf({ ...base, quotaNotices: { keep: 999 } })).toBe(50);
    expect(keepOf(undefined)).toBe(20);
  });

  it("show a change at once and save it into Settings with everything else untouched", async () => {
    const saved = shell({
      ...base,
      language: "zh",
      quotaNotices: { low: false, keep: 25 },
    });
    const { result } = both();
    await waitFor(() => expect(result.current.keep[0]).toBe(25));
    act(() => result.current.keep[1](33));
    await waitFor(() => expect(result.current.keep[0]).toBe(35));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({
      language: "zh",
      quotaNotices: { low: false, keep: 35 },
    });
    act(() => result.current.spare[1]("off"));
    await waitFor(() => expect(result.current.spare[0]).toBe("off"));
    await waitFor(() => expect(saved).toHaveLength(2));
    expect(saved[1].quotaNotices).toEqual({
      low: false,
      keep: 35,
      spare: "off",
    });
  });

  it("take in what an earlier version kept in the page's own storage, once", async () => {
    const saved = shell(base);
    localStorage.setItem(KEEP_KEY, "40");
    localStorage.setItem(SPARE_KEY, "off");
    const { result } = both();
    // what was kept holds from the first paint
    expect(result.current.keep[0]).toBe(40);
    expect(result.current.spare[0]).toBe("off");
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0].quotaNotices).toEqual({ keep: 40, spare: "off" });
    expect(localStorage.getItem(KEEP_KEY)).toBeNull();
    expect(localStorage.getItem(SPARE_KEY)).toBeNull();
    await waitFor(() => expect(result.current.keep[0]).toBe(40));
    expect(result.current.spare[0]).toBe("off");
  });
});
