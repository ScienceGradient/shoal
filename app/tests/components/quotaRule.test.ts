import { describe, expect, it } from "vitest";
import i18n from "i18next";
import { en, zh } from "@/i18n/locales";
import {
  aboutToReset,
  forecast,
  intoKeep,
  isLow,
  leftOf,
  spareSoon,
  tableLabel,
  windowSpan,
} from "@/components/quota/rule";
import { windowLabel } from "@/shoal/agents";
import table from "../../crates/shoal-quota/src/rule.json";
import cases from "../../crates/shoal-quota/tests/fixtures/rule_cases.json";

const HOUR = 3_600_000;
const NOW = cases.now;
const at = (minutes: number | null) =>
  minutes == null ? null : new Date(NOW + minutes * 60_000).toISOString();

describe("the one rule about a plan's windows", () => {
  // the shell's rule (crates/shoal-quota/src/rule.rs) is held to these same cases
  it.each(cases.windows)(
    "says of $name at $used% used what the shell says",
    (c) => {
      const line = {
        key: c.name,
        left: leftOf(c.used),
        resetsAt: at(c.resetsInMinutes),
      };
      expect(line.left).toBe(c.left);
      expect(isLow(line.left)).toBe(c.low);
      const ahead = forecast(line, NOW);
      if (c.runsOutInMinutes != null) {
        expect(ahead?.kind).toBe("runsOut");
        const ms = ahead?.kind === "runsOut" ? ahead.at - NOW : 0;
        expect(Math.floor(ms / 60_000)).toBe(c.runsOutInMinutes);
      } else if (c.unused != null) {
        expect(ahead).toEqual({ kind: "unused", percent: c.unused });
      } else expect(ahead).toBeNull();
      expect(spareSoon(line, c.keep, NOW)).toBe(c.spare);
      expect(aboutToReset(line, NOW)).toBe(c.aboutToReset);
    },
  );

  it.each(cases.names)("knows $name by its length and its name", (c) => {
    expect(windowSpan(c.name)).toBe(c.hours == null ? null : c.hours * HOUR);
    expect(tableLabel(c.name, "en")).toBe(c.en);
    expect(tableLabel(c.name, "zh")).toBe(c.zh);
  });

  it("calls every window in the page's own words what the tray and the notices call it", async () => {
    for (const [language, tree] of [
      ["en", en],
      ["zh", zh],
    ] as const) {
      const words = i18n.createInstance();
      await words.init({
        lng: language,
        resources: { [language]: { translation: tree } },
        interpolation: { escapeValue: false },
      });
      for (const row of table.windows)
        expect(windowLabel(words.t, row.name)).toBe(row[language]);
      // a window nobody named is called by its length
      expect(windowLabel(words.t, "3_hour")).toBe(
        tableLabel("3_hour", language),
      );
      expect(windowLabel(words.t, "14_day")).toBe(
        tableLabel("14_day", language),
      );
    }
  });
});

describe("intoKeep", () => {
  const line = (
    key: string,
    left: number,
    hours: number | null,
  ): Parameters<typeof intoKeep>[0] => ({
    key,
    left,
    resetsAt: hours == null ? null : new Date(NOW + hours * HOUR).toISOString(),
  });

  it("is true once no more is left than the person keeps", () => {
    expect(intoKeep(line("five_hour", 20, 4.9), 20, NOW)).toBe(true);
    expect(intoKeep(line("five_hour", 21, 4.9), 20, NOW)).toBe(false);
    // a window with no length or no reset time says only what is left
    expect(intoKeep(line("credits", 15, 10), 20, NOW)).toBe(true);
    expect(intoKeep(line("credits", 60, 10), 20, NOW)).toBe(false);
    expect(intoKeep(line("five_hour", 60, null), 20, NOW)).toBe(false);
  });

  it("is true when the person's own pace takes the window down to what they keep", () => {
    // two hours in, 60 used: it runs out before the reset
    expect(intoKeep(line("five_hour", 40, 3), 20, NOW)).toBe(true);
    // four hours in, 68 used: 15 will be left at the reset, under the 20 kept
    expect(intoKeep(line("five_hour", 32, 1), 20, NOW)).toBe(true);
    // four hours in, 30 used: 63 will be left, well over the 20 kept
    expect(intoKeep(line("five_hour", 70, 1), 20, NOW)).toBe(false);
    // keeping more asks sooner; keeping nothing asks only when it runs out
    expect(intoKeep(line("five_hour", 70, 1), 65, NOW)).toBe(true);
    expect(intoKeep(line("five_hour", 32, 1), 0, NOW)).toBe(false);
  });

  it("is false for a window that has already reset, and for one with no reading", () => {
    expect(intoKeep(line("five_hour", 5, -1), 20, NOW)).toBe(false);
    expect(intoKeep(line("five_hour", Number.NaN, 2), 20, NOW)).toBe(false);
  });
});
