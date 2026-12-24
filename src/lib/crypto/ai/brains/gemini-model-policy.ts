import { geminiQuotaDay, type GeminiAvailability } from "./gemini-quota";
import { GEMINI_MODEL_LIMITS } from "./gemini-budget";

export const GEMINI_PREMIUM_MODELS = ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3-flash"];
export const GEMINI_ROUTINE_MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];
export type GeminiQuality = "routine" | "priority";

export function orderGeminiModels(params: {
  state: GeminiAvailability; now: number; catalog: string[]; configured?: string;
  lane: "json" | "text"; quality?: GeminiQuality;
}): string[] {
  const { state, now, configured, quality } = params;
  const budget = state.premiumRequests?.day === geminiQuotaDay(now) ? state.premiumRequests.counts : {};
  const routine = GEMINI_ROUTINE_MODELS;
  const premium = GEMINI_PREMIUM_MODELS.filter(model => (budget[model] ?? 0) < GEMINI_MODEL_LIMITS[model]);
  const allowed = quality === "priority" ? [...premium, ...routine] : routine;
  const preferred = configured && allowed.includes(configured) ? [configured] : [];
  return [...new Set([...preferred, ...allowed])].filter(model => !(state.modelPauses[model]?.until > now));
}

/** Legacy persistent premium counter is retained as a second conservative check. */
export function countGeminiPremiumRequest(state: GeminiAvailability, model: string, now: number): boolean {
  if (!GEMINI_PREMIUM_MODELS.includes(model)) return false;
  const day = geminiQuotaDay(now);
  const counts = state.premiumRequests?.day === day ? state.premiumRequests.counts : {};
  state.premiumRequests = { day, lastAt: now, counts: { ...counts, [model]: (counts[model] ?? 0) + 1 } };
  return true;
}
