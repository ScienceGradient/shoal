import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let loadedI18n:
  | { changeLanguage: (language: string) => Promise<unknown> }
  | undefined;

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
});
afterEach(async () => {
  await loadedI18n?.changeLanguage("zh");
  loadedI18n = undefined;
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("language detection on first launch", () => {
  it.each(["zh", "zh-CN", "zh-TW", "zh-Hant-HK"])(
    "reads %s as Chinese",
    async (language) => {
      vi.stubGlobal("navigator", { language });
      const { default: i18n } = await import("@/i18n");
      loadedI18n = i18n;
      expect(i18n.language).toBe("zh");
    },
  );
  // Japanese and Turkish have files, but not every sentence: a system in those languages gets English, whole
  it.each(["ja-JP", "tr", "tr-TR", "de-DE", "fr", "ko-KR", "en-GB"])(
    "uses English for system language %s",
    async (language) => {
      vi.stubGlobal("navigator", { language });
      const { default: i18n } = await import("@/i18n");
      loadedI18n = i18n;
      expect(i18n.language).toBe("en");
      expect(i18n.t("common.save")).toBe("Save");
    },
  );
  it("keeps a saved language instead of overriding it with the system language", async () => {
    localStorage.setItem("language", "en");
    vi.stubGlobal("navigator", { language: "zh-CN" });
    const { default: i18n } = await import("@/i18n");
    loadedI18n = i18n;
    expect(i18n.language).toBe("en");
  });
  it("does not keep a saved language that is no longer offered", async () => {
    localStorage.setItem("language", "ja");
    vi.stubGlobal("navigator", { language: "ja-JP" });
    const { default: i18n } = await import("@/i18n");
    loadedI18n = i18n;
    expect(i18n.language).toBe("en");
  });
});
