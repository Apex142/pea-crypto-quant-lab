import Database from "better-sqlite3";

export function getSimulationStart(db: Database.Database): string {
  const row = db.prepare(`SELECT MAX(created_at) AS since_at FROM paper_ledger_entries
    WHERE entry_type IN ('INITIAL_VIRTUAL_SEED', 'PAPER_RESET')`).get() as { since_at: string | null };
  return row.since_at ?? "1970-01-01T00:00:00.000Z";
}

/** Uses the full retained equity history for drawdown and calendar buckets for return ratios.
 * A missing bucket never becomes a synthetic zero return or a multi-hour 15-minute return.
 */
export function computeEquityMetrics(db: Database.Database, sinceAt: string, initial: number, current: number) {
  const rows = db.prepare(`SELECT recorded_at, total_equity_usd AS eq FROM paper_equity_history
    WHERE recorded_at >= ? ORDER BY recorded_at, id`).all(sinceAt) as Array<{ recorded_at: string; eq: number }>;
  const intervalMs = 15 * 60_000;
  const buckets = new Map<number, number>();
  let peak = initial;
  let maxDd = 0;
  let priorTs: number | null = null;
  let maxGap = 0;
  for (const row of rows) {
    const ts = Date.parse(row.recorded_at);
    if (!Number.isFinite(ts) || !Number.isFinite(row.eq) || row.eq < 0) continue;
    peak = Math.max(peak, row.eq);
    if (peak > 0) maxDd = Math.min(maxDd, (row.eq / peak - 1) * 100);
    if (priorTs !== null) maxGap = Math.max(maxGap, ts - priorTs);
    priorTs = ts;
    buckets.set(Math.floor(ts / intervalMs), row.eq);
  }
  if (peak > 0) maxDd = Math.min(maxDd, (current / peak - 1) * 100);
  const sampled = [...buckets.entries()];
  const rets: number[] = [];
  let missingReturnPeriods = 0;
  for (let i = 1; i < sampled.length; i++) {
    const [bucket, eq] = sampled[i];
    const [prevBucket, prevEq] = sampled[i - 1];
    if (bucket - prevBucket > 1) { missingReturnPeriods += bucket - prevBucket - 1; continue; }
    if (prevEq > 0) rets.push(eq / prevEq - 1);
  }
  let sharpeProxy: number | null = null;
  let sortinoProxy: number | null = null;
  if (rets.length >= 6) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const std = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
    const downside = Math.sqrt(rets.reduce((a, r) => a + Math.min(0, r) ** 2, 0) / rets.length);
    if (std > 1e-9) sharpeProxy = Number((mean / std).toFixed(3));
    if (downside > 1e-9) sortinoProxy = Number((mean / downside).toFixed(3));
  }
  return { observations: rows.length, maxDrawdownPct: Number(maxDd.toFixed(2)), sharpeProxy, sortinoProxy,
    returnPeriods: rets.length, returnPeriodMinutes: 15, missingReturnPeriods,
    maxObservationGapMinutes: Number((maxGap / 60_000).toFixed(1)) };
}
