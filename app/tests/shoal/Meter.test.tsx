import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import i18n from "i18next";
import { en, zh } from "@/i18n/locales";
import { Meter, paceAt } from "@/shoal/Meter";
import type { QuotaWindow } from "@/shoal/agents";
import { createTestQueryClient } from "../utils/testQueryClient";

const HOUR = 3_600_000;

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

  it("marks where the window is in its time, when its length is known", () => {
    const now = Date.UTC(2026, 10, 13, 12);
    // a five-hour window resetting in three hours is two fifths through
    const running = windowWith(
      60,
      "five_hour",
      new Date(now + 3 * HOUR).toISOString(),
    );
    expect(paceAt(running, now)).toBe(40);
    // written as what is left, the mark stands where an even pace would leave the level now: at 60
    const { container } = draw(running, now);
    const mark = [...container.querySelectorAll<HTMLElement>("[style]")].find(
      (el) => el.style.insetInlineStart,
    );
    expect(mark?.style.insetInlineStart).toBe("60%");
    // a window of unknown length, or one already reset, has no mark
    expect(paceAt(windowWith(60, "weekly_credits", null), now)).toBeNull();
    expect(
      paceAt(
        windowWith(60, "five_hour", new Date(now - HOUR).toISOString()),
        now,
      ),
    ).toBeNull();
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
