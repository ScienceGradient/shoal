// What a Shoal command says went wrong, in the person's language. The backend answers with a key of `shoal.errors`
// and its values (src-tauri/src/shoal/mod.rs, `say`): `shoal.errors.noKey {"agent":"bo-claude"}`. A value can be such a
// message itself (the reason inside "the answer was kept"). Anything else is shown as it came.

import type { TFunction } from "i18next";

const MESSAGE = /^shoal\.errors\.(\w+)(?: (\{[\s\S]*\}))?$/;

export function errorText(t: TFunction, error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const said = MESSAGE.exec(text.trim());
  if (!said) return text;
  let values: Record<string, string> = {};
  try {
    values = said[2] ? (JSON.parse(said[2]) as Record<string, string>) : {};
  } catch {
    return text;
  }
  const shown = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, errorText(t, value)]),
  );
  return t(`shoal.errors.${said[1]}`, {
    ...shown,
    interpolation: { escapeValue: false },
  });
}
