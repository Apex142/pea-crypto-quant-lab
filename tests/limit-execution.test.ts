import { describe, expect, it } from "vitest";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { executePaperOrder, PlacePaperOrderInput, resetPaperPortfolio } from "../src/lib/crypto/execution/paper-engine";

describe("LIMIT execution respects the limit after all simulated price impact", () => {
  it.each(["BUY", "SHORT", "SELL", "COVER"] as const)("rejects %s atomically when its executable quote violates the limit", (side) => {
    const db = openCryptoDatabase(":memory:");
    try {
      resetPaperPortfolio(db, 10_000);
      const base = { assetKey: "coingecko:solana:native:-", symbol: "SOL", notionalUsd: 100, currentPriceUsd: 100 };
      if (side === "SELL" || side === "COVER") executePaperOrder(db, {
        ...base, clientRequestId: "LIMIT_SETUP", side: side === "SELL" ? "BUY" : "SHORT", orderType: "MARKET",
        stopLossUsd: side === "SELL" ? 95 : 105,
      });
      const before = db.serialize();
      expect(() => executePaperOrder(db, {
        ...base, clientRequestId: "LIMIT_REJECT", side, orderType: "LIMIT", limitPriceUsd: 100, stopLossUsd: side === "BUY" ? 95 : 105,
      })).toThrow(/non exécutable après spread et glissement/);
      expect(db.serialize()).toEqual(before);
    } finally { db.close(); }
  });

  it.each(["BUY", "SHORT", "SELL", "COVER"] as const)("fills %s only inside the requested limit", (side) => {
    const db = openCryptoDatabase(":memory:");
    try {
      resetPaperPortfolio(db, 10_000);
      const base = { assetKey: "coingecko:solana:native:-", symbol: "SOL", notionalUsd: 100, currentPriceUsd: 100 };
      if (side === "SELL" || side === "COVER") executePaperOrder(db, {
        ...base, clientRequestId: "LIMIT_SETUP", side: side === "SELL" ? "BUY" : "SHORT", orderType: "MARKET", stopLossUsd: side === "SELL" ? 95 : 105,
      });
      const isBuy = side === "BUY" || side === "COVER";
      const input: PlacePaperOrderInput = { ...base, clientRequestId: "LIMIT_FILL", side, orderType: "LIMIT", limitPriceUsd: isBuy ? 101 : 99, stopLossUsd: side === "BUY" ? 95 : 105 };
      executePaperOrder(db, input);
      const order = db.prepare("SELECT executed_price_usd FROM paper_orders WHERE client_request_id='LIMIT_FILL'").get() as { executed_price_usd: number };
      expect(isBuy ? order.executed_price_usd <= input.limitPriceUsd! : order.executed_price_usd >= input.limitPriceUsd!).toBe(true);
    } finally { db.close(); }
  });
});
