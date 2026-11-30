import { describe, expect, it } from "vitest";
import type { Provider } from "@/types";
import type { QuotaWindow } from "@/shoal/agents";
import { cardsWithUsage, windowsByApp } from "@/shoal/PlansPage";

const window = (app: QuotaWindow["app"], label: string): QuotaWindow => ({
  app,
  label,
  readAt: 1,
  line: {
    key: label,
    left: 40,
    tone: "normal",
    text: "",
  } as QuotaWindow["line"],
});

describe("plans at a glance", () => {
  it("groups each subscription's windows under its client, in order", () => {
    const grouped = windowsByApp([
      window("claude", "5h"),
      window("claude", "7d"),
      window("codex", "5h"),
    ]);
    expect(grouped.map(([app, w]) => [app, w.map((x) => x.label)])).toEqual([
      ["claude", ["5h", "7d"]],
      ["codex", ["5h"]],
    ]);
  });

  it("lists only the model sources with a usage query switched on", () => {
    const card = (id: string, enabled: boolean, sortIndex = 0) =>
      ({
        id,
        name: id,
        settingsConfig: {},
        sortIndex,
        meta: { usage_script: { enabled } },
      }) as unknown as Provider;
    const cards = cardsWithUsage(
      ["claude", "codex"],
      [
        {
          glm: card("glm", true, 2),
          kimi: card("kimi", true, 1),
          off: card("off", false),
        },
        undefined,
      ],
    );
    expect(cards.map((c) => `${c.app}:${c.provider.id}`)).toEqual([
      "claude:kimi",
      "claude:glm",
    ]);
  });
});
