// A language's sentences are kept in several files by area (`<language>/<area>.json`), all with the key paths of one
// tree; here they are merged into that tree. A page's builder adds its keys in its area's file, in both languages.
import { LANGUAGES, type Language } from "../languages";

export type LocaleTree = { [key: string]: any };

const files = import.meta.glob<LocaleTree>("./*/*.json", {
  eager: true,
  import: "default",
});

function merge(into: LocaleTree, from: LocaleTree): LocaleTree {
  for (const [key, value] of Object.entries(from)) {
    into[key] =
      value && typeof value === "object"
        ? merge(into[key] ?? {}, value)
        : value;
  }
  return into;
}

/** Each area file of a language, by its name ("shoal", "usage", …) */
export function localeFiles(language: Language): Record<string, LocaleTree> {
  const prefix = `./${language}/`;
  return Object.fromEntries(
    Object.entries(files)
      .filter(([path]) => path.startsWith(prefix))
      .map(([path, tree]) => [
        path.slice(prefix.length, -".json".length),
        tree,
      ]),
  );
}

export const locales = Object.fromEntries(
  LANGUAGES.map((language) => [
    language,
    Object.values(localeFiles(language)).reduce(merge, {}),
  ]),
) as Record<Language, LocaleTree>;

export const { en, zh } = locales;
