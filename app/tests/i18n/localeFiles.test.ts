import { describe, expect, it } from "vitest";
import { en as enTree, localeFiles, zh as zhTree } from "@/i18n/locales";

/** Every sentence's key, without a plural ending: languages differ in which plural forms they have. */
function keys(tree: unknown, path: string[] = [], out = new Set<string>()) {
  if (typeof tree === "string")
    out.add(path.join(".").replace(/_(zero|one|two|few|many|other)$/, ""));
  else if (tree && typeof tree === "object")
    for (const [key, child] of Object.entries(tree))
      keys(child, [...path, key], out);
  return out;
}

const en = localeFiles("en");
const zh = localeFiles("zh");

describe("the locale files, by area", () => {
  it("has the same files in English and Chinese", () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    for (const area of [
      "common",
      "shoal",
      "sessions",
      "usage",
      "settings",
      "apps",
      "link",
      "mas",
      "harness",
    ])
      expect(Object.keys(en)).toContain(area);
  });

  it.each(Object.keys(en))("%s has the same keys in both", (area) => {
    const english = keys(en[area]);
    const chinese = keys(zh[area]);
    expect([...english].filter((key) => !chinese.has(key))).toEqual([]);
    expect([...chinese].filter((key) => !english.has(key))).toEqual([]);
  });

  it("merges the files into one tree: a branch two files add to keeps the keys of both", () => {
    // mas.json adds to shoal.nav, shoal.errors and settings.general, which shoal.json and settings.json bring
    expect(en.mas.shoal.nav.local).toBe("Local projects");
    expect(en.shoal.shoal.nav.local).toBeUndefined();
    for (const [tree, files] of [
      [enTree, en],
      [zhTree, zh],
    ] as const) {
      expect(tree.shoal.nav.local).toBe(files.mas.shoal.nav.local);
      expect(tree.shoal.nav.sources).toBe(files.shoal.shoal.nav.sources);
      expect(tree.shoal.errors.confirmCheck).toBe(
        files.mas.shoal.errors.confirmCheck,
      );
      // every area file may add errors of its own: the tree has each file's, and no two files name the same one
      const perFile = Object.values(files).map((file) =>
        Object.keys(file.shoal?.errors ?? {}),
      );
      expect(Object.keys(tree.shoal.errors).length).toBe(perFile.flat().length);
      expect(new Set(perFile.flat()).size).toBe(perFile.flat().length);
      expect(tree.settings.general.trustLocalProjects).toBe(
        files.mas.settings.general.trustLocalProjects,
      );
      expect(tree.settings.general.trayStyle).toBe(
        files.settings.settings.general.trayStyle,
      );
    }
  });

  it("says each sentence in one file only", () => {
    const seen = new Map<string, string>();
    const twice: string[] = [];
    for (const [area, tree] of Object.entries(en))
      for (const key of keys(tree)) {
        if (seen.has(key)) twice.push(`${key} (${seen.get(key)}, ${area})`);
        seen.set(key, area);
      }
    expect(twice).toEqual([]);
  });
});
