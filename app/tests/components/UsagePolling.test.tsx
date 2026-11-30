import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import UsageFooter from "@/components/UsageFooter";
import { usageApi, type AppId } from "@/lib/api";
import type { Provider } from "@/types";

vi.mock("@/components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("@/components/quota/useQuotaDisplay", () => ({
  useQuotaDisplay: () => "left",
}));

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe.each(["footer"] as const)("%s usage polling", () => {
  let client: QueryClient;
  let query: MockInstance<typeof usageApi.query>;

  beforeEach(() => {
    vi.useFakeTimers();
    client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    query = vi.spyOn(usageApi, "query").mockResolvedValue({
      success: true,
      data: [
        { planName: "Plan A", remaining: 10, unit: "USD" },
        { planName: "Plan B", remaining: 20, unit: "USD" },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    client.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function renderUsage({
    appId = "claude",
    interval = 1,
    enabled = true,
  }: {
    appId?: AppId;
    interval?: number | null;
    enabled?: boolean;
  } = {}) {
    const provider: Provider = {
      id: "usage-provider",
      name: "Usage provider",
      category: "custom",
      settingsConfig: {
        env: { ANTHROPIC_BASE_URL: "https://example.com" },
      },
      meta: {
        usage_script: {
          enabled,
          autoQueryInterval: interval ?? undefined,
        },
      },
    };

    render(
      <QueryClientProvider client={client}>
        <UsageFooter
          provider={provider}
          providerId={provider.id}
          appId={appId}
          usageEnabled={enabled}
        />
      </QueryClientProvider>,
    );
    await advance(1);
  }

  it.each([{ appId: "claude" as const }, { appId: "opencode" as const }])(
    "refreshes every minute for %j",
    async (options) => {
      await renderUsage(options);
      expect(query).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledWith("usage-provider", options.appId);

      await advance(60_000);
      expect(query).toHaveBeenCalledTimes(2);
      await advance(60_000);
      expect(query).toHaveBeenCalledTimes(3);
    },
  );

  it.each([0, null])(
    "does not poll with a zero or unset interval (%s)",
    async (interval) => {
      await renderUsage({ interval });
      expect(query).toHaveBeenCalledTimes(1);
      await advance(180_000);
      expect(query).toHaveBeenCalledTimes(1);
    },
  );

  it("does not query when usage is disabled", async () => {
    await renderUsage({ enabled: false });
    await advance(180_000);
    expect(query).not.toHaveBeenCalled();
  });
});
