import { describe, expect, it } from "vitest";
import { LANGUAGES } from "@/i18n/languages";
import { en, zh } from "@/i18n/locales";

const files: Record<(typeof LANGUAGES)[number], unknown> = { en, zh };

/** Every sentence's key, without a plural ending: languages differ in which plural forms they have. */
function keys(tree: unknown, path: string[] = [], out = new Set<string>()) {
  if (typeof tree === "string")
    out.add(path.join(".").replace(/_(zero|one|two|few|many|other)$/, ""));
  else if (tree && typeof tree === "object")
    for (const [key, child] of Object.entries(tree))
      keys(child, [...path, key], out);
  return out;
}

describe("the languages on offer", () => {
  it.each(LANGUAGES)("%s has every sentence the interface uses", (language) => {
    const have = keys(files[language]);
    const missing = [...keys(en)].filter((key) => !have.has(key));
    expect(missing).toEqual([]);
  });
});
