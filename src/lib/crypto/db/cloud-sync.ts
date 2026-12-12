import fs from "fs";
import path from "path";
import zlib from "zlib";
import Database from "better-sqlite3";
import { getCryptoDb, getCryptoDbPath, resetCachedCryptoDbConnection } from "./client";
import { getPaperPortfolioProjection } from "../execution/paper-engine";
import {
  ensurePgTables,
  getPgPool,
  getPostgresUrl,
  isCloudPostgresConfigured,
  pruneCryptoRetention,
  resolvePostgresEnv,
} from "./pg-pool";

export { getPostgresUrl, isCloudPostgresConfigured, resolvePostgresEnv };

let lastHydratedUpdatedAt: string | null = null;
let lastCloudError: string | null = null;
let hydrateInFlight: Promise<{ hydrated: boolean; provider: string; error?: string }> | null = null;
const PG_SYNC_LOCK_KEY = 8421901;

export function getCloudSyncDiagnostics() {
  const env = resolvePostgresEnv();
  return {
    configured: Boolean(env),
    envKey: env ? "POSTGRES_CONFIGURED" : null,
    lastHydratedUpdatedAt,
    lastError: lastCloudError ? "Erreur de synchronisation Postgres (voir logs serveur)." : null,
  };
}

/**
 * Hydrates crypto-sim.db from Neon/Supabase Postgres whenever the remote snapshot is newer.
 * Uses an in-process mutex + parent mkdir + atomic rename to prevent handle/file races.
 */
export async function hydrateCryptoDbFromCloud(): Promise<{
  hydrated: boolean;
  provider: string;
  error?: string;
}> {
  if (hydrateInFlight) return hydrateInFlight;
  hydrateInFlight = doHydrateCryptoDbFromCloud().finally(() => {
    hydrateInFlight = null;
  });
  return hydrateInFlight;
}

async function doHydrateCryptoDbFromCloud(): Promise<{
  hydrated: boolean;
  provider: string;
  error?: string;
}> {
  const pool = getPgPool();
  if (!pool) return { hydrated: false, provider: "local_sqlite" };

  try {
    await ensurePgTables(pool);
    const meta = await pool.query<{ updated_at: Date | string }>(
      "SELECT updated_at FROM crypto_sim_snapshots WHERE id = 'primary' LIMIT 1"
    );
    const remoteTs = meta.rows[0]?.updated_at ? new Date(meta.rows[0].updated_at).toISOString() : null;
    if (!remoteTs) {
      lastCloudError = null;
      return { hydrated: false, provider: "postgres_empty_init" };
    }
    if (lastHydratedUpdatedAt === remoteTs && fs.existsSync(getCryptoDbPath())) {
      lastCloudError = null;
      return { hydrated: false, provider: "postgres_up_to_date" };
    }

    const res = await pool.query<{ sqlite_gzip: Buffer }>(
      "SELECT sqlite_gzip FROM crypto_sim_snapshots WHERE id = 'primary' LIMIT 1"
    );
    if (res.rows[0]?.sqlite_gzip) {
      const dbPath = getCryptoDbPath();
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const raw = zlib.gunzipSync(res.rows[0].sqlite_gzip);
      const tmpPath = `${dbPath}.hydrate-${process.pid}-${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, raw);
      resetCachedCryptoDbConnection();
      for (const suffix of ["-wal", "-shm"]) {
        if (fs.existsSync(dbPath + suffix)) {
          try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
        }
      }
      fs.renameSync(tmpPath, dbPath);
      lastHydratedUpdatedAt = remoteTs;
      lastCloudError = null;
      return { hydrated: true, provider: "postgres_neon_supabase" };
    }
    lastCloudError = null;
    return { hydrated: false, provider: "postgres_empty_init" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    lastCloudError = msg;
    console.error("[cloud-sync] hydrate error:", msg);
    return { hydrated: false, provider: "postgres_error", error: msg };
  }
}

/**
 * Persists a compressed WAL-safe SQLite snapshot + deduplicated cycle & order rows into Neon Postgres
 * under a transaction advisory lock so concurrent serverless invocations serialize cleanly.
 */
export async function persistCryptoDbToCloud(
  db?: Database.Database,
  expectedFenceToken?: number
): Promise<{ synced: boolean; envKey?: string; error?: string }> {
  const env = resolvePostgresEnv();
  const pool = getPgPool();
  if (!pool || !env) return { synced: false, error: "POSTGRES_URL / DATABASE_URL non configurée" };

  const client = await pool.connect();
  try {
    await ensurePgTables(pool);
    const activeDb = db ?? getCryptoDb();
    pruneCryptoRetention(activeDb);
    activeDb.pragma("wal_checkpoint(TRUNCATE)");
    const dbPath = getCryptoDbPath();
    if (!fs.existsSync(dbPath)) return { synced: false, envKey: env.envKey, error: "DB file missing" };

    const gzipped = zlib.gzipSync(fs.readFileSync(dbPath));
    const proj = getPaperPortfolioProjection(activeDb);
    const profitUsd = Number((proj.totalEquityUsd - proj.initialVirtualEquityUsd).toFixed(2));

    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [PG_SYNC_LOCK_KEY]);

    if (typeof expectedFenceToken === "number" && Number.isFinite(expectedFenceToken)) {
      const leaseRow = await client.query<{ fence_token: string | number }>(
        "SELECT fence_token FROM crypto_cycle_lease WHERE id = 'primary' LIMIT 1"
      );
      const currentToken = Number(leaseRow.rows[0]?.fence_token ?? 0);
      if (currentToken > expectedFenceToken) {
        await client.query("ROLLBACK");
        return { synced: false, envKey: env.envKey, error: `Fencing token obsolète (${expectedFenceToken} < ${currentToken})` };
      }
    }

    const snapRes = await client.query<{ updated_at: Date | string }>(
      `INSERT INTO crypto_sim_snapshots (id, sqlite_gzip, equity_usd, profit_usd, open_positions, updated_at)
       VALUES ('primary', $1, $2, $3, $4, NOW())
       ON CONFLICT (id) DO UPDATE SET
         sqlite_gzip = EXCLUDED.sqlite_gzip, equity_usd = EXCLUDED.equity_usd,
         profit_usd = EXCLUDED.profit_usd, open_positions = EXCLUDED.open_positions, updated_at = NOW()
       RETURNING updated_at`,
      [gzipped, proj.totalEquityUsd, profitUsd, proj.positions.length]
    );
    if (snapRes.rows[0]?.updated_at) lastHydratedUpdatedAt = new Date(snapRes.rows[0].updated_at).toISOString();

    const lastCycle = activeDb.prepare("SELECT * FROM paper_ai_agent_cycles ORDER BY id DESC LIMIT 1").get() as Record<string, unknown> | undefined;
    if (lastCycle) {
      await client.query(
        `INSERT INTO crypto_cloud_cycles
         (local_cycle_id, run_at, brain_used, regime, orders_executed, equity_after_usd, profit_usd, profit_pct, mascot_line, market_thesis)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
         WHERE NOT EXISTS (SELECT 1 FROM crypto_cloud_cycles WHERE local_cycle_id = $1 AND run_at = $2)`,
        [
          lastCycle.id, lastCycle.run_at, lastCycle.brain_used, lastCycle.regime, lastCycle.orders_executed,
          lastCycle.equity_after_usd, lastCycle.profit_usd, lastCycle.profit_pct, lastCycle.mascot_line ?? "", lastCycle.market_thesis ?? "",
        ]
      );
    }

    const recentOrders = activeDb.prepare("SELECT * FROM paper_orders ORDER BY id DESC LIMIT 5").all() as Array<Record<string, unknown>>;
    for (const o of recentOrders) {
      await client.query(
        `INSERT INTO crypto_cloud_orders
         (client_request_id, symbol, side, notional_usd, executed_price_usd, fee_usd, regime, rationale, executed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (client_request_id) DO NOTHING`,
        [o.client_request_id, o.symbol, o.side, o.requested_notional_usd, o.executed_price_usd, o.fee_usd, o.regime_at_entry, o.rationale, o.created_at]
      );
    }

    await client.query("COMMIT");
    lastCloudError = null;
    return { synced: true, envKey: env.envKey };
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { /* ignore */ }
    const msg = err instanceof Error ? err.message : String(err);
    lastCloudError = msg;
    console.error("[cloud-sync] persist error:", msg);
    return { synced: false, envKey: env.envKey, error: msg };
  } finally {
    client.release();
  }
}
