import { archivePaperSession } from "./session-archive";
import Database from "better-sqlite3";
import {
  atomicToFloat,
  floatToAtomic,
  microToUsd,
  usdToMicro,
  withCryptoTransaction,
} from "../db/client";
import { computeRealisticSlippageBps } from "../backtest/walk-forward";
import { PAPER_DEFAULT_HALF_SPREAD_BPS, PAPER_MIN_ENTRY_USD, PAPER_TAKER_FEE_BPS } from "./paper-order-policy";
import { getActiveExchangeVenue } from "./exchange-venues";

export interface PaperPortfolioProjection {
  cashUsd: number;
  initialVirtualEquityUsd: number;
  totalFeesUsd: number;
  realizedPnlUsd: number;
  positionsValueUsd: number;
  totalEquityUsd: number;
  unrealizedPnlUsd: number;
  drawdownFromInitialPct: number;
  drawdownPauseActive: boolean;
  invariantBalanced: boolean;
  positions: Array<{
    assetKey: string;
    symbol: string;
    direction: "LONG" | "SHORT";
    qty: number;
    qtyAtomic: string;
    avgEntryPriceUsd: number;
    costBasisUsd?: number;
    lastPriceUsd: number;
    marketValueUsd: number;
    unrealizedPnlUsd: number;
    unrealizedPnlPct: number;
    weightPct: number;
    stopLossUsd: number | null;
    takeProfitUsd: number | null;
  }>;
}

export function getPaperPortfolioProjection(
  db: Database.Database,
  options: { persistHwm?: boolean } = {}
): PaperPortfolioProjection {
  const balances = db
    .prepare(
      `SELECT account_code,
              SUM(debit_micro) AS total_debit,
              SUM(credit_micro) AS total_credit
       FROM paper_postings
       GROUP BY account_code`
    )
    .all() as Array<{ account_code: string; total_debit: number; total_credit: number }>;

  let totalDebits = 0;
  let totalCredits = 0;
  const byAcc = new Map<string, { debit: number; credit: number }>();
  for (const b of balances) {
    totalDebits += b.total_debit;
    totalCredits += b.total_credit;
    byAcc.set(b.account_code, { debit: b.total_debit, credit: b.total_credit });
  }

  const cashAcc = byAcc.get("PAPER_CASH_USD");
  const eqAcc = byAcc.get("PAPER_VIRTUAL_EQUITY");
  const feeAcc = byAcc.get("PAPER_TRADING_FEES");
  const pnlAcc = byAcc.get("PAPER_REALIZED_PNL");

  const cashUsd = microToUsd((cashAcc?.debit ?? 0) - (cashAcc?.credit ?? 0));
  const initialVirtualEquityUsd = microToUsd((eqAcc?.credit ?? 0) - (eqAcc?.debit ?? 0));
  const totalFeesUsd = microToUsd((feeAcc?.debit ?? 0) - (feeAcc?.credit ?? 0));
  const realizedPnlUsd = microToUsd((pnlAcc?.credit ?? 0) - (pnlAcc?.debit ?? 0));

  const posRows = db
    .prepare(
      `SELECT p.*, a.last_price_usd
       FROM paper_positions p
       LEFT JOIN crypto_assets a ON a.asset_key = p.asset_key
       WHERE p.qty_atomic != '0'`
    )
    .all() as Array<{
    asset_key: string;
    symbol: string;
    direction?: string;
    qty_atomic: string;
    avg_entry_price_usd: number;
    cost_basis_micro: number;
    stop_loss_usd: number | null;
    take_profit_usd: number | null;
    last_price_usd: number | null;
  }>;

  let positionsValueUsd = 0;
  let unrealizedPnlUsd = 0;
  const rawPositions = posRows
    .map((r) => {
      const direction: "LONG" | "SHORT" = r.direction === "SHORT" ? "SHORT" : "LONG";
      const qty = atomicToFloat(r.qty_atomic);
      const lastP = r.last_price_usd && r.last_price_usd > 0 ? r.last_price_usd : r.avg_entry_price_usd;
      const costVal = microToUsd(r.cost_basis_micro);
      const uPnl = direction === "SHORT" ? (r.avg_entry_price_usd - lastP) * qty : qty * lastP - costVal;
      const mktVal = direction === "SHORT" ? Math.max(0, costVal + uPnl) : qty * lastP;
      const uPnlPct = costVal > 0 ? (uPnl / costVal) * 100 : 0;
      positionsValueUsd += mktVal;
      unrealizedPnlUsd += uPnl;
      return {
        assetKey: r.asset_key,
        symbol: r.symbol,
        direction,
        qty,
        qtyAtomic: r.qty_atomic,
        avgEntryPriceUsd: Number(r.avg_entry_price_usd.toPrecision(6)),
        costBasisUsd: costVal,
        lastPriceUsd: Number(lastP.toPrecision(6)),
        marketValueUsd: Number(mktVal.toFixed(2)),
        unrealizedPnlUsd: Number(uPnl.toFixed(2)),
        unrealizedPnlPct: Number(uPnlPct.toFixed(2)),
        weightPct: 0,
        stopLossUsd: r.stop_loss_usd,
        takeProfitUsd: r.take_profit_usd,
      };
    })
    .filter((p) => p.qty > 0);

  const totalEquityUsd = cashUsd + positionsValueUsd;
  for (const p of rawPositions) {
    p.weightPct = totalEquityUsd > 0 ? Number(((p.marketValueUsd / totalEquityUsd) * 100).toFixed(2)) : 0;
  }

  // High-Water Mark (peak NAV across initial equity, peak realized equity, and current equity)
  const hwmRow = db
    .prepare("SELECT value FROM crypto_config WHERE key = 'paper_hwm_usd'")
    .get() as { value: string } | undefined;
  const storedHwm = hwmRow ? Number(hwmRow.value) : 0;
  const highWaterMarkUsd = Math.max(initialVirtualEquityUsd, totalEquityUsd, Number.isFinite(storedHwm) ? storedHwm : 0);
  if (options.persistHwm && highWaterMarkUsd > storedHwm + 0.01) {
    db.prepare(
      `INSERT INTO crypto_config (key, value, updated_at) VALUES ('paper_hwm_usd', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(highWaterMarkUsd.toFixed(2), new Date().toISOString());
  }

  const drawdownFromInitialPct =
    highWaterMarkUsd > 0
      ? Number((((totalEquityUsd - highWaterMarkUsd) / highWaterMarkUsd) * 100).toFixed(2))
      : 0;

  return {
    cashUsd: Number(cashUsd.toFixed(2)),
    initialVirtualEquityUsd: Number(initialVirtualEquityUsd.toFixed(2)),
    totalFeesUsd: Number(totalFeesUsd.toFixed(2)),
    realizedPnlUsd: Number(realizedPnlUsd.toFixed(2)),
    positionsValueUsd: Number(positionsValueUsd.toFixed(2)),
    totalEquityUsd: Number(totalEquityUsd.toFixed(2)),
    unrealizedPnlUsd: Number(unrealizedPnlUsd.toFixed(2)),
    drawdownFromInitialPct,
    drawdownPauseActive: drawdownFromInitialPct <= -15.0,
    invariantBalanced: totalDebits === totalCredits,
    positions: rawPositions,
  };
}

interface PaperOrderFields {
  clientRequestId: string;
  assetKey: string;
  symbol: string;
  orderType: "MARKET" | "LIMIT";
  currentPriceUsd: number;
  limitPriceUsd?: number | null;
  stopLossUsd?: number | null;
  takeProfitUsd?: number | null;
  dailyVol?: number;
  advUsd?: number;
  halfSpreadBps?: number;
  /** Internal stop model only: all-in execution slippage relative to the live mid, not a second haircut. */
  precomputedStopSlippageBps?: number;
  regime?: string;
  emotionalTag?: "CALME" | "PEUR" | "FOMO" | "IMPULSION";
  rationale?: string;
  riskProfile?: "PRUDENT" | "CONVEXITY"; // PRUDENT: 5% NAV / 1% risk | CONVEXITY (petit capital 100€): 45% NAV / 3% risk
  bypassAntiRuinCap?: boolean; // Must remain false by default (Codex Verrou 6)
}

export type PlacePaperOrderInput = PaperOrderFields & (
  | { side: "BUY" | "SELL" | "SHORT" | "COVER"; notionalUsd: number; closeAll?: false }
  | { side: "SELL" | "COVER"; closeAll: true; notionalUsd?: never }
);

/**
 * Executes a simulated Spot-only Paper Trade with:
 * - Strict double-entry ledger postings (micro-USD cash + atomic BigInt crypto qty)
 * - Realistic maker/taker fees + dynamic volatility/liquidity slippage
 * - Anti-ruin risk guards (max 5% NAV per asset, max 1% portfolio risk if SL set, drawdown pause at -15%)
 */
export function executePaperOrder(
  db: Database.Database,
  input: PlacePaperOrderInput
): { orderId: number; status: string; executedPriceUsd: number; feeUsd: number; slippageBps: number; message: string } {
  const now = new Date().toISOString();
  const venue = getActiveExchangeVenue(db);
  const feeBps = venue.takerFeeBps || PAPER_TAKER_FEE_BPS;
  const minEntryUsd = venue.minOrderUsd || PAPER_MIN_ENTRY_USD;
  const quotedHalfSpread = input.halfSpreadBps ?? venue.defaultHalfSpreadBps ?? PAPER_DEFAULT_HALF_SPREAD_BPS;
  const halfSpreadBps = Number.isFinite(quotedHalfSpread) && quotedHalfSpread >= 0 ? quotedHalfSpread : PAPER_DEFAULT_HALF_SPREAD_BPS;

  const isOpening = input.side === "BUY" || input.side === "SHORT";
  if (input.side === "SHORT" && !venue.allowShort) {
    throw new Error(`[Place ${venue.shortLabel}] SHORT interdit sur un compte Spot réel UE (achat/vente uniquement).`);
  }
  if(input.precomputedStopSlippageBps!==undefined&&(isOpening||!input.closeAll||input.orderType!=="MARKET"||!Number.isFinite(input.precomputedStopSlippageBps)||input.precomputedStopSlippageBps<0||input.precomputedStopSlippageBps>1000)) throw new Error("Friction de stop interne invalide");
  const notionalUsd = input.notionalUsd ?? 0;
  if (!input.closeAll && (!Number.isFinite(notionalUsd) || notionalUsd <= 0)) {
    throw new Error("Saisis un montant d’ordre simulé positif.");
  }
  if (isOpening && notionalUsd < minEntryUsd) {
    throw new Error(`Montant minimum d’ouverture simulée (${venue.shortLabel}) : ${minEntryUsd} $.`);
  }
  if (!Number.isFinite(input.currentPriceUsd) || input.currentPriceUsd <= 0) {
    throw new Error("Prix de marché indisponible : synchronise d'abord cette crypto.");
  }

  return withCryptoTransaction(db, () => {
    const existing = db
      .prepare("SELECT id, status, executed_price_usd, fee_usd, slippage_bps FROM paper_orders WHERE client_request_id = ?")
      .get(input.clientRequestId) as
      | { id: number; status: string; executed_price_usd: number; fee_usd: number; slippage_bps: number }
      | undefined;
    if (existing) {
      return {
        orderId: existing.id,
        status: existing.status,
        executedPriceUsd: existing.executed_price_usd ?? input.currentPriceUsd,
        feeUsd: existing.fee_usd,
        slippageBps: existing.slippage_bps,
        message: "Ordre déjà enregistré (idempotent).",
      };
    }

    const proj = getPaperPortfolioProjection(db, { persistHwm: true });
    let refPrice = input.currentPriceUsd;
    if (input.orderType === "LIMIT") {
      if (!input.limitPriceUsd || !Number.isFinite(input.limitPriceUsd) || input.limitPriceUsd <= 0) {
        throw new Error("Prix limite valide requis pour un ordre LIMIT.");
      }
      const isBuySide = input.side === "BUY" || input.side === "COVER";
      if (isBuySide && input.limitPriceUsd < input.currentPriceUsd) {
        throw new Error(
          `Ordre LIMIT ${input.side} non exécutable immédiatement : limite (${input.limitPriceUsd} $) < prix marché (${input.currentPriceUsd} $).`
        );
      }
      if (!isBuySide && input.limitPriceUsd > input.currentPriceUsd) {
        throw new Error(
          `Ordre LIMIT ${input.side} non exécutable immédiatement : limite (${input.limitPriceUsd} $) > prix marché (${input.currentPriceUsd} $).`
        );
      }
      // Marketable limit executes at current market price (never better than market)
      refPrice = input.currentPriceUsd;
    }

    const curPos = isOpening ? undefined : db
      .prepare("SELECT qty_atomic, cost_basis_micro, avg_entry_price_usd, direction FROM paper_positions WHERE asset_key = ?")
      .get(input.assetKey) as
      | { qty_atomic: string; cost_basis_micro: number; avg_entry_price_usd: number; direction?: string }
      | undefined;
    const heldAtomic = BigInt(curPos?.qty_atomic ?? "0");
    if (!isOpening && heldAtomic <= 0n) {
      throw new Error(`Aucune position simulée sur ${input.symbol} à clôturer (Spot-only, 0 short nu).`);
    }

    const slippageBps = input.precomputedStopSlippageBps ?? computeRealisticSlippageBps({
      halfSpreadBps,
      dailyVol: input.dailyVol ?? 0.04,
      notionalUsd: input.closeAll ? atomicToFloat(heldAtomic.toString()) * refPrice : notionalUsd,
      advUsd: input.advUsd ?? 5_000_000,
    });

    // Anti-ruin verrous on opening entries (BUY = Long, SHORT = Collateralized 1x Short)
    const isConvex = input.riskProfile === "CONVEXITY";
    const maxWeightPct = isConvex ? 45.0 : 5.0;
    const maxRiskPct = isConvex ? 3.5 : 1.0;

    if (isOpening) {
      if (proj.drawdownPauseActive && !isConvex && !input.bypassAntiRuinCap) {
        throw new Error(
          `PAUSE ANTI-RUINE ACTIVE : le portefeuille virtuel est à ${proj.drawdownFromInitialPct} % (seuil -15 %). Nouvelles entrées bloquées.`
        );
      }
      if (isConvex && proj.drawdownFromInitialPct <= -35.0 && !input.bypassAntiRuinCap) {
        throw new Error(
          `PAUSE CONVEXITÉ ACTIVE : drawdown HWM à ${proj.drawdownFromInitialPct} % (seuil -35 %).`
        );
      }
      if (notionalUsd > proj.cashUsd) {
        throw new Error(`Cash virtuel insuffisant (${proj.cashUsd.toFixed(2)} $ disponibles).`);
      }

      const existingPos = proj.positions.find((p) => p.assetKey === input.assetKey);
      const postWeightPct = ((existingPos?.marketValueUsd ?? 0) + notionalUsd) / Math.max(1, proj.totalEquityUsd) * 100;
      if (postWeightPct > maxWeightPct + 1e-9 && !input.bypassAntiRuinCap) {
        throw new Error(
          `VERROU ANTI-RUINE (max ${maxWeightPct} % NAV / actif) : cette position porterait ${input.symbol} à ${postWeightPct.toFixed(1)} % du portefeuille (max ${(
            (proj.totalEquityUsd * maxWeightPct) /
            100
          ).toFixed(0)} $).`
        );
      }

      if (!input.bypassAntiRuinCap) {
        const hasSl =
          input.side === "BUY"
            ? Boolean(input.stopLossUsd && input.stopLossUsd > 0 && input.stopLossUsd < refPrice)
            : Boolean(input.stopLossUsd && input.stopLossUsd > refPrice);
        const riskFrac = hasSl
          ? Math.abs(refPrice - input.stopLossUsd!) / refPrice
          : Math.max(0.25, (input.dailyVol ?? 0.04) * 5);
        const roundTripCostFrac = 2 * (feeBps + slippageBps) / 10_000;
        const maxLossUsd = notionalUsd * (riskFrac + roundTripCostFrac);
        const maxLossPct = (maxLossUsd / Math.max(1, proj.totalEquityUsd)) * 100;
        if (maxLossPct > maxRiskPct + 1e-9) {
          throw new Error(
            hasSl
              ? `VERROU RISQUE/TRADE (max ${maxRiskPct} % NAV) : avec ce Stop-Loss (${input.stopLossUsd} $), la perte estimée, frais et glissement inclus, serait de ${maxLossPct.toFixed(2)} % (${maxLossUsd.toFixed(2)} $).`
              : `VERROU RISQUE/TRADE (max ${maxRiskPct} % NAV) : sans Stop-Loss, le risque extrême estimé (${(riskFrac * 100).toFixed(0)} %) atteint ${maxLossPct.toFixed(2)} % de la NAV. Définis un Stop-Loss ou réduis la taille.`
          );
        }
      }
    }

    const execPrice =
      input.side === "BUY" || input.side === "COVER"
        ? refPrice * (1 + slippageBps / 10_000)
        : refPrice * (1 - slippageBps / 10_000);

    if (input.orderType === "LIMIT") {
      const isBuySide = input.side === "BUY" || input.side === "COVER";
      const violatesLimit = isBuySide ? execPrice > input.limitPriceUsd! : execPrice < input.limitPriceUsd!;
      if (violatesLimit) {
        throw new Error(`Ordre LIMIT ${input.side} non exécutable après spread et glissement : prix ${execPrice} $, limite ${input.limitPriceUsd} $.`);
      }
    }

    if (input.side === "BUY" || input.side === "SHORT") {
      const direction: "LONG" | "SHORT" = input.side === "SHORT" ? "SHORT" : "LONG";
      const feeUsd = notionalUsd * (feeBps / 10_000);
      const feeMicro = usdToMicro(feeUsd);
      const totalSpendMicro = usdToMicro(notionalUsd);
      const assetCostMicro = totalSpendMicro - feeMicro;
      if (assetCostMicro <= 0) throw new Error("Montant trop faible après frais.");

      const qtyOpened = microToUsd(assetCostMicro) / execPrice;
      const qtyAtomicStr = floatToAtomic(qtyOpened);

      const entryRes = db
        .prepare(
          `INSERT INTO paper_ledger_entries (client_request_id, entry_type, executed_at, description, created_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(
          input.clientRequestId,
          direction === "SHORT" ? "PAPER_SHORT" : "PAPER_BUY",
          now,
          `[SIMULATION] ${direction === "SHORT" ? "Short 1x" : "Achat Long"} ${qtyOpened.toFixed(6)} ${input.symbol} @ ${execPrice.toPrecision(6)} $`,
          now
        );
      const entryId = Number(entryRes.lastInsertRowid);
      const insPost = db.prepare(
        `INSERT INTO paper_postings (entry_id, account_code, debit_micro, credit_micro, asset_key, qty_atomic_delta, unit_price_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      insPost.run(entryId, "PAPER_CRYPTO_ASSETS", assetCostMicro, 0, input.assetKey, qtyAtomicStr, execPrice);
      if (feeMicro > 0) {
        insPost.run(entryId, "PAPER_TRADING_FEES", feeMicro, 0, input.assetKey, "0", 0);
      }
      insPost.run(entryId, "PAPER_CASH_USD", 0, totalSpendMicro, null, "0", 0);

      const curPos = db
        .prepare("SELECT qty_atomic, cost_basis_micro, direction FROM paper_positions WHERE asset_key = ?")
        .get(input.assetKey) as { qty_atomic: string; cost_basis_micro: number; direction?: string } | undefined;
      if (curPos && BigInt(curPos.qty_atomic) > 0n && curPos.direction && curPos.direction !== direction) {
        throw new Error(`Ferme d'abord la position ${curPos.direction} existante sur ${input.symbol}.`);
      }
      const newAtomic = (BigInt(curPos?.qty_atomic ?? "0") + BigInt(qtyAtomicStr)).toString();
      const newCostMicro = (curPos?.cost_basis_micro ?? 0) + assetCostMicro;
      const newQtyFloat = atomicToFloat(newAtomic);
      const newAvgPrice = newQtyFloat > 0 ? microToUsd(newCostMicro) / newQtyFloat : execPrice;

      const hadOpenPos = Boolean(curPos && BigInt(curPos.qty_atomic) > 0n);
      const nextSl = hadOpenPos ? (input.stopLossUsd ?? null) : (input.stopLossUsd ?? null);
      const nextTp = hadOpenPos ? (input.takeProfitUsd ?? null) : (input.takeProfitUsd ?? null);
      db.prepare(
        `INSERT INTO paper_positions (asset_key, symbol, direction, qty_atomic, avg_entry_price_usd, cost_basis_micro, stop_loss_usd, take_profit_usd, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(asset_key) DO UPDATE SET
           direction = excluded.direction,
           qty_atomic = excluded.qty_atomic,
           avg_entry_price_usd = excluded.avg_entry_price_usd,
           cost_basis_micro = excluded.cost_basis_micro,
           stop_loss_usd = CASE WHEN ? = 1 THEN COALESCE(excluded.stop_loss_usd, paper_positions.stop_loss_usd) ELSE excluded.stop_loss_usd END,
           take_profit_usd = CASE WHEN ? = 1 THEN COALESCE(excluded.take_profit_usd, paper_positions.take_profit_usd) ELSE excluded.take_profit_usd END,
           updated_at = excluded.updated_at`
      ).run(
        input.assetKey,
        input.symbol,
        direction,
        newAtomic,
        newAvgPrice,
        newCostMicro,
        nextSl,
        nextTp,
        now,
        hadOpenPos ? 1 : 0,
        hadOpenPos ? 1 : 0
      );

      const ordRes = db
        .prepare(
          `INSERT INTO paper_orders
           (client_request_id, asset_key, symbol, side, order_type, status, requested_notional_usd,
            limit_price_usd, stop_loss_usd, take_profit_usd, executed_price_usd, filled_qty_atomic,
            fee_usd, slippage_bps, regime_at_entry, emotional_tag, rationale, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'FILLED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.clientRequestId,
          input.assetKey,
          input.symbol,
          input.side,
          input.orderType,
          input.notionalUsd,
          input.limitPriceUsd ?? null,
          input.stopLossUsd ?? null,
          input.takeProfitUsd ?? null,
          execPrice,
          qtyAtomicStr,
          feeUsd,
          slippageBps,
          input.regime ?? null,
          input.emotionalTag ?? "CALME",
          input.rationale ?? null,
          now,
          now
        );

      return {
        orderId: Number(ordRes.lastInsertRowid),
        status: "FILLED",
        executedPriceUsd: Number(execPrice.toPrecision(6)),
        feeUsd: Number(feeUsd.toFixed(4)),
        slippageBps: Number(slippageBps.toFixed(2)),
        message: `[SIMULATION] ${direction === "SHORT" ? "SHORT 1×" : "LONG"} de ${qtyOpened.toFixed(6)} ${input.symbol} exécuté @ ${execPrice.toPrecision(6)} $.`,
      };
    }

    if (!curPos) throw new Error(`Aucune position simulée sur ${input.symbol} à clôturer.`);
    const posDir: "LONG" | "SHORT" = curPos.direction === "SHORT" ? "SHORT" : "LONG";
    const heldFloat = atomicToFloat(curPos.qty_atomic);
    const maxGrossUsd =
      posDir === "SHORT"
        ? Math.max(0.01, microToUsd(curPos.cost_basis_micro) + (curPos.avg_entry_price_usd - execPrice) * heldFloat)
        : heldFloat * execPrice;
    const requestedGross = input.closeAll ? maxGrossUsd : Math.min(notionalUsd, maxGrossUsd);
    const sellRatio = Math.min(1, requestedGross / Math.max(1e-9, maxGrossUsd));
    const sellAtomic = sellRatio >= 0.999 ? heldAtomic : BigInt(floatToAtomic(heldFloat * sellRatio));
    const clampedSellAtomic = sellAtomic > heldAtomic ? heldAtomic : sellAtomic;
    if (clampedSellAtomic <= 0n) throw new Error("Montant trop faible pour clôturer une quantité simulée.");
    const sellFloat = atomicToFloat(clampedSellAtomic.toString());

    const costRemovedMicro =
      clampedSellAtomic === heldAtomic
        ? curPos.cost_basis_micro
        : Math.round(curPos.cost_basis_micro * (Number(clampedSellAtomic) / Number(heldAtomic)));

    const grossProceedsMicro =
      posDir === "SHORT"
        ? Math.max(0, costRemovedMicro + usdToMicro((curPos.avg_entry_price_usd - execPrice) * sellFloat))
        : usdToMicro(sellFloat * execPrice);
    const sellFeeMicro = Math.min(grossProceedsMicro, usdToMicro(sellFloat * execPrice * (feeBps / 10_000)));
    const netProceedsMicro = grossProceedsMicro - sellFeeMicro;
    const realizedPnlMicro = grossProceedsMicro - costRemovedMicro;

    const entryRes = db
      .prepare(
        `INSERT INTO paper_ledger_entries (client_request_id, entry_type, executed_at, description, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        input.clientRequestId,
        posDir === "SHORT" ? "PAPER_COVER" : "PAPER_SELL",
        now,
        `[SIMULATION] ${posDir === "SHORT" ? "Clôture Short" : "Vente Long"} ${sellFloat.toFixed(6)} ${input.symbol} @ ${execPrice.toPrecision(6)} $`,
        now
      );
    const entryId = Number(entryRes.lastInsertRowid);
    const insPost = db.prepare(
      `INSERT INTO paper_postings (entry_id, account_code, debit_micro, credit_micro, asset_key, qty_atomic_delta, unit_price_usd)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );

    if (netProceedsMicro > 0) {
      insPost.run(entryId, "PAPER_CASH_USD", netProceedsMicro, 0, null, "0", 0);
    }
    if (sellFeeMicro > 0) {
      insPost.run(entryId, "PAPER_TRADING_FEES", sellFeeMicro, 0, input.assetKey, "0", 0);
    }
    if (costRemovedMicro > 0) {
      insPost.run(
        entryId,
        "PAPER_CRYPTO_ASSETS",
        0,
        costRemovedMicro,
        input.assetKey,
        (-clampedSellAtomic).toString(),
        execPrice
      );
    }
    if (realizedPnlMicro > 0) {
      insPost.run(entryId, "PAPER_REALIZED_PNL", 0, realizedPnlMicro, input.assetKey, "0", 0);
    } else if (realizedPnlMicro < 0) {
      insPost.run(entryId, "PAPER_REALIZED_PNL", Math.abs(realizedPnlMicro), 0, input.assetKey, "0", 0);
    }

    const remAtomic = heldAtomic - clampedSellAtomic;
    const remCostMicro = Math.max(0, curPos.cost_basis_micro - costRemovedMicro);
    if (remAtomic === 0n) {
      db.prepare(
        `UPDATE paper_positions
         SET qty_atomic = '0', cost_basis_micro = 0, stop_loss_usd = NULL, take_profit_usd = NULL, updated_at = ?
         WHERE asset_key = ?`
      ).run(now, input.assetKey);
    } else {
      db.prepare(
        `UPDATE paper_positions
         SET qty_atomic = ?, cost_basis_micro = ?, updated_at = ?
         WHERE asset_key = ?`
      ).run(remAtomic.toString(), remCostMicro, now, input.assetKey);
    }

    const ordRes = db
      .prepare(
        `INSERT INTO paper_orders
         (client_request_id, asset_key, symbol, side, order_type, status, requested_notional_usd,
          limit_price_usd, executed_price_usd, filled_qty_atomic, fee_usd, slippage_bps,
          regime_at_entry, emotional_tag, rationale, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'FILLED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.clientRequestId,
        input.assetKey,
        input.symbol,
        posDir === "SHORT" ? "COVER" : "SELL",
        input.orderType,
        Math.max(0.01, requestedGross),
        input.limitPriceUsd ?? null,
        execPrice,
        clampedSellAtomic.toString(),
        microToUsd(sellFeeMicro),
        slippageBps,
        input.regime ?? null,
        input.emotionalTag ?? "CALME",
        input.rationale ?? null,
        now,
        now
      );

    return {
      orderId: Number(ordRes.lastInsertRowid),
      status: "FILLED",
      executedPriceUsd: Number(execPrice.toPrecision(6)),
      feeUsd: Number(microToUsd(sellFeeMicro).toFixed(4)),
      slippageBps: Number(slippageBps.toFixed(2)),
      message: `[SIMULATION] ${posDir === "SHORT" ? "Clôture SHORT" : "Vente LONG"} de ${sellFloat.toFixed(6)} ${input.symbol} @ ${execPrice.toPrecision(6)} $ (PnL réalisé : ${microToUsd(
        realizedPnlMicro
      ).toFixed(2)} $).`,
    };
  });
}

export function resetPaperPortfolio(db: Database.Database, virtualCapitalUsd = 100): void {
  const cap = Math.max(50, Math.min(1_000_000, virtualCapitalUsd));
  const now = new Date().toISOString();
  withCryptoTransaction(db, () => {
    archivePaperSession(db, now);
    db.prepare("DELETE FROM paper_postings").run();
    db.prepare("DELETE FROM paper_ledger_entries").run();
    db.prepare("DELETE FROM paper_orders").run();
    db.prepare("DELETE FROM paper_positions").run();
    try {
      db.prepare("DELETE FROM paper_equity_history").run();
      db.prepare("DELETE FROM paper_autopilot_logs").run();
    } catch {
      // tables may not exist in older minimal test DBs
    }
    db.prepare(
      `INSERT INTO crypto_config (key, value, updated_at) VALUES ('paper_hwm_usd', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(cap.toFixed(2), now);

    const seedMicro = usdToMicro(cap);
    const entryRes = db
      .prepare(
        `INSERT INTO paper_ledger_entries (client_request_id, entry_type, executed_at, description, created_at)
         VALUES (?, 'PAPER_RESET', ?, ?, ?)`
      )
      .run(`RESET_${Date.now()}`, now, `Réinitialisation capital virtuel (${cap} $)`, now);
    const entryId = Number(entryRes.lastInsertRowid);
    const insPost = db.prepare(
      `INSERT INTO paper_postings (entry_id, account_code, debit_micro, credit_micro, asset_key, qty_atomic_delta, unit_price_usd)
       VALUES (?, ?, ?, ?, NULL, '0', 0)`
    );
    insPost.run(entryId, "PAPER_CASH_USD", seedMicro, 0);
    insPost.run(entryId, "PAPER_VIRTUAL_EQUITY", 0, seedMicro);
  });
}
