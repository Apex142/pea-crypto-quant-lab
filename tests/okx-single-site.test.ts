import { describe, expect, it } from "vitest";
import { checkOkxAntiDust, roundDownToStep, type OkxSpotInstrument } from "../src/lib/crypto/execution/okx-instruments";
import { computeBookWalkVwap, evaluateOkxCostAdmission, type OkxOrderbookSnapshot } from "../src/lib/crypto/execution/okx-orderbook-cost";
import { OkxPaperTwinAdapter } from "../src/lib/crypto/execution/execution-adapter";
import { entrySignalReason } from "../src/lib/crypto/quant/entry-risk-envelope";
import { selectDeepScanQuotes } from "../src/lib/crypto/execution/scan-selection";
import { loadReplayedExperiences } from "../src/lib/crypto/quant/ml/opportunity-replay";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import type { IntradayBreakoutSignal } from "../src/lib/crypto/execution/binance-scanner";

const solInst: OkxSpotInstrument = {
  instId: "SOL-USDC", baseCcy: "SOL", quoteCcy: "USDC",
  minSz: 0.01, lotSz: 0.01, tickSz: 0.01, makerFeeBps: 10, takerFeeBps: 20,
  ruleType: "normal", fetchedAt: "2026-12-27T13:00:00Z",
};

const healthyBook: OkxOrderbookSnapshot = {
  instId: "SOL-USDC",
  bids: [{ price: 100.0, size: 50 }, { price: 99.9, size: 100 }],
  asks: [{ price: 100.05, size: 50 }, { price: 100.15, size: 100 }],
  tsMs: Date.now(),
};

describe("OKX Europe Single-Site Per-Crypto Verification (MiCA Spot USDC)", () => {
  it("rounds down to lotSz and catches unsellable dust after buy fee deduction", () => {
    expect(roundDownToStep(0.159, 0.01)).toBe(0.15);
    // Buying exactly 0.01 SOL (minSz): after 0.20% base fee, sellable qty rounds down to 0.00 < minSz -> BLOCKED!
    const dust = checkOkxAntiDust({ notionalUsd: 1.01, buyPriceUsd: 100, stopPriceUsd: 95, inst: solInst });
    expect(dust.ok).toBe(false);
    expect(dust.reason).toContain("Anti-Poussière");

    // Buying $15 SOL: 0.15 SOL -> after 0.20% fee = 0.1497 -> rounds down to 0.14 SOL >= 0.01 & stop notional $13.30 >= $1 -> OK!
    const clean = checkOkxAntiDust({ notionalUsd: 15, buyPriceUsd: 100, stopPriceUsd: 95.123, inst: solInst });
    expect(clean.ok).toBe(true);
    expect(clean.filledQty).toBe(0.15);
    expect(clean.sellableQty).toBe(0.14);
    expect(clean.roundedStopUsd).toBe(95.12);
  });

  it("computes book-walk VWAP round-trip cost without double counting and enforces caps", () => {
    const vwap = computeBookWalkVwap([{ price: 100, size: 0.1 }, { price: 102, size: 1 }], 20);
    expect(vwap).toBeGreaterThan(100);
    expect(vwap).toBeLessThan(102);

    // Healthy liquid book + 5% stop (> 4 * ~0.45% = 1.8%) -> allowed
    const ok = evaluateOkxCostAdmission({ book: healthyBook, notionalUsd: 15, stopDistPct: 5.0, buyFeeBps: 20, sellFeeBps: 20 });
    expect(ok.allowed).toBe(true);
    expect(ok.roundTripCostPct).toBeGreaterThan(0.4);
    expect(ok.roundTripCostPct).toBeLessThan(0.55);

    // Too tight stop (1.2% < 4 * 0.45% = 1.8%) -> rejected without widening stop
    const tightStop = evaluateOkxCostAdmission({ book: healthyBook, notionalUsd: 15, stopDistPct: 1.2, buyFeeBps: 20, sellFeeBps: 20 });
    expect(tightStop.allowed).toBe(false);
    expect(tightStop.reason).toContain("Ratio Coût/Stop");

    // Illiquid wide spread book (> 0.85% all-in cost) -> rejected
    const wideBook: OkxOrderbookSnapshot = {
      instId: "ILLIQ-USDC",
      bids: [{ price: 99.0, size: 10 }],
      asks: [{ price: 100.0, size: 10 }],
      tsMs: Date.now(),
    };
    const illiq = evaluateOkxCostAdmission({ book: wideBook, notionalUsd: 15, stopDistPct: 6.0, buyFeeBps: 20, sellFeeBps: 20 });
    expect(illiq.allowed).toBe(false);
    expect(illiq.reason).toContain("Coût tout-compris VWAP");
  });

  it("fails closed when a crypto is not listed on OKX EEA Spot USDC or book is missing", () => {
    const unlisted = OkxPaperTwinAdapter.verifyPreTrade({
      symbol: "BINANCEONLY", notionalUsd: 15, stopPriceUsd: 95, instrument: undefined, orderbook: healthyBook,
    });
    expect(unlisted.allowed).toBe(false);
    expect(unlisted.reason).toContain("non listée");

    const noBook = OkxPaperTwinAdapter.verifyPreTrade({
      symbol: "SOL", notionalUsd: 15, stopPriceUsd: 95, instrument: solInst, orderbook: null,
    });
    expect(noBook.allowed).toBe(false);
    expect(noBook.reason).toContain("indisponible");

    const valid = OkxPaperTwinAdapter.verifyPreTrade({
      symbol: "SOL", notionalUsd: 15, stopPriceUsd: 94.555, instrument: solInst, orderbook: healthyBook,
    });
    expect(valid.allowed).toBe(true);
    expect(valid.antiDust?.roundedStopUsd).toBe(94.55);
  });

  it("blocks climax top-buying (RSI15m > 74 or vwapStretchAtr > 2.2) while allowing clean breakouts", () => {
    const baseSig: IntradayBreakoutSignal = {
      assetKey: "crypto:SOL", symbol: "SOL", binanceSymbol: "SOLUSDT", priceUsd: 100, change24hPct: 12,
      quoteVolume24hUsd: 20e6, rvol1h: 2.0, rsi15m: 62, aboveVwap15m: true, atr4hPct: 3.5, aboveEma50_4h: true,
      breakout4h: true, breakdown4h: false, chandelierStop4h: 95, chandelierShortStop4h: 105,
      explosiveScore: 76, shortScore: 10, action: "BUY_BREAKOUT", reason: "ok", return15mPct: 0.6,
      vwapStretchAtr: 0.8, hasCompleteHistory: true,
    };
    expect(entrySignalReason(baseSig, "LONG", 0.5)).toBeNull();
    expect(entrySignalReason({ ...baseSig, rsi15m: 82.9 }, "LONG", 0.5)).not.toBeNull();
    expect(entrySignalReason({ ...baseSig, rsi15m: 74.3 }, "LONG", 0.5)).not.toBeNull();
    expect(entrySignalReason({ ...baseSig, vwapStretchAtr: 2.6 }, "LONG", 0.5)).not.toBeNull();
  });

  it("pre-filters deep-scan quotes to eligible OKX USDC symbols while keeping held coins", () => {
    const quotes = [
      { assetKey: "1", symbol: "DYM", binanceSymbol: "DYMUSDT", priceUsd: 1, change24hPct: 20, high24h: 1.1, low24h: 0.9, quoteVolume24hUsd: 10e6, range24hPct: 20 },
      { assetKey: "2", symbol: "SAHARA", binanceSymbol: "SAHARAUSDT", priceUsd: 1, change24hPct: 15, high24h: 1.1, low24h: 0.9, quoteVolume24hUsd: 10e6, range24hPct: 20 },
      { assetKey: "3", symbol: "SOL", binanceSymbol: "SOLUSDT", priceUsd: 60, change24hPct: 5, high24h: 62, low24h: 58, quoteVolume24hUsd: 50e6, range24hPct: 6 },
    ];
    const okxOnly = new Set(["SAHARA", "SOL"]);
    const selected = selectDeepScanQuotes(quotes, new Set(), new Map(), Date.now(), okxOnly);
    expect(selected.map((q) => q.symbol)).toContain("SAHARA");
    expect(selected.map((q) => q.symbol)).toContain("SOL");
    expect(selected.map((q) => q.symbol)).not.toContain("DYM");
  });

  it("isolates 240-min (4h) ML labels from legacy 60-min labels", () => {
    const db = openCryptoDatabase(":memory:");
    try {
      const nowMs = Date.parse("2026-12-27T12:00:00Z");
      const created = "2026-12-27T07:00:00Z";
      const evaluated = "2026-12-27T11:00:00Z";
      const ins = db.prepare(`INSERT INTO paper_ml_experiences
        (asset_key,symbol,decision_action,brain_used,entry_price_usd,features_json,predicted_prob,created_at,evaluated_at,realized_return_pct,mistake_type)
        SELECT asset_key,symbol,'SKIP','TEST',100,?,0.5,?,?,2.5,'NONE' FROM crypto_assets WHERE symbol=?`);
      ins.run(JSON.stringify({ _labelHorizonMinutes: 60, _replayResult: { long: 1, short: -1 } }), created, evaluated, "BTC");
      ins.run(JSON.stringify({ _labelHorizonMinutes: 240, _replayResult: { long: 3, short: -2 } }), created, evaluated, "ETH");
      const loaded = loadReplayedExperiences(db, nowMs);
      expect(loaded.evalRows.map((r) => r.symbol)).toEqual(["ETH"]);
    } finally {
      db.close();
    }
  });
});
