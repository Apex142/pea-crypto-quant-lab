import { describe, expect, it, vi } from "vitest";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { replayDirectionalSetup, replayMaturedMlExperiences, type MarketReplayPlan } from "../src/lib/crypto/quant/ml/opportunity-replay";
import { selectDeepScanQuotes } from "../src/lib/crypto/execution/scan-selection";
import { trainOnlineMlModel } from "../src/lib/crypto/quant/online-ml";

const now = Date.parse("2026-12-15T14:00:00Z");
const created = "2026-12-15T08:13:27.000Z";
const first = Date.parse("2026-12-15T08:15:00Z");
const setup = { stopUsd: 96, costPct: 0.4, signaled: true };

function bars({ stopped = false, missing = false } = {}) {
  const rows = Array.from({ length: 48 }, (_, i) => {
    const ts = first + i * 300_000;
    const gap = stopped && i === 2;
    const close = i === 47 ? 110 : gap ? 93 : 100;
    const open = gap ? 93 : 100;
    return [ts, String(open), String(Math.max(open, close) + 1), String(open - 1), String(close), "10", ts + 299_999];
  });
  if (missing) rows.splice(4, 1);
  return rows;
}

describe("Causal crypto opportunity learning", () => {
  it("uses the worse executable open on a stop gap in either direction", () => {
    const entry = { open: 100, low: 99, high: 101, close: 100 };
    const gapDown = { open: 92, low: 91, high: 95, close: 93 };
    const gapUp = { open: 108, low: 107, high: 110, close: 109 };
    expect(replayDirectionalSetup([entry, gapDown], "LONG", setup)).toBeCloseTo(-8.4);
    expect(replayDirectionalSetup([entry, gapUp], "SHORT", { ...setup, stopUsd: 104 })).toBeCloseTo(-8.4);
  });

  it("uses an exact historical window and avoids false missed gains after a stop or a data gap", async () => {
    const db = openCryptoDatabase(":memory:");
    try {
      const insert = db.prepare(`INSERT INTO paper_ml_experiences
        (asset_key,symbol,decision_action,brain_used,entry_price_usd,features_json,predicted_prob,created_at)
        SELECT asset_key,symbol,'SKIP','TEST',2,?,0.5,? FROM crypto_assets WHERE symbol=?`);
      for (const [symbol, blocked] of [["BTC", false], ["ETH", true], ["SOL", false], ["BNB", false]] as const) {
        const plan: MarketReplayPlan = {
          binanceSymbol: `${symbol}USDT`, long: setup, short: { ...setup, stopUsd: 104, signaled: false },
          intendedAction: blocked ? "BUY" : "SKIP", blockReason: blocked ? "limite sectorielle" : undefined,
        };
        expect(insert.run(JSON.stringify({ _replayPlan: plan }), created, symbol).changes).toBe(1);
      }
      const fetchBars = vi.fn(async (url: string | URL | Request) => {
        const params = new URL(String(url)).searchParams;
        const symbol = params.get("symbol");
        expect(params.get("startTime")).toBe(String(first));
        expect(params.get("interval")).toBe("5m");
        expect(params.get("limit")).toBe("48");
        return Response.json(bars({ stopped: symbol === "SOLUSDT", missing: symbol === "BNBUSDT" }));
      });
      expect(await replayMaturedMlExperiences(db, now, fetchBars)).toBe(3);
      expect(db.prepare(`SELECT symbol, mistake_type, evaluated_at FROM paper_ml_experiences ORDER BY symbol`).all())
        .toEqual([
          { symbol: "BNB", mistake_type: null, evaluated_at: null },
          { symbol: "BTC", mistake_type: "MISSED_PUMP", evaluated_at: "2026-12-15T12:15:00.000Z" },
          { symbol: "ETH", mistake_type: "BLOCKED_OPPORTUNITY", evaluated_at: "2026-12-15T12:15:00.000Z" },
          { symbol: "SOL", mistake_type: "NONE", evaluated_at: "2026-12-15T12:15:00.000Z" },
        ]);
      expect(await replayMaturedMlExperiences(db, now + 60_000, fetchBars)).toBe(0);
      expect(fetchBars).toHaveBeenCalledTimes(4);
      db.prepare(`INSERT INTO paper_ml_experiences
        (asset_key,symbol,decision_action,brain_used,entry_price_usd,features_json,predicted_prob,created_at,
         evaluated_at,realized_return_pct,mistake_type,lesson_note)
        SELECT asset_key,symbol,'SKIP','LEGACY',2,'{}',0.5,?, ?, 50,'MISSED_PUMP','Legacy quote'
        FROM crypto_assets WHERE symbol='BNB'`).run(created, "2026-12-15T10:14:00.000Z");
      vi.spyOn(Date, "now").mockReturnValue(now);
      const ml = trainOnlineMlModel(db, { replayedOnly: true });
      expect(ml.promotionStatus).toBe("SHADOW");
      expect(ml.trainedSamples).toBe(3);
      expect(ml.replayProgress).toEqual({ replayed: 3, pending: 1, expired: 0 });
      expect(ml.recentMistakes.map((m) => m.symbol)).not.toContain("BNB");
    } finally {
      vi.restoreAllMocks();
      db.close();
    }
  });

  it("covers a new intraday mover and both directions under the same deep-scan budget", () => {
    const quotes = Array.from({ length: 36 }, (_, i) => ({
      assetKey: String(i).padStart(2, "0"), symbol: `COIN${i}`, binanceSymbol: `COIN${i}USDT`,
      priceUsd: 100, change24hPct: i < 17 ? 15 : i < 34 ? -15 : 0, quoteVolume24hUsd: 2e6,
      high24h: 105, low24h: 95, range24hPct: 10,
    }));
    const selected = selectDeepScanQuotes(quotes, new Set(["35"]), new Map([["34", 3.9]]), now);
    expect(selected).toHaveLength(30);
    expect(new Set(selected.map((q) => q.assetKey)).size).toBe(30);
    expect(selected.map((q) => q.assetKey)).toContain("34");
    expect(selected[0].assetKey).toBe("35");
    expect(selected.filter((q) => q.change24hPct < 0).length).toBeGreaterThan(4);
    expect(selected.filter((q) => q.change24hPct > 0).length).toBeGreaterThan(4);
  });
});
