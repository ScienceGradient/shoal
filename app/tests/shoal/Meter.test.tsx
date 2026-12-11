import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import i18n from "i18next";
import { en, zh } from "@/i18n/locales";
import { Meter } from "@/shoal/Meter";
import type { QuotaWindow } from "@/shoal/agents";
import { createTestQueryClient } from "../utils/testQueryClient";

function windowWith(
  left: number,
  key = "weekly",
  resetsAt: string | null = null,
): QuotaWindow {
  return {
    app: "claude",
    label: "Weekly",
    line: { key, left, tone: "normal", resetsAt },
    readAt: null,
  } as unknown as QuotaWindow;
}

function draw(window: QuotaWindow, now = 0) {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <Meter window={window} now={now} locale="en" />
    </QueryClientProvider>,
  );
}

describe("a quota window", () => {
  it("says what its figure says: written as what is left, the teal is what is left", () => {
    const { container } = draw(windowWith(98));
    const level = container.querySelector<HTMLElement>(".bg-data-teal");
    expect(level?.style.width).toBe("98%");
    expect(container.textContent).toContain("98%");
  });

  it("with nothing left is empty, and with nothing known has no fill and a dash", () => {
    const none = draw(windowWith(0));
    expect(none.container.querySelector(".bg-data-teal")).toBeNull();
    expect(none.container.textContent).toContain("0%");
    const unknown = draw(windowWith(Number.NaN));
    expect(unknown.container.querySelector(".bg-data-teal")).toBeNull();
    expect(unknown.container.textContent).toContain("—");
  });

  it("draws the level alone, in the figure's tone, with no other mark on it", () => {
    const now = Date.UTC(2026, 10, 13, 12);
    const low = {
      ...windowWith(
        12,
        "five_hour",
        new Date(now + 3 * 3_600_000).toISOString(),
      ),
      line: {
        key: "five_hour",
        left: 12,
        tone: "warning",
        resetsAt: new Date(now + 3 * 3_600_000).toISOString(),
      },
    } as unknown as QuotaWindow;
    const { container } = draw(low, now);
    const level = container.querySelector<HTMLElement>(".bg-data-sand");
    expect(level?.style.width).toBe("12%");
    expect(container.querySelector(".bg-data-teal")).toBeNull();
    // no pace mark, no hatch: the bar's only part is its level
    expect(container.querySelector(".shoal-hatch-over")).toBeNull();
    expect(
      [...container.querySelectorAll<HTMLElement>("[style]")].filter(
        (el) => el.style.insetInlineStart,
      ),
    ).toHaveLength(0);
  });

  // the figure is cut out of the sentence to be set apart: both languages, both ways of writing it, keep it whole
  it("finds the figure in the sentence in both languages, left and used", () => {
    for (const bundle of [en, zh]) {
      const t = i18n.createInstance(
        {
          lng: "x",
          resources: { x: { translation: bundle } },
          interpolation: { escapeValue: false },
        },
        () => {},
      ).t;
      expect(t("shoal.plans.left", { left: 42 }).split("42%")).toHaveLength(2);
      expect(t("quota.used", { value: 58 }).split("58%")).toHaveLength(2);
    }
  });
});
