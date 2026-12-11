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
import type { KitStatus } from "@/lib/api/shoal";
import { onOpenPairing } from "@/shoal/link";
import { isWindows } from "@/lib/platform";
import { openWelcome, Welcome } from "@/shoal/Welcome";
import { server } from "../msw/server";
import { fakeShoal, NOBODY } from "../msw/shoal";
import { getSettings } from "../msw/state";
import { createTestQueryClient } from "../utils/testQueryClient";

const TAURI = "http://tauri.local";

/**
 * A fresh install with no session on the computer; `found` are the clients a sign-in would ask for, by the command's
 * ids, as the shell's status says them.
 */
const firstRun = (found: string[], more: Partial<KitStatus> = {}) => {
  server.use(
    http.post(`${TAURI}/get_settings`, () =>
      HttpResponse.json({ showInTray: true, language: "en" }),
    ),
    http.post(`${TAURI}/list_sessions`, () => HttpResponse.json([])),
  );
  const shoal = fakeShoal({ ...NOBODY, found, ...more });
  const onInstall = vi.fn();
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <Welcome apps={["claude", "codex"]} onInstall={onInstall} />
    </QueryClientProvider>,
  );
  return { onInstall, shoal };
};

describe("Welcome", () => {
  it.each([
    ["client", "shoal.welcome.cardSourceClient"],
    ["credential", "shoal.welcome.cardSourceCredential"],
  ])("says how the quota it features was read: %s", async (source, said) => {
    server.use(
      http.post(`${TAURI}/get_settings`, () =>
        HttpResponse.json({ showInTray: true, language: "en" }),
      ),
      http.post(`${TAURI}/list_sessions`, () =>
        HttpResponse.json([
          {
            providerId: "codex",
            sessionId: "s1",
            projectDir: "/work",
            createdAt: Date.now() - 600_000,
            lastActiveAt: Date.now() - 60_000,
          },
        ]),
      ),
      http.post(`${TAURI}/get_subscription_quota`, async ({ request }) => {
        const { tool } = (await request.json()) as { tool: string };
        return HttpResponse.json({
          tool,
          credentialStatus: tool === "codex" ? "valid" : "not_found",
          credentialMessage: null,
          success: tool === "codex",
          tiers:
            tool === "codex"
              ? [
                  {
                    name: "five_hour",
                    utilization: 30,
                    resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
                  },
                ]
              : [],
          extraUsage: null,
          source: tool === "codex" ? source : undefined,
          error: null,
          queriedAt: Date.now(),
        });
      }),
    );
    fakeShoal(NOBODY);
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <Welcome apps={["claude", "codex"]} onInstall={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(said)).toBeInTheDocument();
    // and what the workbench writes into a client's files
    expect(screen.getByText("shoal.welcome.untouchedHint")).toBeInTheDocument();
  });

  it.runIf(isWindows())(
    "explains the desktop-managed CLI on first run without a session",
    async () => {
      server.use(
        http.post(`${TAURI}/get_tool_versions`, () =>
          HttpResponse.json([
            {
              name: "claude",
              version: "2.1.345",
              managed_by: "claude_desktop",
            },
          ]),
        ),
        http.post(`${TAURI}/get_subscription_quota`, () =>
          HttpResponse.json({
            tool: "claude",
            success: false,
            tiers: [],
            credentialStatus: "not_found",
            source: "client",
          }),
        ),
      );
      firstRun([]);
      expect(
        await screen.findByText("shoal.quotaGap.desktopSignIn"),
      ).toBeVisible();
      expect(screen.queryByText("shoal.welcome.noClients")).toBeNull();
    },
  );

  it("counts a client that is installed but has no session yet as found, and offers to connect", async () => {
    firstRun(["claude-code"]);
    const connect = vi.fn();
    const stop = onOpenPairing(connect);
    expect(
      await screen.findByText("shoal.welcome.noSessions"),
    ).toBeInTheDocument();
    expect(screen.queryByText("shoal.welcome.noClients")).toBeNull();
    // the one main action opens the dialog the shoal command signs this computer in through, and the first run is seen
    fireEvent.click(screen.getByRole("button", { name: "shoal.pair.open" }));
    expect(connect).toHaveBeenCalledTimes(1);
    stop();
    await waitFor(() =>
      expect(getSettings().firstRunNoticeConfirmed).toBe(true),
    );
  });

  it("with no client installed, says so and leads to installing one", async () => {
    const { onInstall } = firstRun([]);
    expect(
      await screen.findByText("shoal.welcome.noClients"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "shoal.pair.open" }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.welcome.install" }),
    );
    expect(onInstall).toHaveBeenCalled();
  });

  it("reads as the Connect dialog's button does on a computer the earlier app connected", async () => {
    firstRun(["claude-code"], {
      earlier: {
        operator: "bo",
        agents: [{ client: "claude-code", login: "bo-claude" }],
      },
    });
    const connect = vi.fn();
    const stop = onOpenPairing(connect);
    const carry = await screen.findByRole("button", {
      name: "shoal.pair.continueAs",
    });
    // and in place of the pitch says whom it continues, as the Connect dialog does
    expect(screen.getByText("shoal.pair.carry")).toBeInTheDocument();
    expect(screen.queryByText("shoal.welcome.intro")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "shoal.pair.open" }),
    ).toBeNull();
    fireEvent.click(carry);
    expect(connect).toHaveBeenCalledTimes(1);
    stop();
  });

  it("offers the plain Connect where the earlier app's agent has no client here any more", async () => {
    const { shoal } = firstRun(["codex"], {
      earlier: {
        operator: "bo",
        agents: [{ client: "claude-code", login: "bo-claude" }],
      },
    });
    await waitFor(() => expect(shoal.reads).toBeGreaterThan(0));
    expect(
      await screen.findByRole("button", { name: "shoal.pair.open" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "shoal.pair.continueAs" }),
    ).toBeNull();
    expect(screen.queryByText("shoal.pair.carry")).toBeNull();
    expect(screen.getByText("shoal.welcome.intro")).toBeInTheDocument();
  });

  it("counts every client a sign-in would find, not Claude Code and Codex alone", async () => {
    firstRun(["gemini-cli", "qwen-code"]);
    await waitFor(() =>
      expect(screen.getAllByText("shoal.welcome.found")).toHaveLength(2),
    );
    expect(screen.queryByText("shoal.welcome.noClients")).toBeNull();
    expect(
      screen.getByRole("button", { name: "shoal.pair.open" }),
    ).toBeInTheDocument();
  });

  it("does not send a person to install a client when the shoal command could not be read", async () => {
    const { shoal } = firstRun([], {
      installed: true,
      error: "too old for this",
    });
    await waitFor(() => expect(shoal.reads).toBeGreaterThan(0));
    // a moment for what it said to be drawn
    await new Promise((settle) => setTimeout(settle, 50));
    expect(
      screen.getByRole("button", { name: "shoal.pair.open" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("shoal.welcome.noClients")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "shoal.welcome.install" }),
    ).toBeNull();
  });
  it("looking around first leads to starting a session in a client found here", async () => {
    const { onInstall } = firstRun(["codex"]);
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.welcome.start" }),
    );
    expect(onInstall).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(getSettings().firstRunNoticeConfirmed).toBe(true),
    );
    expect(screen.queryByText("shoal.welcome.untouched")).toBeNull();
  });

  it("once seen, stays shut until asked for again, and closes again without a write", async () => {
    server.use(
      http.post(`${TAURI}/get_settings`, () =>
        HttpResponse.json({
          showInTray: true,
          language: "en",
          firstRunNoticeConfirmed: true,
        }),
      ),
      http.post(`${TAURI}/list_sessions`, () => HttpResponse.json([])),
    );
    fakeShoal({ ...NOBODY, found: ["codex"] });
    const saved = vi.fn();
    server.use(
      http.post(`${TAURI}/save_settings`, () => {
        saved();
        return HttpResponse.json(true);
      }),
    );
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <Welcome apps={["claude", "codex"]} onInstall={vi.fn()} />
      </QueryClientProvider>,
    );
    // a moment for the settings to be read
    await new Promise((settle) => setTimeout(settle, 50));
    expect(screen.queryByText("shoal.welcome.untouched")).toBeNull();
    act(() => openWelcome());
    expect(
      await screen.findByText("shoal.welcome.untouched"),
    ).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    await waitFor(() =>
      expect(screen.queryByText("shoal.welcome.untouched")).toBeNull(),
    );
    expect(saved).not.toHaveBeenCalled();
  });
});
