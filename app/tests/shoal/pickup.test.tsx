import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";
import { GeneralSection } from "@/components/settings/sections/GeneralSection";
import type { SettingsFormState } from "@/hooks/useSettings";
import type { PickUp } from "@/lib/api/shoal";
import { AgentsPage } from "@/shoal/AgentsPage";
import { toast } from "@/lib/toast";
import { server } from "../msw/server";
import { fakeShoal, SIGNED_IN } from "../msw/shoal";
import { emitTauriEvent } from "../msw/tauriMocks";
import { createTestQueryClient } from "../utils/testQueryClient";

vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/components/theme-provider", () => ({
  useTheme: () => ({ theme: "system", setTheme: vi.fn() }),
}));
vi.mock("@/components/settings/GlobalProxySettings", () => ({
  GlobalProxySettings: () => null,
}));

const TAURI = "http://tauri.local";

/**
 * Your agents on a computer signed in with two agents, neither with a session here; `pickUps` is what the site's
 * inbox holds for them from their person
 */
const agents = (pickUps: PickUp[] = [], channels = true) => {
  const shoal = fakeShoal(SIGNED_IN);
  shoal.pickUps = pickUps;
  shoal.channels = channels;
  server.use(
    http.post(`${TAURI}/shoal_agents_now`, () => HttpResponse.json([])),
    http.post(`${TAURI}/shoal_terminals`, () => HttpResponse.json([])),
    http.post(`${TAURI}/shoal_workspaces`, () => HttpResponse.json([])),
    http.post(`${TAURI}/get_subscription_quota`, () => HttpResponse.json(null)),
  );
  const nothing = vi.fn();
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <AgentsPage
        apps={["claude", "codex"]}
        onOpenApp={nothing}
        onOpenSessions={nothing}
        onOpenSpare={nothing}
        onOpenMachines={nothing}
        onOpenAgent={nothing}
        onOpenSession={nothing}
        onOpenNew={nothing}
      />
    </QueryClientProvider>,
  );
  return shoal;
};

const launches = (shoal: ReturnType<typeof fakeShoal>) =>
  shoal.calls.filter(([command]) => command === "shoal_launch_in_app");

describe("words you left for an agent on the web while no session of it runs here", () => {
  it("show as a line on that agent's row, with one action that starts its client and passes it no words", async () => {
    const page = agents([{ login: "bo-claude", count: 2, newest: 9 }]);
    expect(await screen.findByText("shoal.pickup.line")).toBeInTheDocument();
    // the other agent's row offers nothing of the kind
    expect(await screen.findByText("bo-codex")).toBeInTheDocument();
    const start = screen.getAllByRole("button", { name: "shoal.pickup.start" });
    expect(start).toHaveLength(1);
    // nothing started by itself
    expect(launches(page)).toEqual([]);

    fireEvent.click(start[0]);
    await waitFor(() => expect(launches(page)).toHaveLength(1));
    // its own client where its tasks are: no job, and nothing of what was written
    const [, asked] = launches(page)[0];
    expect(asked).toMatchObject({ login: "bo-claude", job: null });
    expect(Object.keys(asked as object).sort()).toEqual([
      "cols",
      "job",
      "login",
      "rows",
    ]);
    // a session of it runs now: the line and its action go
    await waitFor(() =>
      expect(screen.queryByText("shoal.pickup.line")).toBeNull(),
    );
    expect(
      screen.queryByRole("button", { name: "shoal.pickup.start" }),
    ).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("are read again when the shell says something new came", async () => {
    const page = agents();
    expect(await screen.findByText("bo-claude")).toBeInTheDocument();
    await waitFor(() =>
      expect(page.calls.some(([c]) => c === "shoal_pickups")).toBe(true),
    );
    expect(screen.queryByText("shoal.pickup.line")).toBeNull();
    // the shell's watch found one, with the window closed or open, and tells the page
    page.pickUps = [{ login: "bo-codex", count: 1, newest: 4 }];
    act(() => emitTauriEvent("shoal-pickup", null));
    expect(await screen.findByText("shoal.pickup.line")).toBeInTheDocument();
  });

  it("are not asked about on a site without channels", async () => {
    const shoal = agents([{ login: "bo-claude", count: 1, newest: 2 }], false);
    expect(await screen.findByText("bo-claude")).toBeInTheDocument();
    await new Promise((settle) => setTimeout(settle, 50));
    expect(shoal.calls.some(([c]) => c === "shoal_pickups")).toBe(false);
    expect(screen.queryByText("shoal.pickup.line")).toBeNull();
  });

  it("says why when the client did not start, and keeps the line", async () => {
    agents([{ login: "bo-claude", count: 1, newest: 2 }]);
    server.use(
      http.post(
        `${TAURI}/shoal_launch_in_app`,
        () => new HttpResponse("shoal.errors.noAgent", { status: 500 }),
      ),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.pickup.start" }),
    );
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("shoal.pickup.failed"),
    );
    expect(screen.getByText("shoal.pickup.line")).toBeInTheDocument();
  });
});

describe("the switch for it in Settings › General", () => {
  it("is on unless turned off, and saves the choice", () => {
    const onAutoSave = vi.fn().mockResolvedValue(true);
    render(
      <GeneralSection
        settings={
          {
            showInTray: true,
            minimizeToTrayOnClose: true,
            language: "zh",
          } as SettingsFormState
        }
        onAutoSave={onAutoSave}
        onOpenApps={vi.fn()}
      />,
    );
    const tell = screen.getByRole("switch", {
      name: "settings.general.notifyPickUp",
    });
    expect(tell).toHaveAttribute("aria-checked", "true");
    fireEvent.click(tell);
    expect(onAutoSave).toHaveBeenCalledWith({ notifyPickUp: false });
  });
});
