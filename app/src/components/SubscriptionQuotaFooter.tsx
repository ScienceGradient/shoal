import type { TFunction } from "i18next";
import type { QuotaTier } from "@/types/subscription";
import {
  tierLine,
  type QuotaDisplay,
  type QuotaLine,
} from "@/components/quota/quotaRules";

/** 已知 tier 名称的显示映射（官方订阅 + Token Plan 共用） */
export const TIER_I18N_KEYS: Record<string, string> = {
  five_hour: "subscription.fiveHour",
  seven_day: "subscription.sevenDay",
  seven_day_fable: "subscription.sevenDayFable",
  seven_day_opus: "subscription.sevenDayOpus",
  seven_day_sonnet: "subscription.sevenDaySonnet",
  // Codex 免费方案的次要窗口是 30 天（付费方案为 7 天）
  "30_day": "subscription.thirtyDay",
  // Gemini 模型分类
  gemini_pro: "subscription.geminiPro",
  gemini_flash: "subscription.geminiFlash",
  gemini_flash_lite: "subscription.geminiFlashLite",
  // Antigravity：Gemini 一组、Claude 和 GPT 一组，各有 5 小时和每周两档
  agy_gemini_five_hour: "subscription.agyGeminiFiveHour",
  agy_gemini_weekly: "subscription.agyGeminiWeekly",
  agy_third_party_five_hour: "subscription.agyThirdPartyFiveHour",
  agy_third_party_weekly: "subscription.agyThirdPartyWeekly",
  // Token Plan（five_hour 已在上方官方映射中）
  weekly_limit: "subscription.sevenDay",
  // 火山方舟 Agent Plan / Coding Plan 的月窗口
  monthly: "subscription.monthly",
  // Grok credit 额度的兜底窗口（重置距离可识别时归入 weekly_limit/monthly）
  credits: "subscription.credits",
  // GitHub Copilot
  premium: "subscription.copilotPremium",
  copilot_chat: "subscription.copilotChat",
  copilot_completions: "subscription.copilotCompletions",
};

/** 卡片上不显示的档（展开时仍列出） */
const HIDDEN_INLINE_TIERS = new Set(["seven_day_sonnet"]);

/**
 * 卡片上按组只留剩余最少的一档、标签写组名（展开时仍逐档列出）：
 * Antigravity 的 Gemini、Claude 和 GPT 两组各有 5 小时和每周两档，四档在卡片上放不下
 */
const INLINE_TIER_GROUPS: Record<string, string> = {
  agy_gemini_five_hour: "subscription.agyGemini",
  agy_gemini_weekly: "subscription.agyGemini",
  agy_third_party_five_hour: "subscription.agyThirdParty",
  agy_third_party_weekly: "subscription.agyThirdParty",
};

function collapseInlineGroups(tiers: QuotaTier[]): QuotaTier[] {
  const kept = new Map<string, QuotaTier>();
  for (const tier of tiers) {
    const group = INLINE_TIER_GROUPS[tier.name] ?? tier.name;
    const current = kept.get(group);
    if (!current || tier.utilization > current.utilization) {
      kept.set(group, tier);
    }
  }
  return tiers.filter((tier) =>
    [...kept.values()].some((keptTier) => keptTier === tier),
  );
}

export function tierLabel(t: TFunction, name: string): string {
  return TIER_I18N_KEYS[name] ? t(TIER_I18N_KEYS[name]) : name;
}

/** 卡片合并行里的短档名（`subscription.short.*`，英日用缩写） */
export function tierShortLabel(t: TFunction, name: string): string {
  const key = TIER_I18N_KEYS[name];
  return key ? t(key.replace("subscription.", "subscription.short.")) : name;
}

/** 已知档位 → 额度行 */
export function tierLines(
  t: TFunction,
  tiers: QuotaTier[],
  {
    inline = false,
    display = "left",
  }: { inline?: boolean; display?: QuotaDisplay } = {},
): { label: string; line: QuotaLine }[] {
  const known = tiers
    .filter((tier) => tier.name in TIER_I18N_KEYS)
    .filter((tier) => !inline || !HIDDEN_INLINE_TIERS.has(tier.name));
  return (inline ? collapseInlineGroups(known) : known).map((tier) => {
    const group = inline ? INLINE_TIER_GROUPS[tier.name] : undefined;
    const label = group ? t(group) : tierLabel(t, tier.name);
    return {
      label,
      line: tierLine(t, tier, label, {
        short: group ? label : tierShortLabel(t, tier.name),
        display,
      }),
    };
  });
}
