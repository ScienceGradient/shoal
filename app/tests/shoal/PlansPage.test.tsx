import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";
import type { SubscriptionQuota } from "@/types/subscription";
import { PlansPage, planRows } from "@/shoal/PlansPage";
import { server } from "../msw/server";
import { getSettings } from "../msw/state";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const reading = (
  tool: string,
  source: SubscriptionQuota["source"],
  tiers: string[] = ["five_hour"],
): SubscriptionQuota => ({
  tool,
  credentialStatus: "valid",
  credentialMessage: null,
  success: true,
  tiers: tiers.map((name) => ({
    name,
    utilization: 40,
    resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
  })),
  extraUsage: null,
  source,
  error: null,
  queriedAt: Date.now() - 3 * 60_000,
});

/** Answers each client's plan reading as `readings` says (nothing read for the others) and keeps what was asked */
const answer = (readings: Record<string, SubscriptionQuota>) => {
  const asked: Record<string, unknown>[] = [];
  server.use(
    http.post(
      "http://tauri.local/get_subscription_quota",
      async ({ request }) => {
        const body = (await request.json()) as { tool: string };
        asked.push(body);
        return HttpResponse.json(
          readings[body.tool] ?? {
            ...reading(body.tool, undefined, []),
            success: false,
            credentialStatus: "not_found",
            source: undefined,
          },
        );
      },
    ),
  );
  return asked;
};

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PlansPage apps={["claude", "codex", "gemini", "agy", "copilot"]} />
    </QueryClientProvider>,
  );

describe("the Plans tab", () => {
  it("lists each client with a reading, and each shown client that can be read with its sign-in", () => {
    expect(planRows(["agy", "claude"], ["gemini", "agy", "copilot"])).toEqual([
      "claude",
      "gemini",
      "agy",
    ]);
    expect(planRows([], ["copilot", "agy", "hermes"])).toEqual([]);
  });

  it("says how each reading was taken, and names Copilot's allowances", async () => {
    answer({
      claude: reading("claude", "client"),
      codex: reading("codex", "credential"),
      copilot: reading("copilot", "client", ["premium", "copilot_chat"]),
    });
    renderPage();

    const claude = await screen.findByTestId("plan-claude");
    expect(
      within(claude).getByText(/^shoal\.source\.client/),
    ).toBeInTheDocument();
    const codex = screen.getByTestId("plan-codex");
    expect(
      within(codex).getByText(/^shoal\.source\.credential/),
    ).toBeInTheDocument();
    const copilot = screen.getByTestId("plan-copilot");
    expect(
      within(copilot).getByText("subscription.copilotPremium"),
    ).toBeInTheDocument();
    expect(
      within(copilot).getByText("subscription.copilotChat"),
    ).toBeInTheDocument();
    // Copilot has no reader with its sign-in: nothing to choose
    expect(within(copilot).queryByRole("switch")).toBeNull();
    // nothing read and nothing to choose: no row
    expect(screen.queryByTestId("plan-agy")).toBeNull();
  });

  it("reads a client with its sign-in once that is chosen, at once", async () => {
    const asked = answer({});
    renderPage();

    // Gemini CLI reports nothing itself: its row is there so the way can be chosen
    const gemini = await screen.findByTestId("plan-gemini");
    await waitFor(() =>
      expect(
        within(gemini).getByText("shoal.plans.notRead"),
      ).toBeInTheDocument(),
    );
    const choice = within(gemini).getByRole("switch", {
      name: "shoal.plans.readWithSignIn",
    });
    await waitFor(() => expect(choice).toBeEnabled());
    expect(choice).toHaveAttribute("aria-checked", "false");

    fireEvent.click(choice);
    await waitFor(() =>
      expect(getSettings().quotaReadWays).toEqual({ gemini: "credential" }),
    );
    await waitFor(() =>
      expect(asked).toContainEqual({ tool: "gemini", refresh: true }),
    );
    // the readings on the cadence never say refresh
    expect(asked.filter((body) => "refresh" in body)).toEqual([
      { tool: "gemini", refresh: true },
    ]);
  });
});
