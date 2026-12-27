/**
 * OKX Europe Live Orderbook VWAP & Cost-and-Liquidity Admission Guard.
 * Walks the real OKX EEA Spot orderbook (no double-counting of spread + impact):
 *   C_roundtrip = 1 - (P_sell_VWAP * (1 - f_s)) / (P_buy_VWAP * (1 + f_b))
 */
export interface OkxBookLevel {
  price: number;
  size: number;
}

export interface OkxOrderbookSnapshot {
  instId: string;
  bids: OkxBookLevel[];
  asks: OkxBookLevel[];
  tsMs: number;
}

export interface OkxCostAdmissionResult {
  allowed: boolean;
  buyVwap: number;
  sellVwap: number;
  spreadBps: number;
  roundTripCostPct: number;
  minRequiredStopDistPct: number;
  reason?: string;
}

const MAX_OKX_ROUND_TRIP_COST_PCT = 0.85;
const MIN_STOP_TO_COST_RATIO = 4.0;
const MAX_BOOK_AGE_MS = 60_000;

export function computeBookWalkVwap(levels: OkxBookLevel[], targetNotionalUsd: number): number | null {
  if (!levels.length || !Number.isFinite(targetNotionalUsd) || targetNotionalUsd <= 0) return null;
  let remainingUsd = targetNotionalUsd;
  let totalQty = 0;
  for (const lvl of levels) {
    if (!Number.isFinite(lvl.price) || lvl.price <= 0 || !Number.isFinite(lvl.size) || lvl.size <= 0) continue;
    const levelUsd = lvl.price * lvl.size;
    const takeUsd = Math.min(remainingUsd, levelUsd);
    totalQty += takeUsd / lvl.price;
    remainingUsd -= takeUsd;
    if (remainingUsd <= 1e-9) break;
  }
  if (remainingUsd > 1e-6 || totalQty <= 0) return null;
  return targetNotionalUsd / totalQty;
}

export function evaluateOkxCostAdmission(params: {
  book: OkxOrderbookSnapshot | null;
  notionalUsd: number;
  stopDistPct: number;
  buyFeeBps: number;
  sellFeeBps: number;
  nowMs?: number;
}): OkxCostAdmissionResult {
  const { book, notionalUsd, stopDistPct, buyFeeBps, sellFeeBps, nowMs = Date.now() } = params;
  const fail = (reason: string, partial?: Partial<OkxCostAdmissionResult>): OkxCostAdmissionResult => ({
    allowed: false,
    buyVwap: partial?.buyVwap ?? 0,
    sellVwap: partial?.sellVwap ?? 0,
    spreadBps: partial?.spreadBps ?? 999,
    roundTripCostPct: partial?.roundTripCostPct ?? 99,
    minRequiredStopDistPct: partial?.minRequiredStopDistPct ?? 0,
    reason,
  });

  if (!book || !book.bids.length || !book.asks.length) {
    return fail("[OKX Carnet] Carnet d'ordres OKX Europe indisponible ou vide (fail-closed).");
  }
  if (Number.isFinite(book.tsMs) && book.tsMs > 0 && nowMs - book.tsMs > MAX_BOOK_AGE_MS) {
    return fail(`[OKX Carnet] Carnet ${book.instId} obsolète (> 60 s).`);
  }
  const bestBid = book.bids[0].price;
  const bestAsk = book.asks[0].price;
  if (bestBid <= 0 || bestAsk <= 0 || bestAsk < bestBid) {
    return fail(`[OKX Carnet] Cotation bid/ask invalide sur ${book.instId}.`);
  }
  const mid = (bestBid + bestAsk) / 2;
  const spreadBps = Number((((bestAsk - bestBid) / mid) * 10_000).toFixed(2));
  const buyVwap = computeBookWalkVwap(book.asks, notionalUsd);
  const sellVwap = computeBookWalkVwap(book.bids, notionalUsd);
  if (!buyVwap || !sellVwap) {
    return fail(`[OKX Liquidité] Profondeur insuffisante sur ${book.instId} pour ${notionalUsd.toFixed(2)} $.`, { spreadBps });
  }

  const fb = buyFeeBps / 10_000;
  const fs = sellFeeBps / 10_000;
  const roundTripFrac = 1 - (sellVwap * (1 - fs)) / (buyVwap * (1 + fb));
  const roundTripCostPct = Number((Math.max(0, roundTripFrac) * 100).toFixed(3));
  const minRequiredStopDistPct = Number((roundTripCostPct * MIN_STOP_TO_COST_RATIO).toFixed(2));

  if (roundTripCostPct > MAX_OKX_ROUND_TRIP_COST_PCT) {
    return fail(
      `[Coût OKX ${book.instId}] Coût tout-compris VWAP ${roundTripCostPct.toFixed(2)} % > ${MAX_OKX_ROUND_TRIP_COST_PCT} % (frais+spread+profondeur).`,
      { buyVwap, sellVwap, spreadBps, roundTripCostPct, minRequiredStopDistPct }
    );
  }
  if (Number.isFinite(stopDistPct) && stopDistPct > 0 && stopDistPct < minRequiredStopDistPct) {
    return fail(
      `[Ratio Coût/Stop OKX ${book.instId}] Stop ${stopDistPct.toFixed(2)} % trop court face au coût AR ${roundTripCostPct.toFixed(2)} % (min 4× = ${minRequiredStopDistPct.toFixed(2)} %).`,
      { buyVwap, sellVwap, spreadBps, roundTripCostPct, minRequiredStopDistPct }
    );
  }
  return { allowed: true, buyVwap, sellVwap, spreadBps, roundTripCostPct, minRequiredStopDistPct };
}

export async function fetchOkxSpotOrderbook(
  instId: string,
  fetchImpl: typeof fetch = fetch
): Promise<OkxOrderbookSnapshot | null> {
  try {
    const res = await fetchImpl(`https://eea.okx.com/api/v5/market/books?instId=${encodeURIComponent(instId)}&sz=20`, {
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      data?: Array<{ bids?: string[][]; asks?: string[][]; ts?: string }>;
    };
    const row = json.data?.[0];
    if (!row?.bids?.length || !row?.asks?.length) return null;
    const parse = (arr: string[][]): OkxBookLevel[] =>
      arr.map((r) => ({ price: Number(r[0]), size: Number(r[1]) })).filter((l) => l.price > 0 && l.size > 0);
    return { instId, bids: parse(row.bids), asks: parse(row.asks), tsMs: Number(row.ts ?? Date.now()) };
  } catch {
    return null;
  }
}
