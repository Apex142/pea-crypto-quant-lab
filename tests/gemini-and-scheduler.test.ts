import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiBrainStrategy, parseGeminiDecision } from "../src/lib/crypto/ai/brains/gemini-brain";
import { generateWithActiveGemini, invalidateGeminiModelCache } from "../src/lib/crypto/ai/brains/gemini-discovery";
import { clearEphemeralGeminiBudget } from "../src/lib/crypto/ai/brains/gemini-budget";
import { readGeminiAvailability } from "../src/lib/crypto/ai/brains/gemini-quota";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { TradingBrainChain } from "../src/lib/crypto/ai/brains/brain-chain";
import { BrainExecutionContext } from "../src/lib/crypto/ai/brains/types";
import { autonomousCountdownSec, nextAutonomousRunAt, patchAutonomousControl } from "../src/components/crypto/cockpit/autonomous-schedule";

const valid = {
  mascot_one_liner: "Je conserve le cash en attendant une cassure confirmée.",
  market_thesis: "Le marché reste sans tendance, aucun achat ne satisfait les contraintes.",
  sector_rotation_view: "Aucun secteur ne présente de signal suffisant.",
  self_critique: "Je reste exposé au risque de manquer un rebond, suivi au prochain cycle.",
  regime_assessment: "ATTACK_MODERATE",
  decisions: [],
};
const context: BrainExecutionContext = {
  prompt: "Analyse de test",
  portfolio: { cashUsd: 100, initialVirtualEquityUsd: 100, totalFeesUsd: 0, realizedPnlUsd: 0, positionsValueUsd: 0,
    totalEquityUsd: 100, unrealizedPnlUsd: 0, drawdownFromInitialPct: 0, drawdownPauseActive: false, invariantBalanced: true, positions: [] },
  regime: "ATTACK_MODERATE", dispersionPct: 1, btcChange24hPct: 0, signals: [], emit: vi.fn(),
};

function mockGemini(text: string, finishReason = "STOP") {
  vi.stubEnv("GEMINI_API_KEY", "test-placeholder");
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input).includes("/models?")) return new Response(JSON.stringify({ models: [
      { name: "models/gemini-3-flash", supportedGenerationMethods: ["generateContent"] },
    ] }));
    const body = JSON.parse(String(init?.body));
    expect(body.generationConfig.responseJsonSchema.required).toContain("decisions");
    return new Response(JSON.stringify({ candidates: [{ finishReason, content: { parts: [
      { text: "private reasoning must not become JSON", thought: true },
      { text: text.slice(0, 10) }, { text: text.slice(10) },
    ] } }] }));
  });
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); invalidateGeminiModelCache(); clearEphemeralGeminiBudget(); });

describe("Gemini decision contract", () => {
  it("rejects incomplete JSON instead of fabricating a successful empty decision", async () => {
    mockGemini('{"comment":"aucune opportunité"}');
    const emit = vi.fn();
    const result = await new TradingBrainChain().execute("GEMINI", { ...context, emit });
    expect(result.brainUsed).toBe("QUANT_ADAPTATIF_ML");
    expect(emit).toHaveBeenCalledWith("ai_fallback", expect.stringContaining("GEMINI"), 84);
  });

  it("accepts a fully explained explicit abstention, joins text parts and ignores thoughts", async () => {
    mockGemini(JSON.stringify(valid));
    const result = await new GeminiBrainStrategy().deliberate(context);
    expect(result?.brainUsed).toBe("GEMINI_GEMINI-3.5-FLASH-LITE");
    expect(result?.output).toEqual(valid);
  });

  it("falls back when token truncation interrupts generation", async () => {
    mockGemini(JSON.stringify(valid), "MAX_TOKENS");
    const result = await new TradingBrainChain().execute("GEMINI", context);
    expect(result.brainUsed).toBe("QUANT_ADAPTATIF_ML");
  });

  it("rejects malformed or contradictory trades without dropping or silently converting them", () => {
    const trade = { action: "BUY", symbol: "MIRA", allocation_pct: 20, conviction_0_100: 75,
      quant_reason: "Cassure confirmée", news_factor: "Pas de choc observé" };
    expect(() => parseGeminiDecision(JSON.stringify({ ...valid, decisions: [{ ...trade, action: "PURCHASE" }] }))).toThrow();
    expect(() => parseGeminiDecision(JSON.stringify({ ...valid, decisions: [{ ...trade, allocation_pct: 0 }] }))).toThrow();
    expect(() => parseGeminiDecision(JSON.stringify({ ...valid, decisions: [trade, trade] }))).toThrow();
    expect(() => parseGeminiDecision(JSON.stringify({ ...valid, market_thesis: "     " }))).toThrow();
    expect(() => parseGeminiDecision(JSON.stringify({ ...valid, decisions: [{ ...trade, symbol: undefined }] }))).toThrow();
    expect(parseGeminiDecision("```json\n" + JSON.stringify({ ...valid, decisions: [trade] }) + "\n```").decisions[0].symbol).toBe("MIRA");
  });

  it("does not start an external call when the cycle deadline is exhausted", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-placeholder");
    const fetch = vi.spyOn(globalThis, "fetch");
    expect(await new GeminiBrainStrategy().deliberate({ ...context, deadlineAtMs: Date.now() - 1 })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Persistent Gemini quota recovery", () => {
  const key = "test-gemini-quota";
  const at = new Date("2026-12-15T10:25:31Z");
  const result = () => Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(valid) }] } }] });
  const catalog = () => Response.json({ models: ["gemini-3.8-flash", "gemini-3.5-flash-lite"].map((model) => ({
    name: `models/${model}`, supportedGenerationMethods: ["generateContent"],
  })) });

  it("tries a healthy model and remembers a daily per-model limit across instances", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    vi.stubEnv("GEMINI_MODEL", "gemini-3.5-flash-lite");
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).not.toContain(key);
      expect(new Headers(init?.headers).get("x-goog-api-key")).toBe(key);
      if (String(input).includes("/models?")) return catalog();
      if (String(input).includes("gemini-3.5-flash-lite:")) {
        return Response.json({ error: { details: [
          { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [
            { quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier", quotaDimensions: { model: "gemini-3.5-flash-lite" } },
          ] },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "30s" },
        ] } }, { status: 429 });
      }
      return result();
    });
    const db = openCryptoDatabase(":memory:");
    try {
      const request = { apiKey: key, prompt: "Test", jsonMode: true, quotaDb: db };
      await expect(generateWithActiveGemini(request)).resolves.toMatchObject({ modelUsed: "gemini-3.1-flash-lite" });
      expect(readGeminiAvailability(key, db).modelPauses["gemini-3.5-flash-lite"].until).toBe(Date.parse("2026-12-16T08:00:00Z"));
      invalidateGeminiModelCache();
      fetch.mockClear();
      vi.advanceTimersByTime(30 * 60_000);
      await expect(generateWithActiveGemini(request)).resolves.toMatchObject({ modelUsed: "gemini-3.1-flash-lite" });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0][0])).toContain("gemini-3.1-flash-lite:");
      expect(readGeminiAvailability("another-project-key", db).modelPauses).toEqual({});
    } finally { db.close(); }
  });

  it("hands a project-wide limit off to Quant immediately and resumes after Retry-After", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    vi.stubEnv("GEMINI_MODEL", "");
    vi.stubEnv("GEMINI_API_KEY", key);
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("/models?")) return catalog();
      if (Date.now() >= at.getTime() + 120_000) return result();
      return Response.json({ error: { details: [
        { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerMinutePerProject" }] },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "30s" },
      ] } }, { status: 429, headers: { "Retry-After": "120" } });
    });
    const db = openCryptoDatabase(":memory:");
    try {
      const execute = () => new TradingBrainChain(new GeminiBrainStrategy(db)).execute("GEMINI", context);
      const fallback = await execute();
      expect(fallback.brainUsed).toBe("QUANT_ADAPTATIF_ML");
      expect(fallback.output.self_critique).toContain("HTTP 429");
      expect(fallback.output.self_critique).toContain("11:27:31");
      expect(fetch).toHaveBeenCalledTimes(1);
      invalidateGeminiModelCache();
      await expect(execute()).resolves.toMatchObject({ brainUsed: "QUANT_ADAPTATIF_ML" });
      expect(fetch).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(30 * 60_000);
      await expect(execute()).resolves.toMatchObject({ brainUsed: "GEMINI_GEMINI-3.5-FLASH-LITE" });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { db.close(); }
  });
});

describe("Autonomous cadence", () => {
  it("reaches zero at 15 minutes instead of moving the target to a later grid slot", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T18:01:00Z"));
    const deadline = nextAutonomousRunAt({ cadenceMin: 15, lastRunAtIso: new Date().toISOString(), fallbackAnchorMs: Date.now() });
    vi.advanceTimersByTime(14 * 60_000 + 59_000);
    expect(autonomousCountdownSec(deadline, Date.now())).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(autonomousCountdownSec(deadline, Date.now())).toBe(0);
    vi.advanceTimersByTime(60_000); // A sleeping/busy tab still sees the overdue run.
    expect(autonomousCountdownSec(deadline, Date.now())).toBe(0);
  });

  it("anchors an initial schedule with missing or malformed last-run timestamps", () => {
    const anchor = Date.parse("2026-12-14T18:00:00Z");
    expect(nextAutonomousRunAt({ cadenceMin: 5, lastRunAtIso: null, fallbackAnchorMs: anchor })).toBe(anchor + 300_000);
    expect(nextAutonomousRunAt({ cadenceMin: 3, lastRunAtIso: "invalid", fallbackAnchorMs: anchor })).toBe(anchor + 180_000);
    expect(nextAutonomousRunAt({ cadenceMin: NaN, lastRunAtIso: null, fallbackAnchorMs: anchor })).toBe(anchor + 300_000);
  });

  it("surfaces rejected PATCH requests rather than presenting a locally saved control state", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }));
    await expect(patchAutonomousControl({ enabled: true })).rejects.toThrow("Unauthorized");
  });
});
