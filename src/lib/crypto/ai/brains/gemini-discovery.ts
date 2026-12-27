import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { GEMINI_MAX_INPUT_BYTES, GeminiBudgetError, persistGeminiReservation, type GeminiLane } from "./gemini-budget";
import { GeminiPausedError, geminiKeyId, readGeminiAvailability, readGeminiPause, saveGeminiAvailability } from "./gemini-quota";
import { countGeminiPremiumRequest, orderGeminiModels, type GeminiQuality } from "./gemini-model-policy";
import { readGeminiText, requestGemini } from "./gemini-transport";

interface DiscoveredCache {
  keyId: string;
  models: string[];
  fetchedAt: number;
}

const CACHE_TTL_MS = 6 * 3600_000;
let discoveredCache: DiscoveredCache | null = null;

// Prefer stable Flash-Lite models to reduce token costs for scheduled cycles.
const FALLBACK_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.6-flash",
];

function scoreGeminiModel(name: string): number {
  const m = name.toLowerCase();
  if (!m.includes("gemini")) return -100;
  if (/(embedding|tts|image|imagen|veo|aqa|bison|gecko|learnlm|robotics|audio|transcribe|live|omni|customtools)/.test(m)) return -100;

  const preferred = FALLBACK_MODELS.indexOf(m);
  if (preferred >= 0) return 3000 - preferred;

  let score = 0;
  const verMatch = /gemini-(\d+(?:\.\d+)?)/.exec(m);
  if (verMatch) score += Number(verMatch[1]) * 100;
  if (m.includes("flash")) score += 40;
  else if (m.includes("pro")) score += 25;
  if (m.includes("lite")) score += 100;
  if (m.includes("preview") || m.includes("exp") || m.includes("latest")) score /= 2;
  return score;
}

/**
 * Dynamically discovers active Google AI Studio Gemini models supporting `generateContent`.
 * Caches results for 6 hours and invalidates immediately if a model returns HTTP 404/retired.
 */
export async function resolveActiveGeminiModels(apiKey: string, forceRefresh = false, timeoutMs = 7_000): Promise<string[]> {
  const configured = process.env.GEMINI_MODEL?.trim();
  const baseOrder = configured ? [configured] : [];
  const keyId = geminiKeyId(apiKey);

  if (!forceRefresh && discoveredCache?.keyId === keyId && Date.now() - discoveredCache.fetchedAt < CACHE_TTL_MS) {
    return Array.from(new Set([...baseOrder, ...discoveredCache.models]));
  }

  try {
    const res = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100",
      { headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))) }
    );
    if (res.ok) {
      const json = (await res.json()) as {
        models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
      };
      const eligible = (json.models ?? [])
        .filter((m) => m.supportedGenerationMethods?.includes("generateContent") && m.name)
        .map((m) => m.name!.replace(/^models\//, ""))
        .map((id) => ({ id, score: scoreGeminiModel(id) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.id);

      if (eligible.length > 0) {
        discoveredCache = { keyId, models: eligible.slice(0, 10), fetchedAt: Date.now() };
        return Array.from(new Set([...baseOrder, ...discoveredCache.models]));
      }
    } else {
      const restriction = readGeminiPause(res.status, res.headers.get("Retry-After"), await res.text().catch(() => ""), Date.now());
      if (restriction?.projectWide) throw new GeminiPausedError(restriction.pause);
    }
  } catch (error) {
    if (error instanceof GeminiPausedError) throw error;
  }

  return Array.from(new Set([...baseOrder, ...FALLBACK_MODELS]));
}

export function invalidateGeminiModelCache(): void {
  discoveredCache = null;
}

/**
 * Utility helper to run any Gemini text/JSON prompt across discovered active models.
 */
export async function generateWithActiveGemini(params: {
  apiKey: string;
  prompt: string;
  jsonMode?: boolean;
  responseJsonSchema?: Record<string, unknown>;
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  totalBudgetMs?: number;
  quotaDb?: Database.Database;
  validateText?: (text: string) => void;
  quality?: GeminiQuality;
  budgetLane?: GeminiLane;
}): Promise<{ text: string; modelUsed: string }> {
  const startedAt = Date.now();
  const totalBudget = params.totalBudgetMs ?? (process.env.VERCEL === "1" ? 14_500 : 28_000);
  const perModelTimeout = params.timeoutMs ?? (process.env.VERCEL === "1" ? 8_500 : 14_000);
  const { quotaDb, apiKey } = params;
  const state = readGeminiAvailability(apiKey, quotaDb);
  if (state.projectPause && state.projectPause.until > startedAt) throw new GeminiPausedError(state.projectPause);
  const configured = process.env.GEMINI_MODEL?.trim();
  const lane = params.jsonMode || params.responseJsonSchema ? "json" : "text";
  const budgetLane = params.budgetLane ?? params.quality ?? (params.jsonMode || params.responseJsonSchema ? "routine" : "chat");
  if (Buffer.byteLength(params.prompt + JSON.stringify(params.responseJsonSchema ?? {}), "utf8") > GEMINI_MAX_INPUT_BYTES)
    throw new GeminiBudgetError("Dossier Gemini trop volumineux ; analyse Quant locale conservée.");
  const models = orderGeminiModels({ state, now: startedAt, catalog: [], configured, lane, quality: budgetLane === "priority" || budgetLane === "emergency" ? "priority" : "routine" });
  const requestId = randomUUID();
  let dispatched = 0;
  let budgetDenied = false;
  const errors: string[] = [];
  const paused = Object.values(state.modelPauses).filter(pause => pause.until > startedAt);

  const attempts = models;
  for (const model of attempts) {
    if (dispatched >= 2) break;
    const remainingMs = totalBudget - (Date.now() - startedAt);
    if (remainingMs < 2_000) break;
    let response: Response;
    let text: string;
    const reservation = await persistGeminiReservation({ lane: budgetLane, model, requestId, now: Date.now() }, quotaDb);
    if (!reservation.ok) {
      if (reservation.modelOnly) { budgetDenied = true; continue; }
      if (dispatched) break;
      throw new GeminiBudgetError(`${reservation.reason} ; reprise ${new Date(reservation.until).toISOString()}.`);
    }
    dispatched++;
    if (countGeminiPremiumRequest(state, model, Date.now())) saveGeminiAvailability(state, quotaDb);
    try {
      const remaining = totalBudget - (Date.now() - startedAt);
      if (remaining < 2_000) throw new Error("deadline");
      response = await requestGemini(model, { ...params, maxOutputTokens: Math.min(params.maxOutputTokens ?? 4096, budgetLane === "chat" ? 200 : 4096) }, Math.floor(Math.min(perModelTimeout, remaining)));
    } catch {
      errors.push(`${model} : réponse réseau indisponible`);
      state.modelPauses[model] = { until: Date.now() + 15 * 60_000, reason: "Gemini indisponible (réseau)" };
      saveGeminiAvailability(state, quotaDb);
      if (totalBudget - (Date.now() - startedAt) >= 2_500) continue;
      break;
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const restriction = readGeminiPause(response.status, response.headers.get("Retry-After"), body, Date.now());
      if (restriction) {
        if (restriction.projectWide) {
          state.projectPause = restriction.pause;
          saveGeminiAvailability(state, quotaDb);
          throw new GeminiPausedError(restriction.pause);
        }
        state.modelPauses[model] = restriction.pause;
        paused.push(restriction.pause);
        saveGeminiAvailability(state, quotaDb);
      } else {
        errors.push(`${model} HTTP ${response.status}`);
        if (response.status === 404) {
          invalidateGeminiModelCache();
          state.catalog = undefined;
          state.modelPauses[model] = { until: Date.now() + CACHE_TTL_MS, reason: "modèle Gemini indisponible (HTTP 404)" };
        } else if (response.status === 401 || response.status === 403) {
          state.projectPause = { until: Date.now() + CACHE_TTL_MS, reason: `Accès Gemini refusé (HTTP ${response.status})` };
        } else if (response.status === 400) {
          state.modelPauses[model] = { until: Date.now() + CACHE_TTL_MS, reason: "Requête Gemini invalide (HTTP 400)" };
        } else if (response.status >= 500) {
          state.modelPauses[model] = { until: Date.now() + 15 * 60_000, reason: `Gemini indisponible (HTTP ${response.status})` };
        }
      }
      saveGeminiAvailability(state, quotaDb);
      if (response.status !== 404 && response.status !== 429) break;
      continue;
    }
    try {
      text = await readGeminiText(response, model);
      if (!text) throw new Error();
      params.validateText?.(text);
    } catch {
      errors.push(`${model} : réponse incomplète ou invalide`);
      break;
    }
    state.workingModels[lane] = model;
    saveGeminiAvailability(state, quotaDb);
    return { text, modelUsed: model };
  }

  saveGeminiAvailability(state, quotaDb);
  if (!dispatched && budgetDenied) throw new GeminiBudgetError("Budgets des modèles Gemini autorisés atteints.");
  if (paused.length) throw new GeminiPausedError(paused.reduce((first, pause) => pause.until < first.until ? pause : first));
  throw new Error(errors.length ? errors.join(" · ").slice(0, 160) : "Délai Gemini dépassé");
}
