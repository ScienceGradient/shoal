// Which of a source's models each client can run, and which to start with. A relay may list dozens of models from
// several vendors; any of them in any slot rarely works, so the choice is narrowed: Codex is offered only what speaks
// OpenAI's Responses API (GPT, o-series, codex), Gemini CLI only Gemini, Claude Code and OpenCode any chat model, and
// each gets a model picked already. Claude Code's tiers (Opus, Sonnet, Haiku) follow from a main and a fast pick.

import type { FetchedModel } from "@/lib/api/model-fetch";
import type { Client } from "./start";

export type Family =
  | "claude"
  | "openai"
  | "gemini"
  | "deepseek"
  | "glm"
  | "kimi"
  | "qwen"
  | "minimax"
  | "grok"
  | "other";

/** Models that do not chat: embeddings, images, speech… */
const NOT_CHAT =
  /(embed|tts|whisper|dall-?e|image|audio|realtime|moderation|transcri|speech|rerank|sora|veo|imagen)/;
/** The light ones of a family, for quick work: a word of the id, not any part of one (gemini and minimax are not mini) */
const SMALL_WORDS = new Set([
  "mini",
  "nano",
  "haiku",
  "flash",
  "lite",
  "air",
  "turbo",
  "small",
  "fast",
  "instant",
  "tiny",
]);
/** Variants that lose to their plain model of the same version */
const VARIANT = /(preview|exp|beta|thinking|latest|search|-\d{4}$)/;

/** The id without a vendor prefix (`anthropic/claude-…`), lower case */
export function bareId(id: string): string {
  return id.replace(/^.*\//, "").toLowerCase();
}

export function familyOf(model: FetchedModel): Family {
  const id = bareId(model.id);
  const owner = (model.ownedBy ?? "").toLowerCase();
  if (id.includes("claude") || owner.includes("anthropic")) return "claude";
  if (/^(gpt|o\d|chatgpt|codex)/.test(id) || id.includes("codex"))
    return "openai";
  if (/gemini|gemma/.test(id)) return "gemini";
  if (id.includes("deepseek")) return "deepseek";
  if (/glm|zhipu/.test(id)) return "glm";
  if (/kimi|moonshot/.test(id)) return "kimi";
  if (/qwen|qwq/.test(id)) return "qwen";
  if (/minimax|abab/.test(id)) return "minimax";
  if (id.includes("grok")) return "grok";
  return "other";
}

export const isChat = (m: FetchedModel) => !NOT_CHAT.test(bareId(m.id));
export const isSmall = (m: FetchedModel) =>
  bareId(m.id)
    .split(/[^a-z0-9]+/)
    .some((word) => SMALL_WORDS.has(word) || /^flash/.test(word));

/** Whether Codex can drive it: OpenAI's own models, which speak the Responses API (open-weight gpt-oss does not) */
export const forCodex = (m: FetchedModel) =>
  isChat(m) && familyOf(m) === "openai" && !bareId(m.id).includes("oss");

/** Claude Code's tier a Claude model belongs to */
export function tierOf(id: string): "opus" | "sonnet" | "haiku" | null {
  const bare = bareId(id);
  if (bare.includes("opus")) return "opus";
  if (bare.includes("sonnet")) return "sonnet";
  if (bare.includes("haiku")) return "haiku";
  return null;
}

/**
 * A version's numbers and its date, if it carries one: claude-opus-5-5 → [5, 5]; gpt-5.2-codex → [5, 2]. Sizes are
 * no version: the 120 of gpt-oss-120b, the 235 and 22 of qwen3-235b-a22b. Nor are dates, however written: the
 * 20250805 of claude-opus-4-1-20250805, 2025-08-07 of gpt-5-2025-08-07, 06-05 of gemini-2.5-pro-preview-06-05, 0905
 * of kimi-k2-0905-preview.
 */
function version(id: string): { parts: number[]; date: number } {
  let rest = bareId(id).replace(/\d+(\.\d+)?[bkm]\b/g, "");
  let date = 0;
  const take = (re: RegExp, value: (m: RegExpMatchArray) => number) => {
    const m = rest.match(re);
    if (!m) return;
    date = date || value(m);
    rest = rest.replace(re, "");
  };
  // a full date, with or without its dashes
  take(/(?:^|[-_.])((?:19|20)\d{2})-?(\d{2})-?(\d{2})(?=$|[-_.])/, (m) =>
    Number(m[1] + m[2] + m[3]),
  );
  // a month and a day: 06-05, or 0905 at the end
  take(/-(\d{2})-(\d{2})(?=$|[-_.])/, (m) => Number(m[1] + m[2]));
  take(/-(\d{4})(?=$|[-_.])/, (m) => Number(m[1]));
  const numbers = (rest.match(/\d+/g) ?? []).map(Number);
  return { parts: numbers.filter((n) => n < 10_000), date };
}

/**
 * Newest first: the higher version, then the plain model before its variants (a preview, a dated snapshot), then the
 * later date, then shorter
 */
export function newestFirst(a: FetchedModel, b: FetchedModel): number {
  const va = version(a.id);
  const vb = version(b.id);
  for (let i = 0; i < Math.max(va.parts.length, vb.parts.length); i++) {
    const d = (vb.parts[i] ?? 0) - (va.parts[i] ?? 0);
    if (d !== 0) return d;
  }
  const variant = (m: FetchedModel, v: { date: number }) =>
    VARIANT.test(bareId(m.id)) || v.date ? 1 : 0;
  return (
    variant(a, va) - variant(b, vb) ||
    vb.date - va.date ||
    a.id.length - b.id.length
  );
}

const newest = (models: FetchedModel[]) => [...models].sort(newestFirst)[0]?.id;

/** The family most of the chat models are of, "other" only when nothing else is there */
function mainFamily(models: FetchedModel[]): Family | undefined {
  const count = new Map<Family, number>();
  for (const m of models) {
    const family = familyOf(m);
    count.set(family, (count.get(family) ?? 0) + 1);
  }
  const ranked = [...count].sort(
    ([fa, a], [fb, b]) =>
      Number(fa === "other") - Number(fb === "other") || b - a,
  );
  return ranked[0]?.[0];
}

/** The name a vendor's current models carry */
const BRAND: Partial<Record<Family, string>> = {
  openai: "gpt",
  gemini: "gemini",
  deepseek: "deepseek",
  glm: "glm",
  kimi: "kimi",
  qwen: "qwen",
  minimax: "minimax",
  grok: "grok",
};

export interface ClaudePick {
  main: string;
  fast: string;
}

export interface ModelPlan {
  /** What each client is offered, the suggested first */
  options: Record<Client, string[]>;
  /** Claude Code's two picks */
  claude: ClaudePick;
  /** The one model of each client that takes one */
  single: Record<Exclude<Client, "claude">, string>;
}

/** Whether Gemini CLI can drive it: Google's Gemini models (Gemma is not one) */
export const forGemini = (m: FetchedModel) =>
  isChat(m) && familyOf(m) === "gemini" && !bareId(m.id).includes("gemma");

/**
 * The models each client is offered, and the ones to start with. Codex: a codex model, else the newest GPT. Gemini
 * CLI: the newest Pro, else the newest Gemini. Claude Code: the newest Opus and Haiku of a Claude source, else the
 * flagship and the light model of the family the source mostly serves. OpenCode, which runs any chat model: the same
 * as Claude Code's main.
 */
export function planModels(models: FetchedModel[]): ModelPlan {
  const chat = models.filter(isChat);
  const big = (list: FetchedModel[]) => list.filter((m) => !isSmall(m));

  const codexModels = chat.filter(forCodex);
  const codex =
    newest(big(codexModels.filter((m) => bareId(m.id).includes("codex")))) ??
    newest(big(codexModels)) ??
    newest(codexModels) ??
    "";

  const geminiModels = chat.filter(forGemini);
  const gemini =
    newest(big(geminiModels.filter((m) => bareId(m.id).includes("pro")))) ??
    newest(big(geminiModels)) ??
    newest(geminiModels) ??
    "";

  const claudeModels = chat.filter((m) => familyOf(m) === "claude");
  const of = (tier: string) =>
    claudeModels.filter((m) => tierOf(m.id) === tier);
  let main: string;
  let fast: string;
  if (claudeModels.length) {
    main =
      newest(of("opus")) ?? newest(of("sonnet")) ?? newest(claudeModels) ?? "";
    fast = newest(of("haiku")) ?? main;
  } else {
    const family = mainFamily(chat);
    const own = chat.filter((m) => familyOf(m) === family);
    // a vendor's current models carry its name; an older line named otherwise (abab, moonshot, qwq) has numbers of
    // its own that would read as newer
    const brand = family ? BRAND[family] : undefined;
    const named = brand ? own.filter((m) => bareId(m.id).includes(brand)) : [];
    const pool = named.length ? named : own;
    main = newest(big(pool)) ?? newest(pool) ?? "";
    fast = newest(pool.filter(isSmall)) ?? newest(own.filter(isSmall)) ?? main;
  }

  // choices: the suggested first, then Claude models, then the rest, each newest first
  const order = (list: FetchedModel[], first: string[]) => {
    const rest = [...list].sort(
      (a, b) =>
        Number(familyOf(b) === "claude") - Number(familyOf(a) === "claude") ||
        newestFirst(a, b),
    );
    return [...new Set([...first.filter(Boolean), ...rest.map((m) => m.id)])];
  };

  return {
    options: {
      claude: order(chat, [main, fast]),
      codex: order(codexModels, [codex]),
      gemini: order(geminiModels, [gemini]),
      opencode: order(chat, [main]),
    },
    claude: { main, fast },
    single: { codex, gemini, opencode: main },
  };
}

/**
 * Claude Code's settings from the two picks: the main model, and each tier alias. A Claude source keeps its tiers
 * (each the newest of its kind, the picks deciding where they apply); any other source runs Opus and Sonnet on the
 * main model and Haiku, Claude Code's quick work, on the fast one.
 */
export function claudeTiers(
  models: FetchedModel[],
  pick: ClaudePick,
): { main: string; opus: string; sonnet: string; haiku: string } {
  const claude = models.filter((m) => isChat(m) && familyOf(m) === "claude");
  const pickedClaude = claude.some((m) => m.id === pick.main);
  const of = (tier: string) =>
    newest(claude.filter((m) => tierOf(m.id) === tier));
  return {
    main: pick.main,
    opus:
      tierOf(pick.main) === "opus"
        ? pick.main
        : (pickedClaude && of("opus")) || pick.main,
    sonnet:
      tierOf(pick.main) === "sonnet"
        ? pick.main
        : (pickedClaude && of("sonnet")) || pick.main,
    haiku: pick.fast || pick.main,
  };
}
