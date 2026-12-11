import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { isWindows } from "@/lib/platform";
import { SparePage } from "@/shoal/SparePage";
import { server } from "../msw/server";
import { fakeShoal } from "../msw/shoal";
import { renderWithQueryClient } from "../utils/testQueryClient";
import { quotaGap } from "@/shoal/agents";
import { QuotaGaps } from "@/shoal/QuotaGaps";
import type { CredentialStatus, SubscriptionQuota } from "@/types/subscription";

function reading(
  credentialStatus: CredentialStatus,
  success = false,
  tiers: SubscriptionQuota["tiers"] = [],
): SubscriptionQuota {
  return {
    tool: "claude",
    credentialStatus,
    credentialMessage: null,
    success,
    tiers,
    extraUsage: null,
    error: null,
    queriedAt: null,
  };
}

describe("why a plan shows no window", () => {
  it("says nothing of a plan that shows one, or of one not read yet", () => {
    const shown = reading("valid", true, [
      { name: "five_hour", utilization: 40, resetsAt: null },
    ]);
    expect(quotaGap("claude", shown, false, undefined)).toBeNull();
    expect(quotaGap("claude", undefined, false, undefined)).toBeNull();
  });

  it("tells a command not found from a sign-in to fix", () => {
    expect(quotaGap("claude", reading("not_found"), false, undefined)).toBe(
      "noCommand",
    );
    expect(quotaGap("agy", reading("not_found"), false, "client")).toBe(
      "noCommand",
    );
    // read with the sign-in, not found means there is no sign-in to read
    expect(quotaGap("claude", reading("not_found"), false, "credential")).toBe(
      "signIn",
    );
    expect(quotaGap("claude", reading("expired"), false, undefined)).toBe(
      "expired",
    );
    expect(
      quotaGap("claude", reading("refresh_pending"), false, undefined),
    ).toBe("refreshing");
    expect(quotaGap("claude", reading("parse_error"), false, undefined)).toBe(
      "unreadable",
    );
  });

  it("distinguishes an explicit Gemini CLI read from an automatic credential read", () => {
    expect(quotaGap("gemini", reading("not_found"), false, "client")).toBe(
      "readBySignIn",
    );
    const fromSignIn = {
      ...reading("not_found"),
      tool: "gemini",
      source: "credential" as const,
    };
    expect(quotaGap("gemini", fromSignIn, false, undefined)).toBe("signIn");
  });

  it("explains the detected Claude Desktop install without mislabeling other errors", () => {
    expect(
      quotaGap("claude", reading("not_found"), false, undefined, true),
    ).toBe("desktopSignIn");
    expect(
      quotaGap("claude", reading("parse_error"), false, undefined, true),
    ).toBe("unreadable");
    expect(quotaGap("agy", reading("not_found"), false, "client", true)).toBe(
      "noCommand",
    );
  });

  it("tells a client that ran and reported no plan from one with no window now", () => {
    expect(quotaGap("claude", reading("valid"), false, undefined)).toBe(
      "signIn",
    );
    expect(quotaGap("claude", reading("valid", true), false, undefined)).toBe(
      "noWindows",
    );
  });

  it("calls a reading that failed with nothing earlier a failure that may pass", () => {
    expect(quotaGap("codex", undefined, true, undefined)).toBe("failed");
    expect(
      quotaGap("claude", reading("not_found"), true, undefined, true),
    ).toBe("failed");
  });
});

it.runIf(isWindows())(
  "shows a desktop-managed Claude gap beside a working Codex meter without session history",
  async () => {
    const tauri = "http://tauri.local";
    server.use(
      http.post(`${tauri}/list_sessions`, () => HttpResponse.json([])),
      http.post(`${tauri}/quota_history`, () => HttpResponse.json({})),
      http.post(`${tauri}/get_tool_versions`, () =>
        HttpResponse.json([
          { name: "claude", version: "2.1.345", managed_by: "claude_desktop" },
        ]),
      ),
      http.post(`${tauri}/get_subscription_quota`, async ({ request }) => {
        const { tool } = (await request.json()) as { tool: string };
        return HttpResponse.json(
          tool === "claude"
            ? reading("not_found")
            : {
                ...reading("valid", true, [
                  {
                    name: "five_hour",
                    utilization: 65,
                    resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
                  },
                ]),
                tool,
              },
        );
      }),
    );
    fakeShoal();
    const openNew = vi.fn();
    renderWithQueryClient(
      <SparePage
        apps={["claude", "codex"]}
        onOpenUsage={vi.fn()}
        onOpenPlans={vi.fn()}
        onOpenNew={openNew}
      />,
    );
    expect(
      await screen.findByText("shoal.quotaGap.desktopSignIn"),
    ).toBeVisible();
    expect(await screen.findByText("35%")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", {
        name: "shoal.quotaGap.action.openNewSession",
      }),
    );
    expect(openNew).toHaveBeenCalledOnce();
  },
);

describe("the list of plans that could not be read", () => {
  it("is not there when every plan was read", () => {
    const { container } = render(<QuotaGaps gaps={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("names each client with its reason, and leads to the page that fixes it", () => {
    const onOpenSignIn = vi.fn();
    const onOpenPlans = vi.fn();
    render(
      <QuotaGaps
        gaps={[
          { app: "claude", gap: "noCommand" },
          { app: "gemini", gap: "readBySignIn" },
          { app: "codex", gap: "failed" },
        ]}
        onOpenSignIn={onOpenSignIn}
        onOpenPlans={onOpenPlans}
      />,
    );
    expect(screen.getByText("shoal.quotaGap.noCommand")).toBeInTheDocument();
    expect(screen.getByText("shoal.quotaGap.failed")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", {
        name: "shoal.quotaGap.action.openNewSession",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.quotaGap.action.plans" }),
    );
    expect(onOpenSignIn).toHaveBeenCalledOnce();
    expect(onOpenPlans).toHaveBeenCalledOnce();
    // a failure that may pass has nothing to do but wait
    expect(screen.getAllByRole("button")).toHaveLength(2);
  });
});
