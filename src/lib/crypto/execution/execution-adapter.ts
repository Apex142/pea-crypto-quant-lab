import type Database from "better-sqlite3";
import { checkOkxAntiDust, type AntiDustCheckResult, type OkxSpotInstrument } from "./okx-instruments";
import { evaluateOkxCostAdmission, type OkxCostAdmissionResult, type OkxOrderbookSnapshot } from "./okx-orderbook-cost";
import { executePaperOrder, getPaperPortfolioProjection, type PlacePaperOrderInput } from "./paper-engine";

export interface PreTradeVenueVerification {
  allowed: boolean;
  instId: string;
  cost: OkxCostAdmissionResult | null;
  antiDust: AntiDustCheckResult | null;
  reason?: string;
}

export interface IExecutionAdapter {
  readonly id: string;
  readonly isLiveMoney: boolean;
  readonly capabilities: { spotOnly: boolean; supportsShort: boolean; quoteCurrency: string };
  verifyPreTrade(params: {
    symbol: string;
    notionalUsd: number;
    stopPriceUsd: number;
    instrument: OkxSpotInstrument | undefined;
    orderbook: OkxOrderbookSnapshot | null;
  }): PreTradeVenueVerification;
  execute(db: Database.Database, input: PlacePaperOrderInput): ReturnType<typeof executePaperOrder>;
  reconcile(db: Database.Database): { invariantBalanced: boolean; openPositions: number; cashUsd: number };
}

/**
 * Safe Paper Twin Adapter for OKX Europe Spot (MiCA France):
 * Enforces real OKX EEA instrument availability, VWAP book-walk cost, lotSz/tickSz rounding,
 * and anti-dust checks while remaining 100% isolated in paper simulation (0 real orders, 0 API keys).
 */
export const OkxPaperTwinAdapter: IExecutionAdapter = {
  id: "OKX_EUROPE_SPOT_PAPER_TWIN",
  isLiveMoney: false,
  capabilities: { spotOnly: true, supportsShort: false, quoteCurrency: "USDC" },

  verifyPreTrade({ symbol, notionalUsd, stopPriceUsd, instrument, orderbook }): PreTradeVenueVerification {
    const sym = symbol.toUpperCase();
    if (!instrument) {
      return {
        allowed: false, instId: `${sym}-USDC`, cost: null, antiDust: null,
        reason: `[OKX Europe] ${sym}-USDC non listée ou non active en Spot USDC sur eea.okx.com (fail-closed).`,
      };
    }
    const bestAsk = orderbook?.asks?.[0]?.price ?? 0;
    const stopDistPct = bestAsk > 0 && stopPriceUsd > 0 ? ((bestAsk - stopPriceUsd) / bestAsk) * 100 : 0;
    const cost = evaluateOkxCostAdmission({
      book: orderbook,
      notionalUsd,
      stopDistPct,
      buyFeeBps: instrument.takerFeeBps,
      sellFeeBps: instrument.takerFeeBps,
    });
    if (!cost.allowed) {
      return { allowed: false, instId: instrument.instId, cost, antiDust: null, reason: cost.reason };
    }
    const antiDust = checkOkxAntiDust({
      notionalUsd,
      buyPriceUsd: cost.buyVwap,
      stopPriceUsd,
      inst: instrument,
      takerFeeBps: instrument.takerFeeBps,
    });
    if (!antiDust.ok) {
      return { allowed: false, instId: instrument.instId, cost, antiDust, reason: antiDust.reason };
    }
    return { allowed: true, instId: instrument.instId, cost, antiDust };
  },

  execute(db, input) {
    return executePaperOrder(db, input);
  },

  reconcile(db) {
    const proj = getPaperPortfolioProjection(db);
    return { invariantBalanced: proj.invariantBalanced, openPositions: proj.positions.length, cashUsd: proj.cashUsd };
  },
};
