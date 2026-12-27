import type Database from "better-sqlite3";
import { withCryptoTransaction } from "../../db/client";
import type { EvaluatedExperienceRow } from "./experience-repo";

const BAR_MS = 5 * 60_000;
const HORIZON_BARS = 48;
const HORIZON_MINUTES = 240;
const MAX_AGE_MS = 72 * 60 * 60_000;
const REPLAY_VERSION = "bar5m-stop-v2-4h";

type Side = "LONG" | "SHORT";
export type ReplaySetup = { stopUsd: number; costPct: number; signaled: boolean };
export type MarketReplayPlan = {
  binanceSymbol: string;
  long: ReplaySetup;
  short: ReplaySetup;
  positionSide?: Side;
  positionStopUsd?: number;
  blockReason?: string;
  longOmissionReason?: string;
  shortOmissionReason?: string;
  intendedAction: string;
};
type Bar = { open: number; high: number; low: number; close: number };
type PendingReplay = { id: number; symbol: string; created_at: string; decision_action: string; features_json: string };

function firstFullBar(createdAt: string) {
  return (Math.floor(Date.parse(createdAt) / BAR_MS) + 1) * BAR_MS;
}

function parseBars(raw: unknown, start: number, count: number): Array<Bar | undefined> {
  const bars = Array<Bar | undefined>(count).fill(undefined);
  if (!Array.isArray(raw)) return bars;
  for (const row of raw) {
    if (!Array.isArray(row)) continue;
    const ts = Number(row[0]);
    const idx = (ts - start) / BAR_MS;
    if (!Number.isInteger(idx) || idx < 0 || idx >= count || Number(row[6]) !== ts + BAR_MS - 1) continue;
    const [open, high, low, close] = row.slice(1, 5).map(Number);
    if ([open, high, low, close].every((v) => Number.isFinite(v) && v > 0) &&
      low <= Math.min(open, close) && high >= Math.max(open, close)) bars[idx] = { open, high, low, close };
  }
  return bars;
}

export function replayDirectionalSetup(bars: Bar[], side: Side, setup: ReplaySetup, continuing = false) {
  if (!bars.length) return null;
  const entry = bars[0].open;
  const long = side === "LONG";
  const stop = setup.stopUsd;
  if (!Number.isFinite(stop) || stop <= 0 || !Number.isFinite(setup.costPct) || setup.costPct < 0) return null;
  if (long ? stop >= entry : stop <= entry) return continuing ? -setup.costPct : null;
  const hit = bars.find((bar) => long ? bar.low <= stop : bar.high >= stop);
  const exit = hit ? (long ? Math.min(hit.open, stop) : Math.max(hit.open, stop)) : bars[bars.length - 1].close;
  return ((exit / entry - 1) * (long ? 100 : -100)) - setup.costPct;
}

function explainReplay(row: PendingReplay, plan: MarketReplayPlan, bars: Bar[], long: number | null, short: number | null) {
  const action = row.decision_action;
  const describe = (type: string, text: string, value: number) => ({
    type, note: `${text} ${row.symbol} (${value >= 0 ? "+" : ""}${value.toFixed(2)} % net simulé sur 4 h).`, value,
  });
  if (action === "BUY" || action === "SHORT") {
    const net = action === "BUY" ? long : short;
    if (net !== null && net <= -1.2) return describe(action === "BUY" ? "BAD_BUY" : "BAD_SHORT", "Entrée défavorable au rejeu sur", net);
  } else if (plan.positionSide && plan.positionStopUsd) {
    const setup = plan.positionSide === "LONG" ? plan.long : plan.short;
    const net = replayDirectionalSetup(bars, plan.positionSide, { ...setup, stopUsd: plan.positionStopUsd }, true);
    if (net !== null && action === "HOLD" && net <= -1.2) return describe("ADVERSE_HOLD", "Maintien défavorable au rejeu sur", net);
    if (net !== null && (action === "SELL" || action === "COVER") && net >= 1.5) {
      return describe(action === "SELL" ? "PREMATURE_SELL" : "PREMATURE_COVER", "Valeur du maintien après clôture sur", net);
    }
  } else if (action === "SKIP") {
    const blockedSide = plan.blockReason ? (plan.intendedAction === "BUY" ? "LONG" : plan.intendedAction === "SHORT" ? "SHORT" : null) : null;
    const longCandidate = blockedSide === "LONG" || (!blockedSide && plan.long.signaled) ? long : null;
    const shortCandidate = blockedSide === "SHORT" || (!blockedSide && plan.short.signaled) ? short : null;
    const isLong = (longCandidate ?? -Infinity) >= (shortCandidate ?? -Infinity);
    const net = isLong ? longCandidate : shortCandidate;
    if (net !== null && net >= 1.5) {
      const type = blockedSide ? "BLOCKED_OPPORTUNITY" : isLong ? "MISSED_PUMP" : "MISSED_SHORT";
      const reason = blockedSide ? plan.blockReason : isLong ? plan.longOmissionReason : plan.shortOmissionReason;
      const detail = `Signal ${isLong ? "LONG" : "SHORT"} ${blockedSide ? "refusé" : "non retenu"}${reason ? ` (${reason})` : ""} sur`;
      return describe(type, detail, net);
    }
  }
  return { type: "NONE", note: null, value: null };
}

/** Rebuild labels from a fixed market interval, including after a delayed or skipped worker run. */
export async function replayMaturedMlExperiences(db: Database.Database, nowMs = Date.now(), fetchBars = fetch): Promise<number> {
  const cutoff = new Date(nowMs - (HORIZON_MINUTES + 5) * 60_000).toISOString();
  const oldest = new Date(nowMs - MAX_AGE_MS).toISOString();
  const retryBefore = new Date(nowMs - 35 * 60_000).toISOString();
  const rows = db.prepare(`SELECT id, symbol, created_at, decision_action, features_json FROM paper_ml_experiences
    WHERE evaluated_at IS NULL AND created_at BETWEEN ? AND ?
    AND CASE WHEN json_valid(features_json) THEN json_type(features_json, '$._replayPlan') = 'object'
      AND COALESCE(json_extract(features_json, '$._replayAttemptAt'), '') <= ? ELSE 0 END
    ORDER BY created_at, id LIMIT 144`).all(oldest, cutoff, retryBefore) as PendingReplay[];
  const windows = new Map<string, { first: number; last: number; rows: Array<{ row: PendingReplay; plan: MarketReplayPlan; first: number }> }>();
  for (const row of rows) {
    const plan = JSON.parse(row.features_json)._replayPlan as MarketReplayPlan;
    if (!/^[A-Z\d]{1,20}USDT$/.test(plan.binanceSymbol)) continue;
    const first = firstFullBar(row.created_at);
    const last = first + HORIZON_BARS * BAR_MS;
    const key = `${plan.binanceSymbol}:${Math.floor(first / (6 * HORIZON_BARS * BAR_MS))}`;
    const window = windows.get(key);
    if (window) {
      window.last = last;
      window.rows.push({ row, plan, first });
    } else if (windows.size < 36) windows.set(key, { first, last, rows: [{ row, plan, first }] });
  }
  if (!windows.size) return 0;
  const signal = AbortSignal.timeout(4500);
  const evaluated = await Promise.all([...windows.values()].map(async (window) => {
    const barCount = (window.last - window.first) / BAR_MS;
    const qs = new URLSearchParams({ symbol: window.rows[0].plan.binanceSymbol, interval: "5m",
      startTime: String(window.first), endTime: String(window.last - 1), limit: String(barCount) });
    try {
      const res = await fetchBars(`https://data-api.binance.vision/api/v3/klines?${qs}`, { signal });
      if (!res.ok) return [];
      const bars = parseBars(await res.json(), window.first, barCount);
      return window.rows.flatMap(({ row, plan, first }) => {
        const offset = (first - window.first) / BAR_MS;
        const path = bars.slice(offset, offset + HORIZON_BARS);
        if (path.length !== HORIZON_BARS || !path.every((bar): bar is Bar => bar !== undefined)) return [];
        const close = path[path.length - 1].close;
        const gross = (close / path[0].open - 1) * 100;
        const long = replayDirectionalSetup(path, "LONG", plan.long);
        const short = replayDirectionalSetup(path, "SHORT", plan.short);
        const lesson = explainReplay(row, plan, path, long, short);
        const features = { ...JSON.parse(row.features_json), _labelEligible: true, _labelHorizonMinutes: HORIZON_MINUTES,
          _replayResult: { version: REPLAY_VERSION, long, short, lessonNetPct: lesson.value } };
        return [{ row, close, gross, lesson, features, endedAt: new Date(first + HORIZON_BARS * BAR_MS).toISOString() }];
      });
    } catch { return []; }
  }));
  const results = evaluated.flat();
  const attempted = [...windows.values()].flatMap((window) => window.rows.map(({ row }) => row.id));
  const update = db.prepare(`UPDATE paper_ml_experiences SET evaluated_at=?, realized_price_usd=?, realized_return_pct=?,
    outcome_label=NULL, mistake_type=?, lesson_note=?, features_json=? WHERE id=? AND evaluated_at IS NULL`);
  const defer = db.prepare(`UPDATE paper_ml_experiences SET features_json=json_set(features_json, '$._replayAttemptAt', ?)
    WHERE id=? AND evaluated_at IS NULL`);
  return withCryptoTransaction(db, () => {
    let updated = 0;
    for (const result of results) {
      updated += update.run(result.endedAt, result.close, Number(result.gross.toFixed(4)), result.lesson.type, result.lesson.note,
        JSON.stringify(result.features), result.row.id).changes;
    }
    const complete = new Set(results.map((result) => result.row.id));
    const attemptedAt = new Date(nowMs).toISOString();
    for (const id of attempted) if (!complete.has(id)) defer.run(attemptedAt, id);
    return updated;
  });
}

/** Cap the cross-section per hour so dense cycles cannot crowd out multi-day validation. */
export function loadReplayedExperiences(db: Database.Database, nowMs: number) {
  const oldest = new Date(nowMs - 96 * 3_600_000).toISOString();
  const cutoff = new Date(nowMs).toISOString();
  const columns = "id, symbol, decision_action, features_json, outcome_label, mistake_type, realized_return_pct, lesson_note, created_at, evaluated_at";
  const replayFilter = `evaluated_at BETWEEN ? AND ? AND realized_return_pct IS NOT NULL
    AND CASE WHEN json_valid(features_json) THEN json_type(features_json, '$._replayResult') = 'object'
      AND json_extract(features_json, '$._labelHorizonMinutes') = ${HORIZON_MINUTES} ELSE 0 END`;
  const evalRows = db.prepare(`WITH hourly AS (
    SELECT ${columns}, ROW_NUMBER() OVER (PARTITION BY substr(created_at,1,13) ORDER BY created_at DESC, id DESC) AS sample_rank
    FROM paper_ml_experiences WHERE ${replayFilter}
  ) SELECT ${columns} FROM hourly WHERE sample_rank <= 24 ORDER BY created_at, id`).all(oldest, cutoff) as EvaluatedExperienceRow[];
  const mistakes = db.prepare(`SELECT ${columns} FROM paper_ml_experiences
    WHERE ${replayFilter} AND mistake_type <> 'NONE' ORDER BY created_at DESC, id DESC LIMIT 200`)
    .all(oldest, cutoff) as EvaluatedExperienceRow[];
  const counts = db.prepare(`SELECT COUNT(*) AS total,
    COUNT(CASE WHEN evaluated_at IS NOT NULL THEN 1 END) AS replayed,
    COUNT(CASE WHEN evaluated_at IS NULL AND created_at >= ? THEN 1 END) AS pending
    FROM paper_ml_experiences
    WHERE CASE WHEN json_valid(features_json) THEN json_type(features_json, '$._replayPlan') = 'object' ELSE 0 END`)
    .get(new Date(nowMs - MAX_AGE_MS).toISOString()) as { total: number; replayed: number; pending: number };
  return { evalRows, mistakes, totalRecorded: counts.total, replayed: counts.replayed, pending: counts.pending };
}
