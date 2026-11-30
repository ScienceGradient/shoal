// Which languages the interface is offered in. Apart from index.ts, which loads the sentences, so that a page can
// read the list without starting i18n.

/**
 * Only the languages that have every sentence (tests/shoal/languages.test.ts). The Traditional Chinese, Japanese and
 * Turkish files beside these two lack Shoal's own pages, so a reader would get half a screen in English; they stay
 * in the tree until someone completes them, and are not loaded.
 */
export const LANGUAGES = ["en", "zh"] as const;
export type Language = (typeof LANGUAGES)[number];

/** The offered language for a locale's name: any Chinese reads zh, every other language English. */
export const languageOf = (locale?: string | null): Language | undefined => {
  const name = locale?.trim().toLowerCase();
  if (!name) return undefined;
  return name.startsWith("zh") ? "zh" : "en";
};
