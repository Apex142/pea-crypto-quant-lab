import { afterEach, describe, expect, it, vi } from "vitest";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { TradingBrainChain } from "../src/lib/crypto/ai/brains/brain-chain";
import { generateWithActiveGemini, invalidateGeminiModelCache } from "../src/lib/crypto/ai/brains/gemini-discovery";
import { countGeminiPremiumRequest, orderGeminiModels } from "../src/lib/crypto/ai/brains/gemini-model-policy";
import { OpenAiBrainStrategy } from "../src/lib/crypto/ai/brains/openai-brain";
import { readGeminiAvailability } from "../src/lib/crypto/ai/brains/gemini-quota";
import type { BrainExecutionContext } from "../src/lib/crypto/ai/brains/types";
import { getPaperPortfolioProjection } from "../src/lib/crypto/execution/paper-engine";

const now = Date.parse("2026-12-15T10:00:00Z");
const valid = { mascot_one_liner: "Je conserve le cash.", market_thesis: "J'attends un signal confirmé.",
  sector_rotation_view: "Aucune rotation de secteur.", self_critique: "Je surveille les cassures.",
  regime_assessment: "ATTACK_MODERATE", decisions: [] };
const hydrogen = "gemini-4-hydrogen";
const flash = "gemini-3.8-flash";
const lite = "gemini-3.5-flash-lite";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  invalidateGeminiModelCache();
});

describe("Cloud AI routing", () => {
  it("uses the Interactions API for Hydrogen and saves premium quota on a routine cycle", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    vi.stubEnv("GEMINI_MODEL", "");
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/models?")) {
        return Response.json({ models: [flash, lite].map((model) => ({ name: `models/${model}`, supportedGenerationMethods: ["generateContent"] })) });
      }
      if (url.endsWith("/interactions")) {
        expect(new Headers(init?.headers).get("Api-Revision")).toBe("2026-05-20");
        expect(JSON.parse(String(init?.body))).toMatchObject({
          model: hydrogen, store: false, response_format: { mime_type: "application/json", schema: { type: "object" } },
        });
        return Response.json({ status: "completed", steps: [
          { type: "thought", content: [{ type: "text", text: "hidden" }] },
          { type: "model_output", content: [{ type: "text", text: JSON.stringify(valid) }] },
        ] });
      }
      return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(valid) }] } }] });
    });
    const db = openCryptoDatabase(":memory:");
    try {
      const request = { apiKey: "test-gemini", quotaDb: db, prompt: "Simulation", responseJsonSchema: { type: "object" } };
      await expect(generateWithActiveGemini({ ...request, quality: "priority" })).resolves.toMatchObject({
        modelUsed: hydrogen, text: JSON.stringify(valid),
      });
      expect(readGeminiAvailability(request.apiKey, db).premiumRequests?.counts[hydrogen]).toBe(1);
      invalidateGeminiModelCache();
      fetch.mockClear();
      vi.advanceTimersByTime(15 * 60_000);
      await expect(generateWithActiveGemini({ ...request, quality: "routine" })).resolves.toMatchObject({ modelUsed: lite });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0][0])).toContain(`/${lite}:generateContent`);
    } finally { db.close(); }
  });

  it("skips exhausted premium models and models with zero project quota, then resets at midnight Pacific", () => {
    const state = readGeminiAvailability("test-key");
    for (let i = 0; i < 8; i++) countGeminiPremiumRequest(state, hydrogen, now);
    state.modelPauses[flash] = { until: now + 86_400_000, reason: "quota" };
    const args = { catalog: ["gemini-4-neon", lite], state, lane: "json", quality: "priority" } as const;
    expect(orderGeminiModels({ ...args, catalog: [...args.catalog], now: now + 3_600_000 })).toEqual(["gemini-3.6-flash", "gemini-3-flash", lite, "gemini-3.1-flash-lite"]);
    expect(orderGeminiModels({ ...args, catalog: [...args.catalog], now: Date.parse("2026-12-16T08:01:00Z") })[0]).toBe(hydrogen);
  });

  it("uses a separate OpenAI credential after Gemini fails and stops calling OpenAI during its own pause", async () => {
    vi.stubEnv("CRYPTO_OPENAI_API_KEY", "crypto-only-test-key");
    vi.stubEnv("CRYPTO_OPENAI_MODEL", "");
    vi.stubEnv("VERCEL", "1");
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({
      status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(valid) }] }],
    })).mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": "120" } }));
    const db = openCryptoDatabase(":memory:");
    try {
      const gemini = { id: "GEMINI", isAvailable: () => true, deliberate: async () => { throw new Error("quota projet"); } };
      const chain = () => new TradingBrainChain(gemini, undefined, undefined, new OpenAiBrainStrategy(db));
      const ctx: BrainExecutionContext = { prompt: "Simulation", portfolio: getPaperPortfolioProjection(db),
        regime: "ATTACK_MODERATE", btcChange24hPct: 0, dispersionPct: 1, signals: [], emit: vi.fn() };
      await expect(chain().execute("AUTO", ctx)).resolves.toMatchObject({ brainUsed: "OPENAI_GPT-6.2-SOL" });
      const [url, init] = fetch.mock.calls[0];
      expect(url).toBe("https://api.openai.com/v1/responses");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer crypto-only-test-key");
      expect(JSON.parse(String(init?.body))).toMatchObject({ store: false, text: { format: { strict: true } } });
      await expect(chain().execute("AUTO", ctx)).resolves.toMatchObject({ brainUsed: "QUANT_ADAPTATIF_ML" });
      await expect(chain().execute("AUTO", ctx)).resolves.toMatchObject({ brainUsed: "QUANT_ADAPTATIF_ML" });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { db.close(); }
  });
});
