/**
 * OKX Europe (MiCA EEA) Live Spot USDC Instrument Catalog & Anti-Dust Validator.
 * Uses the free public endpoint https://eea.okx.com/api/v5/public/instruments?instType=SPOT (0 API key).
 */
export interface OkxSpotInstrument {
  instId: string;
  baseCcy: string;
  quoteCcy: "USDC";
  minSz: number;
  lotSz: number;
  tickSz: number;
  makerFeeBps: number;
  takerFeeBps: number;
  ruleType: string;
  fetchedAt: string;
}

export interface AntiDustCheckResult {
  ok: boolean;
  filledQty: number;
  sellableQty: number;
  roundedStopUsd: number;
  estimatedExitNotionalAtStopUsd: number;
  reason?: string;
}

const OKX_EEA_INSTRUMENTS_URL = "https://eea.okx.com/api/v5/public/instruments?instType=SPOT";
const CACHE_TTL_MS = 60 * 60_000;
const MIN_SELL_NOTIONAL_AT_STOP_USD = 1.0;

let cachedMap: { byBase: Map<string, OkxSpotInstrument>; fetchedAtMs: number; fetchedAt: string } | null = null;

export function clearOkxInstrumentCache(): void {
  cachedMap = null;
}

export function roundDownToStep(value: number, step: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (!Number.isFinite(step) || step <= 0) return value;
  const decimals = Math.max(0, Math.min(10, Math.ceil(-Math.log10(step))));
  const scaled = Math.floor((value + 1e-12) / step) * step;
  return Number(scaled.toFixed(decimals));
}

export function roundPriceToTick(price: number, tickSz: number): number {
  return roundDownToStep(price, tickSz);
}

/**
 * Codex Anti-Dust Formula:
 * q_exit = lotSz * floor((q_filled - fee_base) / lotSz) >= minSz
 * Also checks that q_exit * stopPriceUsd stays safely sellable at the stop level.
 */
export function checkOkxAntiDust(params: {
  notionalUsd: number;
  buyPriceUsd: number;
  stopPriceUsd: number;
  inst: OkxSpotInstrument;
  takerFeeBps?: number;
}): AntiDustCheckResult {
  const { notionalUsd, buyPriceUsd, stopPriceUsd, inst } = params;
  const feeRate = (params.takerFeeBps ?? inst.takerFeeBps) / 10_000;
  if (!Number.isFinite(notionalUsd) || notionalUsd <= 0 || !Number.isFinite(buyPriceUsd) || buyPriceUsd <= 0) {
    return { ok: false, filledQty: 0, sellableQty: 0, roundedStopUsd: 0, estimatedExitNotionalAtStopUsd: 0, reason: "Paramètres d'ordre invalides." };
  }
  const rawQty = notionalUsd / buyPriceUsd;
  const filledQty = roundDownToStep(rawQty, inst.lotSz);
  if (filledQty < inst.minSz) {
    return {
      ok: false, filledQty, sellableQty: 0, roundedStopUsd: roundPriceToTick(stopPriceUsd, inst.tickSz),
      estimatedExitNotionalAtStopUsd: 0,
      reason: `[OKX ${inst.instId}] Quantité ${filledQty} < minSz (${inst.minSz}) pour ${notionalUsd.toFixed(2)} $.`,
    };
  }
  const feeBase = filledQty * feeRate;
  const sellableQty = roundDownToStep(Math.max(0, filledQty - feeBase), inst.lotSz);
  const roundedStopUsd = roundPriceToTick(stopPriceUsd, inst.tickSz);
  const exitAtStop = Number((sellableQty * (roundedStopUsd > 0 ? roundedStopUsd : stopPriceUsd)).toFixed(4));
  if (sellableQty < inst.minSz) {
    return {
      ok: false, filledQty, sellableQty, roundedStopUsd, estimatedExitNotionalAtStopUsd: exitAtStop,
      reason: `[Anti-Poussière OKX ${inst.instId}] Après frais achat, quantité revendable (${sellableQty}) < minSz (${inst.minSz}).`,
    };
  }
  if (exitAtStop < MIN_SELL_NOTIONAL_AT_STOP_USD) {
    return {
      ok: false, filledQty, sellableQty, roundedStopUsd, estimatedExitNotionalAtStopUsd: exitAtStop,
      reason: `[Anti-Poussière OKX ${inst.instId}] Valeur au stop (${exitAtStop.toFixed(2)} $) trop faible pour revente propre.`,
    };
  }
  return { ok: true, filledQty, sellableQty, roundedStopUsd, estimatedExitNotionalAtStopUsd: exitAtStop };
}

export async function fetchOkxSpotUsdcCatalog(
  fetchImpl: typeof fetch = fetch,
  nowMs = Date.now()
): Promise<{ byBase: Map<string, OkxSpotInstrument>; fetchedAt: string } | null> {
  if (cachedMap && nowMs - cachedMap.fetchedAtMs < CACHE_TTL_MS) {
    return { byBase: cachedMap.byBase, fetchedAt: cachedMap.fetchedAt };
  }
  try {
    const res = await fetchImpl(OKX_EEA_INSTRUMENTS_URL, { signal: AbortSignal.timeout(4_500) });
    if (!res.ok) return cachedMap ? { byBase: cachedMap.byBase, fetchedAt: cachedMap.fetchedAt } : null;
    const json = (await res.json()) as {
      data?: Array<{
        instId?: string; baseCcy?: string; quoteCcy?: string; state?: string;
        minSz?: string; lotSz?: string; tickSz?: string; ruleType?: string;
      }>;
    };
    const fetchedAt = new Date(nowMs).toISOString();
    const byBase = new Map<string, OkxSpotInstrument>();
    for (const row of json.data ?? []) {
      if (row.state !== "live" || row.quoteCcy !== "USDC" || !row.baseCcy || !row.instId) continue;
      const minSz = Number(row.minSz);
      const lotSz = Number(row.lotSz);
      const tickSz = Number(row.tickSz);
      if (!Number.isFinite(minSz) || !Number.isFinite(lotSz) || !Number.isFinite(tickSz) || minSz <= 0 || lotSz <= 0) continue;
      const base = row.baseCcy.toUpperCase();
      byBase.set(base, {
        instId: row.instId.toUpperCase(),
        baseCcy: base,
        quoteCcy: "USDC",
        minSz,
        lotSz,
        tickSz,
        makerFeeBps: 10,
        takerFeeBps: 20,
        ruleType: row.ruleType ?? "normal",
        fetchedAt,
      });
    }
    if (byBase.size > 0) {
      cachedMap = { byBase, fetchedAtMs: nowMs, fetchedAt };
      return { byBase, fetchedAt };
    }
  } catch { /* fail-closed if no cache */ }
  return cachedMap ? { byBase: cachedMap.byBase, fetchedAt: cachedMap.fetchedAt } : null;
}
