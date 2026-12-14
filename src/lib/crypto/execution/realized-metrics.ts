import Database from "better-sqlite3";

interface FilledLedgerOrder {
  asset_key: string;
  side: string;
  filled_qty_atomic: string;
  entry_id: number | null;
  fee_micro: number;
  pnl_micro: number;
}

/** Read-only reconstruction of complete position lifecycles, including all actual fees.
 * Partial exits allocate entry fees proportionally; an open remainder is not a closed trade.
 * No price forecast or unexecuted ML intention contributes to realized performance.
 */
export function computeRealizedTradeMetrics(db: Database.Database, sinceAt: string) {
  const rows = db.prepare(`
    SELECT o.asset_key, o.side, o.filled_qty_atomic, e.id AS entry_id,
      COALESCE(SUM(CASE WHEN p.account_code = 'PAPER_TRADING_FEES'
        THEN p.debit_micro - p.credit_micro ELSE 0 END), 0) AS fee_micro,
      COALESCE(SUM(CASE WHEN p.account_code = 'PAPER_REALIZED_PNL'
        THEN p.credit_micro - p.debit_micro ELSE 0 END), 0) AS pnl_micro
    FROM paper_orders o
    LEFT JOIN paper_ledger_entries e ON e.client_request_id = o.client_request_id
    LEFT JOIN paper_postings p ON p.entry_id = e.id
    WHERE o.status = 'FILLED' AND o.created_at >= ?
    GROUP BY o.id ORDER BY o.created_at, o.id
  `).all(sinceAt) as FilledLedgerOrder[];
  const open = new Map<string, { qty: bigint; entryFees: bigint; net: bigint }>();
  const closed: bigint[] = [];
  let unmatchedFills = 0;
  let realizedNet = 0n;
  for (const row of rows) {
    let qty: bigint;
    try { qty = BigInt(row.filled_qty_atomic); } catch { unmatchedFills++; continue; }
    if (row.entry_id === null || qty <= 0n) { unmatchedFills++; continue; }
    const fee = BigInt(row.fee_micro);
    const state = open.get(row.asset_key) ?? { qty: 0n, entryFees: 0n, net: 0n };
    if (row.side === "BUY" || row.side === "SHORT") {
      open.set(row.asset_key, { ...state, qty: state.qty + qty, entryFees: state.entryFees + fee });
      continue;
    }
    if (state.qty < qty || state.qty === 0n) { unmatchedFills++; continue; }
    const allocatedFee = qty === state.qty ? state.entryFees : (state.entryFees * qty) / state.qty;
    const net = BigInt(row.pnl_micro) - fee - allocatedFee;
    realizedNet += net;
    state.net += net;
    state.qty -= qty;
    state.entryFees -= allocatedFee;
    if (state.qty === 0n) { closed.push(state.net); open.delete(row.asset_key); }
    else open.set(row.asset_key, state);
  }
  const winning = closed.filter((net) => net > 0n);
  const losing = closed.filter((net) => net < 0n);
  const sum = (values: bigint[]) => Number(values.reduce((acc, value) => acc + value, 0n)) / 1e6;
  const grossWins = sum(winning);
  const grossLosses = -sum(losing);
  const complete = unmatchedFills === 0;
  return {
    totalFilledOrders: rows.length,
    closedTrades: closed.length,
    closedWins: winning.length,
    closedLosses: losing.length,
    realizedNetPnlUsd: Number(realizedNet) / 1e6,
    closedNetPnlUsd: sum(closed),
    accountingComplete: complete,
    unmatchedFills,
    winRateRealizedPct: complete && closed.length ? Number((winning.length / closed.length * 100).toFixed(1)) : null,
    // Null represents no loss denominator (or insufficient/incomplete accounting), never a fabricated cap.
    profitFactor: complete && grossLosses > 0 ? Number((grossWins / grossLosses).toFixed(3)) : null,
    profitFactorNoLosses: complete && closed.length > 0 && grossWins > 0 && grossLosses === 0,
  };
}
