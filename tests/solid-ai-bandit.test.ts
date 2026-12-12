import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generateWithActiveGemini,
  invalidateGeminiModelCache,
  resolveActiveGeminiModels,
} from "../src/lib/crypto/ai/brains/gemini-discovery";
import { TradingBrainChain } from "../src/lib/crypto/ai/brains/brain-chain";
import { BrainExecutionContext, ITradingBrainStrategy } from "../src/lib/crypto/ai/brains/types";
import { buildDeterministicQuantDecision } from "../src/lib/crypto/ai/brains/quant-brain";
import { resolveCodexExecutable } from "../src/lib/crypto/ai/brains/codex-resolver";
import { computeRegimeBandit } from "../src/lib/crypto/quant/ml/regime-bandit";
import { EvaluatedExperienceRow } from "../src/lib/crypto/quant/ml/experience-repo";
import type { IntradayBreakoutSignal } from "../src/lib/crypto/execution/live-autopilot";
import type { PaperPortfolioProjection } from "../src/lib/crypto/execution/paper-engine";

function makePortfolio(overrides: Partial<PaperPortfolioProjection> = {}): PaperPortfolioProjection {
  return {
    initialVirtualEquityUsd: 100,
    cashUsd: 96.93,
    positionsValueUsd: 0,
    totalEquityUsd: 96.93,
    realizedPnlUsd: -3.07,
    unrealizedPnlUsd: 0,
    totalFeesUsd: 0.4,
    drawdownFromInitialPct: -3.07,
    drawdownPauseActive: false,
    invariantBalanced: true,
    positions: [],
    ...overrides,
  };
}

function makeSignal(overrides: Partial<IntradayBreakoutSignal> = {}): IntradayBreakoutSignal {
  return {
    assetKey: "CRYPTO:SOL",
    symbol: "SOL",
    binanceSymbol: "SOLUSDT",
    priceUsd: 140,
    change24hPct: 2.1,
    quoteVolume24hUsd: 800_000_000,
    aboveEma50_4h: true,
    breakout4h: false,
    breakdown4h: false,
    atr4hPct: 2.4,
    chandelierStop4h: 134,
    chandelierShortStop4h: 146,
    rvol1h: 1.5,
    rsi15m: 58,
    aboveVwap15m: true,
    explosiveScore: 56,
    shortScore: 22,
    action: "WATCH",
    reason: "VWAP 15m + EMA50 4h alignés",
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  invalidateGeminiModelCache();
  delete process.env.GEMINI_MODEL;
  delete process.env.CODEX_PATH;
});

describe("SOLID AI Brains, Gemini Dynamic Discovery & UCB1 Bandit", () => {
  it("dynamically discovers active Gemini 3.x models and skips retired 404 models", async () => {
    process.env.GEMINI_MODEL = "gemini-2.5-flash";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/v1beta/models?")) {
        return new Response(
          JSON.stringify({
            models: [
              { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
              { name: "models/gemini-3-flash", supportedGenerationMethods: ["generateContent"] },
              { name: "models/gemini-3.5-flash-lite", supportedGenerationMethods: ["generateContent"] },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes("gemini-2.5-flash:generateContent")) {
        return new Response(
          JSON.stringify({ error: { code: 404, message: "This model models/gemini-2.5-flash is no longer available" } }),
          { status: 404 }
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
        }),
        { status: 200 }
      );
    });

    const models = await resolveActiveGeminiModels("test-key", true);
    expect(models[0]).toBe("gemini-2.5-flash");
    expect(models).toContain("gemini-3.5-flash-lite");
    expect(models).toContain("gemini-3-flash");
    expect(models).not.toContain("text-embedding-004");

    const res = await generateWithActiveGemini({ apiKey: "test-key", prompt: "hello", jsonMode: true });
    expect(res.text).toBe('{"ok":true}');
    expect(res.modelUsed).toBe("gemini-3.5-flash-lite");
    expect(fetchMock).toHaveBeenCalled();
  });

  it("TradingBrainChain fails over cleanly from Gemini -> Codex -> Quant without crashing", async () => {
    const failingGemini: ITradingBrainStrategy = {
      id: "GEMINI",
      isAvailable: () => true,
      deliberate: async () => {
        throw new Error("Gemini 404 retired");
      },
    };
    const failingCodex: ITradingBrainStrategy = {
      id: "CODEX",
      isAvailable: () => true,
      deliberate: async () => {
        throw new Error("Codex unavailable");
      },
    };
    const chain = new TradingBrainChain(failingGemini, failingCodex);
    const ctx: BrainExecutionContext = {
      prompt: "test",
      portfolio: makePortfolio(),
      regime: "ATTACK_MODERATE",
      dispersionPct: 1.6,
      btcChange24hPct: 0.4,
      signals: [makeSignal()],
      emit: () => {},
    };
    const res = await chain.execute("AUTO", ctx);
    expect(res.brainUsed).toBe("QUANT_ADAPTATIF_ML");
    expect(res.output.decisions.length).toBeGreaterThanOrEqual(1);
    expect(res.output.mascot_one_liner.length).toBeGreaterThan(5);
  });

  it("QuantBrain opens a tactical VWAP/RSI position in quiet range (dispersion < 2.2%) and covers squeezed shorts", () => {
    // 1) Quiet range tactical LONG setup (fixes 100% flat cash curve during calm markets)
    const quietOut = buildDeterministicQuantDecision({
      portfolio: makePortfolio(),
      regime: "ATTACK_MODERATE",
      dispersionPct: 1.65,
      btcChange24hPct: 0.8,
      signals: [makeSignal({ symbol: "SOL", aboveEma50_4h: true, aboveVwap15m: true, explosiveScore: 56 })],
    });
    expect(quietOut.decisions.some((d) => d.symbol === "SOL" && d.action === "BUY")).toBe(true);

    // 2) Anti-short-squeeze COVER rule
    const squeezeOut = buildDeterministicQuantDecision({
      portfolio: makePortfolio({
        cashUsd: 65,
        positionsValueUsd: 35,
        positions: [
          {
            assetKey: "CRYPTO:XRP",
            symbol: "XRP",
            direction: "SHORT",
            qty: 10,
            qtyAtomic: "1000000000",
            avgEntryPriceUsd: 3.5,
            lastPriceUsd: 3.6,
            marketValueUsd: 34,
            unrealizedPnlUsd: -1,
            unrealizedPnlPct: -2.8,
            weightPct: 35,
            stopLossUsd: 3.7,
            takeProfitUsd: null,
          },
        ],
      }),
      regime: "ATTACK_HIGH_DISPERSION",
      dispersionPct: 3.1,
      btcChange24hPct: 2.0,
      signals: [makeSignal({ symbol: "XRP", aboveEma50_4h: true, aboveVwap15m: true, rsi15m: 62 })],
    });
    expect(squeezeOut.decisions.some((d) => d.symbol === "XRP" && d.action === "COVER")).toBe(true);
  });

  it("Discounted UCB1 Regime Bandit adapts recommended arm and sizing tilt from realized net returns", () => {
    const now = new Date().toISOString();
    const rows: EvaluatedExperienceRow[] = [];
    for (let i = 0; i < 8; i++) {
      rows.push({
        id: i + 1,
        symbol: "SOL",
        decision_action: "BUY",
        features_json: JSON.stringify({ breakout4h: 1, dispersionPct: 3.5 }),
        outcome_label: 1,
        mistake_type: "NONE",
        realized_return_pct: 2.8,
        lesson_note: "ok",
        created_at: now,
        evaluated_at: now,
      });
    }
    for (let i = 0; i < 8; i++) {
      rows.push({
        id: 20 + i,
        symbol: "DOGE",
        decision_action: "SHORT",
        features_json: JSON.stringify({ breakdown4h: 1, dispersionPct: 3.5 }),
        outcome_label: 0,
        mistake_type: "BAD_SHORT",
        realized_return_pct: 2.5,
        lesson_note: "squeeze",
        created_at: now,
        evaluated_at: now,
      });
    }
    const bandit = computeRegimeBandit(rows);
    expect(bandit.recommendedArm).toBe("MOMENTUM_LONG");
    expect(bandit.sizingTilt).toBe(1.15);
    const shortArm = bandit.arms.find((a) => a.arm === "BREAKDOWN_SHORT");
    expect(shortArm!.avgNetReturnPct).toBeLessThan(0);
  });

  it("resolveCodexExecutable respects CODEX_PATH override or falls back cleanly", () => {
    const res = resolveCodexExecutable(["--version"]);
    expect(res.command.length).toBeGreaterThan(0);
    expect(res.args).toContain("--version");
  });
});
