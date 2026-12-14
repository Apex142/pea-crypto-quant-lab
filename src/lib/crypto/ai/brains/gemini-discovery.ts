interface DiscoveredCache {
  models: string[];
  fetchedAt: number;
}

const CACHE_TTL_MS = 6 * 3600_000;
let discoveredCache: DiscoveredCache | null = null;

// Static modern priority fallback list (used if listModels is rate-limited)
const FALLBACK_MODELS = [
  "gemini-3-flash-preview",
  "gemini-3-flash",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash-lite",
  "gemini-2.0-flash",
  "gemini-flash-latest",
];

function scoreGeminiModel(name: string): number {
  const m = name.toLowerCase();
  if (!m.includes("gemini")) return -100;
  if (/(embedding|tts|image|imagen|veo|aqa|bison|gecko|learnlm|robotics|audio)/.test(m)) return -100;

  let score = 0;
  const verMatch = /gemini-(\d+(?:\.\d+)?)/.exec(m);
  if (verMatch) score += Number(verMatch[1]) * 100;
  if (m.includes("flash")) score += 40;
  else if (m.includes("pro")) score += 25;
  if (m.includes("lite")) score += 10;
  if (m.includes("latest")) score += 15;
  if (m.includes("preview") || m.includes("exp")) score -= 5;
  return score;
}

/**
 * Dynamically discovers active Google AI Studio Gemini models supporting `generateContent`.
 * Caches results for 6 hours and invalidates immediately if a model returns HTTP 404/retired.
 */
export async function resolveActiveGeminiModels(apiKey: string, forceRefresh = false, timeoutMs = 7_000): Promise<string[]> {
  const configured = process.env.GEMINI_MODEL?.trim();
  const baseOrder = configured ? [configured] : [];

  if (!forceRefresh && discoveredCache && Date.now() - discoveredCache.fetchedAt < CACHE_TTL_MS) {
    return Array.from(new Set([...baseOrder, ...discoveredCache.models]));
  }

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=100`,
      { signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))) }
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
        discoveredCache = { models: eligible.slice(0, 6), fetchedAt: Date.now() };
        return Array.from(new Set([...baseOrder, ...discoveredCache.models]));
      }
    }
  } catch {
    // Fallback cleanly to modern static cascade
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
}): Promise<{ text: string; modelUsed: string }> {
  const startedAt = Date.now();
  const totalBudget = params.totalBudgetMs ?? (process.env.VERCEL === "1" ? 14_500 : 28_000);
  const perModelTimeout = params.timeoutMs ?? (process.env.VERCEL === "1" ? 8_500 : 14_000);
  const models = await resolveActiveGeminiModels(params.apiKey, false, Math.min(7_000, totalBudget));
  const errors: string[] = [];

  for (const model of models.slice(0, process.env.VERCEL === "1" ? 3 : 5)) {
    const remainingMs = totalBudget - (Date.now() - startedAt);
    if (remainingMs < 2_000) break;
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(params.apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: params.prompt }] }],
            generationConfig: {
              ...(params.jsonMode || params.responseJsonSchema ? { responseMimeType: "application/json" } : {}),
              ...(params.responseJsonSchema ? { responseJsonSchema: params.responseJsonSchema } : {}),
              temperature: params.temperature ?? 0.2,
              ...(params.maxOutputTokens ? { maxOutputTokens: params.maxOutputTokens } : {}),
            },
          }),
          signal: AbortSignal.timeout(Math.max(1, Math.floor(Math.min(perModelTimeout, remainingMs)))),
        }
      );

      if (res.ok) {
        const json = (await res.json()) as {
          candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
        };
        const candidate = json.candidates?.[0];
        if (candidate?.finishReason && candidate.finishReason !== "STOP") {
          errors.push(`${model}: réponse interrompue (${candidate.finishReason})`);
          continue;
        }
        const text = (candidate?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join("").trim();
        if (text) return { text, modelUsed: model };
        errors.push(`${model}: réponse vide`);
        continue;
      }

      const errText = await res.text().catch(() => "");
      errors.push(`${model} HTTP ${res.status}: ${errText.slice(0, 90)}`);
      if (res.status === 404 || errText.includes("no longer available")) {
        invalidateGeminiModelCache();
      }
      continue;
    } catch (e) {
      errors.push(`${model}: ${e instanceof Error ? e.message.slice(0, 80) : "timeout"}`);
      continue;
    }
  }

  throw new Error(`Gemini indisponible (${errors.join(" | ").slice(0, 180)})`);
}
