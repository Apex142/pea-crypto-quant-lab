import fs from "node:fs";
import Database from "better-sqlite3";
import { getCryptoDb, getCryptoDbPath, resetCachedCryptoDbConnection } from "./client";
import { getPaperPortfolioProjection } from "../execution/paper-engine";
import { ensurePgTables, getPgPool, resolvePostgresEnv } from "./pg-pool";
import { compressedDatabase, installDatabaseSnapshot } from "../../db/snapshot-files";
import { getStateContext } from "../../db/state-lock";
export { getPostgresUrl, isCloudPostgresConfigured, resolvePostgresEnv } from "./pg-pool";

let lastHydratedRevision: string | null = null;
let lastHydratedUpdatedAt: string | null = null;
let lastCloudError: string | null = null;
export function invalidateCryptoHydration() { lastHydratedRevision = null; lastHydratedUpdatedAt = null; }
export function getCloudSyncDiagnostics() {
  return { configured: Boolean(resolvePostgresEnv()), envKey: resolvePostgresEnv() ? "POSTGRES_CONFIGURED" : null,
    lastHydratedUpdatedAt, lastError: lastCloudError ? "Erreur de synchronisation Postgres (voir logs serveur)." : null };
}

export async function hydrateCryptoDbFromCloud(): Promise<{ hydrated: boolean; provider: string; error?: string }> {
  const pool = getPgPool();
  if (!pool) return { hydrated: false, provider: "local_sqlite" };
  try {
    await ensurePgTables(pool);
    const query = getStateContext("crypto")?.client ?? pool;
    const cachedRevision = fs.existsSync(getCryptoDbPath()) ? lastHydratedRevision : null;
    const result = await query.query<{ revision: string; updated_at: Date; sqlite_gzip: Buffer | null }>(
      `SELECT revision::text, updated_at, CASE WHEN revision::text = $1 THEN NULL ELSE sqlite_gzip END AS sqlite_gzip
       FROM crypto_sim_snapshots WHERE id='primary'`, [cachedRevision]);
    const row = result.rows[0];
    if (!row) { lastHydratedRevision = "0"; return { hydrated: false, provider: "postgres_empty_init" }; }
    if (!row.sqlite_gzip && cachedRevision === row.revision) return { hydrated: false, provider: "postgres_up_to_date" };
    if (!row.sqlite_gzip) throw new Error("Copie du portefeuille indisponible.");
    await installDatabaseSnapshot(getCryptoDbPath(), row.sqlite_gzip, resetCachedCryptoDbConnection);
    lastHydratedRevision = row.revision;
    lastHydratedUpdatedAt = new Date(row.updated_at).toISOString();
    lastCloudError = null;
    return { hydrated: true, provider: "postgres_neon_supabase" };
  } catch (error) {
    lastCloudError = error instanceof Error ? error.message : "Hydratation échouée";
    invalidateCryptoHydration();
    return { hydrated: false, provider: "postgres_error", error: "Hydratation cloud échouée." };
  }
}

/** CAS revision + whole-operation lock: a stale worker never overwrites newer data.
 * No retention deletes: training queries stay bounded independently of the archive.
 */
export async function persistCryptoDbToCloud(db?: Database.Database, expectedFenceToken?: number): Promise<{ synced: boolean; envKey?: string; error?: string }> {
  const pool = getPgPool();
  const env = resolvePostgresEnv();
  if (!pool || !env) return { synced: false, error: "POSTGRES_URL / DATABASE_URL non configurée" };
  const context = getStateContext("crypto");
  const client = context?.client ?? await pool.connect();
  let snapshot: Buffer | undefined;
  try {
    await ensurePgTables(pool);
    if (lastHydratedRevision === null) throw new Error("Hydratation préalable obligatoire.");
    const activeDb = db ?? getCryptoDb();
    snapshot = await compressedDatabase(activeDb);
    const proj = getPaperPortfolioProjection(activeDb);
    if (!proj.invariantBalanced) throw new Error("Invariant comptable violé : sauvegarde refusée.");
    if (!context?.client) {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [8421901]);
    }
    if (expectedFenceToken !== undefined) {
      const lease = await client.query("SELECT fence_token FROM crypto_cycle_lease WHERE id='primary'");
      if (Number(lease.rows[0]?.fence_token) !== expectedFenceToken) throw new Error("Jeton de cycle obsolète.");
    }
    const saved = await client.query<{ revision: string; updated_at: Date }>(
      `INSERT INTO crypto_sim_snapshots (id,sqlite_gzip,equity_usd,profit_usd,open_positions,revision,updated_at)
       VALUES ('primary',$1,$2,$3,$4,1,clock_timestamp()) ON CONFLICT(id) DO UPDATE SET
       sqlite_gzip=EXCLUDED.sqlite_gzip,equity_usd=EXCLUDED.equity_usd,profit_usd=EXCLUDED.profit_usd,
       open_positions=EXCLUDED.open_positions,revision=crypto_sim_snapshots.revision+1,updated_at=clock_timestamp()
       WHERE crypto_sim_snapshots.revision=$5 RETURNING revision::text,updated_at`,
      [snapshot,proj.totalEquityUsd,proj.totalEquityUsd-proj.initialVirtualEquityUsd,proj.positions.length,lastHydratedRevision]);
    if (!saved.rows.length) throw new Error("Conflit de révision cloud : écrasement refusé.");
    // Complete mirrors, including bursts with more than five orders; no truncation.
    const orders = activeDb.prepare("SELECT client_request_id,symbol,side,requested_notional_usd,executed_price_usd,fee_usd,regime_at_entry,rationale,created_at FROM paper_orders ORDER BY id").all() as Array<Record<string, unknown>>;
    await client.query(
      `INSERT INTO crypto_cloud_orders (client_request_id,symbol,side,notional_usd,executed_price_usd,fee_usd,regime,rationale,executed_at)
       SELECT client_request_id,symbol,side,requested_notional_usd,executed_price_usd,fee_usd,regime_at_entry,rationale,created_at
       FROM jsonb_to_recordset($1::jsonb) AS r(client_request_id text,symbol text,side text,requested_notional_usd float8,
       executed_price_usd float8,fee_usd float8,regime_at_entry text,rationale text,created_at timestamptz)
       ON CONFLICT(client_request_id) DO NOTHING`, [JSON.stringify(orders)]);
    const cycles = activeDb.prepare("SELECT id,run_at,brain_used,regime,orders_executed,equity_after_usd,profit_usd,profit_pct,mascot_line,market_thesis FROM paper_ai_agent_cycles ORDER BY id").all();
    await client.query(
      `INSERT INTO crypto_cloud_cycles (local_cycle_id,run_at,brain_used,regime,orders_executed,equity_after_usd,profit_usd,profit_pct,mascot_line,market_thesis)
       SELECT r.id,r.run_at,r.brain_used,r.regime,r.orders_executed,r.equity_after_usd,r.profit_usd,r.profit_pct,r.mascot_line,r.market_thesis
       FROM jsonb_to_recordset($1::jsonb) AS r(id bigint,run_at timestamptz,brain_used text,regime text,orders_executed int,
       equity_after_usd float8,profit_usd float8,profit_pct float8,mascot_line text,market_thesis text)
       WHERE NOT EXISTS (SELECT 1 FROM crypto_cloud_cycles c WHERE c.local_cycle_id=r.id AND c.run_at=r.run_at)`, [JSON.stringify(cycles)]);
    if (!context?.client) await client.query("COMMIT");
    const publishRevision = () => {
      lastHydratedRevision = saved.rows[0].revision;
      lastHydratedUpdatedAt = new Date(saved.rows[0].updated_at).toISOString();
      lastCloudError = null;
    };
    if (context?.client) context.commit.push(publishRevision);
    else publishRevision();
    return { synced: true, envKey: env.envKey };
  } catch (error) {
    if (!context?.client) await client.query("ROLLBACK").catch(() => undefined);
    invalidateCryptoHydration();
    try { if (snapshot) fs.writeFileSync(`${getCryptoDbPath()}.recovery-${Date.now()}.gz`, snapshot); }
    catch { /* Operation recovery has an independent before-copy; never leave the cache valid. */ }
    lastCloudError = error instanceof Error ? error.message : "Persistance échouée";
    if (context?.client) throw new Error("Persistance cloud échouée ; copie locale de récupération conservée.");
    return { synced: false, envKey: env.envKey, error: "Persistance cloud échouée ; copie de récupération conservée." };
  } finally {
    if (!context?.client) client.release();
  }
}
