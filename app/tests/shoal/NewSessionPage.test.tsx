import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NewSessionPage } from "@/shoal/NewSessionPage";
import { server } from "../msw/server";
import { renderWithQueryClient } from "../utils/testQueryClient";

// Claude Code and DeepSeek Harness are installed.
vi.mock("@/components/apps/useToolManagement", async (original) => {
  const real =
    await original<typeof import("@/components/apps/useToolManagement")>();
  const tools = {
    toolVersionByName: new Map([
      [
        "claude",
        {
          name: "claude",
          version: "2.1.332",
          latest_version: null,
          error: null,
          installed_but_broken: false,
          env_type: "macos",
          wsl_distro: null,
          update_blocked_by_node: null,
        },
      ],
      [
        "dsh",
        {
          name: "dsh",
          version: "0.2.2-rc.5",
          latest_version: null,
          error: null,
          installed_but_broken: false,
          env_type: "windows",
          wsl_distro: null,
          update_blocked_by_node: null,
        },
      ],
    ]),
    installReports: {},
    isLoadingTools: false,
    loadingTools: {},
    busyTools: new Map(),
    toolProgress: new Map(),
    updatableToolNames: [],
    isAnyBusy: false,
    pendingUpgrade: null,
    handleRunToolAction: vi.fn(),
    handleConfirmUpgrade: vi.fn(),
    handleCancelUpgrade: vi.fn(),
    checkForUpdates: vi.fn(),
  };
  return { ...real, useToolManagement: () => tools };
});

const TAURI = "http://tauri.local";

/** The page over a computer where Claude Code is signed in to its plan; `launches` is what it was asked to start */
function show(envKeys: string[] = []) {
  const launches: Record<string, unknown>[] = [];
  server.use(
    http.post(`${TAURI}/shoal_client_status`, () =>
      HttpResponse.json([
        {
          app: "claude",
          signedIn: true,
          method: "subscription",
          plan: "max",
        },
      ]),
    ),
    http.post(`${TAURI}/shoal_env_keys`, () => HttpResponse.json(envKeys)),
    http.post(`${TAURI}/shoal_terminals`, () => HttpResponse.json([])),
    http.post(`${TAURI}/shoal_link`, () =>
      HttpResponse.json({
        site: "https://shoal.club",
        device: "",
        operator: null,
        agents: [],
      }),
    ),
    http.post(`${TAURI}/shoal_open_tool_in_app`, async ({ request }) => {
      launches.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json({ id: "t2", app: "dsh", startedAt: 1 });
    }),
    http.post(`${TAURI}/open_provider_terminal_in_app`, async ({ request }) => {
      launches.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json({
        id: "t1",
        app: "claude",
        title: "Claude Default",
        startedAt: 1,
      });
    }),
  );
  renderWithQueryClient(<NewSessionPage />);
  return launches;
}

const phone = () => screen.queryByRole("switch", { name: "shoal.new.phone" });
const openSettings = async () =>
  fireEvent.click(
    await screen.findByRole("button", { name: "common.settings" }),
  );
const start = () =>
  fireEvent.click(screen.getByRole("button", { name: /shoal.harness.open/ }));

describe("NewSessionPage: reaching a session from the phone", () => {
  beforeEach(() => window.localStorage.clear());

  it("explains DSH before launching and keeps New session for interactive terminals", async () => {
    const launches = show();
    fireEvent.click(
      await screen.findByRole("button", { name: /DeepSeek Harness/ }),
    );
    const row = within(
      await screen.findByRole("listitem", { name: "DeepSeek Harness" }),
    );
    expect(row.getByText("shoal.errors.dshTerminalUnavailable")).toBeVisible();
    expect(
      row.queryByRole("button", { name: "shoal.harness.open" }),
    ).toBeNull();
    fireEvent.keyDown(document.body, { key: "Enter" });
    await waitFor(() => expect(launches).toHaveLength(0));
  });

  it("Claude Code on its own sign-in can be started with its Remote Control, the flag last", async () => {
    const launches = show();
    await openSettings();
    // off until chosen, and the launch is as it always was
    await waitFor(() => expect(phone()).not.toBeNull());
    expect(phone()).toHaveAttribute("aria-checked", "false");
    start();
    await waitFor(() => expect(launches).toHaveLength(1));
    expect(launches[0]).toMatchObject({
      providerId: "claude-1",
      app: "claude",
    });
    expect(launches[0].extraArgs).toBeUndefined();

    // chosen: the flag goes after what the person typed, which alone is remembered as typed
    fireEvent.click(phone()!);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "--model opus" },
    });
    start();
    await waitFor(() => expect(launches).toHaveLength(2));
    expect(launches[1].extraArgs).toBe("--model opus --remote-control");
    expect(
      window.localStorage.getItem("shoal-workbench:terminal:extra-args:claude"),
    ).toBe("--model opus");
    expect(window.localStorage.getItem("shoal-workbench:terminal:phone")).toBe(
      "1",
    );

    // on a key it would start without it: the switch goes with the sign-in, and so does the flag
    fireEvent.click(screen.getByRole("radio", { name: /Claude Custom/ }));
    expect(phone()).toBeNull();
    start();
    await waitFor(() => expect(launches).toHaveLength(3));
    expect(launches[2]).toMatchObject({
      providerId: "claude-2",
      extraArgs: "--model opus",
    });
  });

  it("is not offered while a key in the environment would be used in the sign-in's place", async () => {
    show(["ANTHROPIC_API_KEY"]);
    await openSettings();
    expect(
      await screen.findByRole("switch", { name: "shoal.new.record" }),
    ).toBeInTheDocument();
    await screen.findByText("shoal.harness.billing");
    expect(phone()).toBeNull();
  });
});
