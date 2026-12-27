import { describe, expect, it } from "vitest";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { recordCycleMarketTelemetry } from "../src/lib/crypto/db/telemetry-recorder";
import { runStorageGovernor } from "../src/lib/crypto/db/storage-governor";
import type { IntradayBreakoutSignal } from "../src/lib/crypto/execution/binance-scanner";

const sig: IntradayBreakoutSignal = {
  assetKey: "crypto:SOL", symbol: "SOL", binanceSymbol: "SOLUSDT", priceUsd: 60.5, change24hPct: 4.2,
  quoteVolume24hUsd: 120e6, rvol1h: 1.85, rsi15m: 61.5, aboveVwap15m: true, atr4hPct: 3.1, aboveEma50_4h: true,
  breakout4h: true, breakdown4h: false, chandelierStop4h: 57, chandelierShortStop4h: 64,
  explosiveScore: 78, shortScore: 10, takerBuyPressure: 0.25, vwapStretchAtr: 0.7, tsmomForecast4h: 0.62,
  choppiness14: 41, efficiencyRatio14: 0.58, oiChange4hPct: 3.4, action: "BUY_BREAKOUT", reason: "ok",
};

describe("High-Density Market Telemetry & Aiven Free-Tier Storage Governor", () => {
  it("records compact numeric telemetry and rolls up rows > 45d into permanent daily summaries", () => {
    const db = openCryptoDatabase(":memory:");
    try {
      const nowMs = Date.parse("2026-12-27T12:00:00Z");
      const oldTs = "2026-10-01T10:00:00Z";
      const freshTs = "2026-12-27T11:45:00Z";
      expect(recordCycleMarketTelemetry({
        db, observedAt: oldTs, signals: [sig],
        orderBooks: new Map([["SOLUSDT", { bidAskImbalance: 0.22, spreadBps: 3.1, top20BidUsd: 50000, top20AskUsd: 40000 }]]),
        okxOrderbooks: new Map([["SOL", { instId: "SOL-USDC", bids: [{ price: 60.48, size: 100 }], asks: [{ price: 60.52, size: 100 }], tsMs: nowMs }]]),
        btcChange24hPct: 1.2, fearGreed: 24, socialMoodScore: 0.15,
      })).toBe(1);
      expect(recordCycleMarketTelemetry({
        db, observedAt: freshTs, signals: [sig], orderBooks: new Map(), btcChange24hPct: 1.2, fearGreed: 24, socialMoodScore: 0.15,
      })).toBe(1);

      // Insert an old evaluated ML experience with bulky _replayPlan
      db.prepare(`INSERT INTO paper_ml_experiences
        (asset_key,symbol,decision_action,brain_used,entry_price_usd,features_json,predicted_prob,created_at,evaluated_at,realized_return_pct)
        SELECT asset_key,symbol,'SKIP','TEST',60,?,0.5,'2026-11-01T00:00:00Z','2026-11-01T04:00:00Z',2.1 FROM crypto_assets WHERE symbol='SOL'`)
        .run(JSON.stringify({ rvol1h: 1.8, _labelHorizonMinutes: 240, _replayPlan: { huge: "x".repeat(500) }, _replayResult: { long: 1.7, short: -2.1 } }));

      const report = runStorageGovernor(db, { force: true, nowMs });
      expect(report.ran).toBe(true);
      expect(report.telemetryRolledUpRows).toBe(1);
      expect(report.mlBlobsCompacted).toBe(1);

      // Fresh telemetry kept, old rolled up to daily summary
      expect((db.prepare("SELECT COUNT(*) as c FROM crypto_market_telemetry").get() as { c: number }).c).toBe(1);
      expect((db.prepare("SELECT COUNT(*) as c FROM crypto_telemetry_daily_rollup").get() as { c: number }).c).toBe(1);

      // ML features & _replayResult preserved after stripping bulky _replayPlan!
      const mlRow = db.prepare("SELECT features_json FROM paper_ml_experiences LIMIT 1").get() as { features_json: string };
      const parsed = JSON.parse(mlRow.features_json);
      expect(parsed._replayPlan).toBeUndefined();
      expect(parsed._replayResult.long).toBe(1.7);
      expect(parsed.rvol1h).toBe(1.8);
    } finally {
      db.close();
    }
  });
});
