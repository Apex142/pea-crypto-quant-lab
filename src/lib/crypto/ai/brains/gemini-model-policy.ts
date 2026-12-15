import { geminiQuotaDay, type GeminiAvailability } from "./gemini-quota";

export const GEMINI_PREMIUM_MODELS = ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash"];
export const GEMINI_ROUTINE_MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];
const ZERO_QUOTA_MODELS = new Set(["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "gemini-3.1-pro", "gemini-3.1-pro-preview"]);
const PREMIUM_LIMIT = 18;

export type GeminiQuality = "routine" | "priority";

export function orderGeminiModels(params: {
  state: GeminiAvailability; now: number; catalog: string[]; configured?: string;
  lane: "json" | "text"; quality?: GeminiQuality;
}): string[] {
  const { state, now, catalog, configured, lane, quality } = params;
  const working = state.workingModels[lane];
  const lastPremium = state.premiumRequests?.lastAt ?? -Infinity;
  const minimumGap = (quality === "priority" ? 30 : 60) * 60_000;
  const preferPremium = Boolean(quality && now - lastPremium >= minimumGap);
  const budget = state.premiumRequests?.day === geminiQuotaDay(now) ? state.premiumRequests.counts : {};
  const premium = GEMINI_PREMIUM_MODELS.filter((model) =>
    (budget[model] ?? 0) < PREMIUM_LIMIT && !(state.modelPauses[model]?.until > now));
  const routine = working && !GEMINI_PREMIUM_MODELS.includes(working) ? [...GEMINI_ROUTINE_MODELS, working] : GEMINI_ROUTINE_MODELS;
  const ordered = quality
    ? [...(preferPremium ? premium.slice(0, 2) : []), ...routine, ...premium, ...catalog]
    : [working, ...catalog];
  return [...new Set([configured, ...ordered])].filter((model): model is string => typeof model === "string" && model.length > 0 &&
    (model === configured || !ZERO_QUOTA_MODELS.has(model)) &&
    (!GEMINI_PREMIUM_MODELS.includes(model) || (budget[model] ?? 0) < PREMIUM_LIMIT));
}

/** Count attempts before dispatch so repeated failures cannot burn through the daily allowance. */
export function countGeminiPremiumRequest(state: GeminiAvailability, model: string, now: number): boolean {
  if (!GEMINI_PREMIUM_MODELS.includes(model)) return false;
  const day = geminiQuotaDay(now);
  const counts = state.premiumRequests?.day === day ? state.premiumRequests.counts : {};
  state.premiumRequests = { day, lastAt: now, counts: { ...counts, [model]: (counts[model] ?? 0) + 1 } };
  return true;
}
