import { describe, expect, it } from "vitest";
import { checkOkxAntiDust, roundDownToStep, type OkxSpotInstrument } from "../src/lib/crypto/execution/okx-instruments";
import { computeBookWalkVwap, evaluateOkxCostAdmission, type OkxOrderbookSnapshot } from "../src/lib/crypto/execution/okx-orderbook-cost";
import { OkxPaperTwinAdapter } from "../src/lib/crypto/execution/execution-adapter";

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
});
