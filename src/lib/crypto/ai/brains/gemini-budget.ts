import Database from "better-sqlite3";
import { getPgPool, ensurePgTables } from "../../db/pg-pool";
import { geminiQuotaDay, nextPacificMidnight } from "./gemini-quota";

export type GeminiLane = "routine" | "priority" | "emergency" | "chat";
export const GEMINI_LANE_LIMITS = { routine: 96, priority: 24, emergency: 12, chat: 12 } as const;
export const GEMINI_MODEL_LIMITS: Readonly<Record<string, number>> = {
  "gemini-3.5-flash-lite": 120, "gemini-3.1-flash-lite": 120,
  "gemini-4-hydrogen": 8, "gemini-3.8-flash": 8, "gemini-3.6-flash": 8,
  "gemini-3-flash": 8,
};
const GAP_MS = { routine: 15 * 60_000, priority: 10 * 60_000, emergency: 5 * 60_000, chat: 60_000 };
const GLOBAL_LIMIT = 144;
// Four lanes per minute; 48 KB/lane gives margin below 250K input TPM.
export const GEMINI_MAX_INPUT_BYTES = 48_000;
type LaneUsage = { count: number; lastAt: number; requestId: string };
export type BudgetState = { day: string; total: number; lanes: Partial<Record<GeminiLane, LaneUsage>>; models: Record<string, number> };
export type Reservation = { lane: GeminiLane; model: string; requestId: string; now: number };
export type ReservationResult = { ok: true; state: BudgetState } | { ok: false; modelOnly: boolean; reason: string; until: number };

export class GeminiBudgetError extends Error {
  constructor(message: string) { super(message); this.name = "GeminiBudgetError"; }
}

export function reserveGeminiBudget(previous: BudgetState | undefined, req: Reservation): ReservationResult {
  const { lane, model, now, requestId } = req;
  const day = geminiQuotaDay(now);
  const state: BudgetState = previous?.day === day
    ? structuredClone(previous) : { day, total: 0, lanes: Object.fromEntries(
      Object.entries(previous?.lanes ?? {}).map(([key, usage]) => [key, { ...usage, count: 0 }])), models: {} };
  // Preserve inter-request spacing across midnight, while replenishing daily counts.
  const current = state.lanes[lane];
  const last = current ?? previous?.lanes[lane];
  const midnight = nextPacificMidnight(now);
  const deny = (reason: string, until: number, modelOnly = false): ReservationResult => ({ ok: false, modelOnly, reason, until });
  if (state.total >= GLOBAL_LIMIT || (current?.count ?? 0) >= GEMINI_LANE_LIMITS[lane])
    return deny(`Budget Gemini ${lane} journalier atteint`, midnight);
  if (last && last.requestId !== requestId && now < last.lastAt + GAP_MS[lane])
    return deny(`Cadence Gemini ${lane} protégée`, last.lastAt + GAP_MS[lane]);
  const knownLimit = GEMINI_MODEL_LIMITS[model] ?? 0;
  const limit = lane === "priority" && knownLimit === 8 ? 5 : knownLimit;
  if (!limit || (state.models[model] ?? 0) >= limit)
    return deny(`Budget Gemini ${model} atteint`, midnight, true);
  state.total++;
  state.models[model] = (state.models[model] ?? 0) + 1;
  state.lanes[lane] = { count: (current?.count ?? 0) + 1, lastAt: now, requestId };
  return { ok: true, state };
}

const testMemory = new WeakMap<Database.Database, BudgetState>();
const ephemeral = new Map<string, BudgetState>();
export function clearEphemeralGeminiBudget(): void { ephemeral.clear(); }
const SQL = `CREATE TABLE IF NOT EXISTS gemini_project_budget (id TEXT PRIMARY KEY, payload TEXT NOT NULL)`;
// One identity per Google Cloud project, not per key. Keep it unchanged when rotating keys.
function projectId(): string { return process.env.GEMINI_QUOTA_PROJECT_ID?.trim() || "invest-gemini"; }

/** Commit reservations independently of portfolio transactions/snapshots, before network I/O. */
export async function persistGeminiReservation(req: Reservation, db?: Database.Database): Promise<ReservationResult> {
  const id = projectId();
  try {
    const pool = getPgPool();
    if (pool) {
      await ensurePgTables(pool);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("INSERT INTO gemini_project_budget(id,payload) VALUES ($1,'null') ON CONFLICT DO NOTHING", [id]);
        const row = await client.query<{ payload: string }>("SELECT payload FROM gemini_project_budget WHERE id=$1 FOR UPDATE", [id]);
        const result = reserveGeminiBudget(JSON.parse(row.rows[0].payload) ?? undefined, req);
        if (result.ok) await client.query("UPDATE gemini_project_budget SET payload=$2 WHERE id=$1", [id, JSON.stringify(result.state)]);
        await client.query("COMMIT");
        return result;
      } catch (error) { await client.query("ROLLBACK").catch(() => undefined); throw error; }
      finally { client.release(); }
    }
    if (process.env.VERCEL === "1" || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error("Persistent cloud quota unavailable");
    if (!db || db.name === ":memory:") {
      const result = reserveGeminiBudget(db ? testMemory.get(db) : ephemeral.get(id), req);
      if (result.ok) { if (db) testMemory.set(db, result.state); else ephemeral.set(id, result.state); }
      return result;
    }
    // Separate DB: paper reset or restoration cannot erase already consumed Gemini attempts.
    const ledger = new Database(`${db.name}.gemini-quota.sqlite`);
    try {
      ledger.exec(SQL);
      return ledger.transaction(() => {
        const row = ledger.prepare("SELECT payload FROM gemini_project_budget WHERE id=?").get(id) as { payload: string } | undefined;
        const result = reserveGeminiBudget(row ? JSON.parse(row.payload) : undefined, req);
        if (result.ok) ledger.prepare("INSERT INTO gemini_project_budget(id,payload) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload").run(id, JSON.stringify(result.state));
        return result;
      }).immediate();
    } finally { ledger.close(); }
  } catch { throw new GeminiBudgetError("Registre de quota Gemini indisponible : appel externe bloqué par sécurité."); }
}
