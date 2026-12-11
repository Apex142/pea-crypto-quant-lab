import fs from "fs";
import zlib from "zlib";
import { Pool } from "pg";
import Database from "better-sqlite3";
import { getCryptoDb, getCryptoDbPath, resetCachedCryptoDbConnection } from "./client";
import { getPaperPortfolioProjection } from "../execution/paper-engine";

let cachedPool: Pool | null = null;
let lastHydratedUpdatedAt: string | null = null;
let lastCloudError: string | null = null;

/**
 * Resolves Postgres connection string for Vercel Neon / Supabase integrations:
 * Checks standard keys first (POSTGRES_URL, DATABASE_URL, POSTGRES_PRISMA_URL, SUPABASE_DB_URL),
 * then any custom-prefixed *_POSTGRES_URL or *_DATABASE_URL (e.g. STORAGE_DATABASE_URL).
 */
export function resolvePostgresEnv(): { url: string; envKey: string } | null {
  const priorityKeys = [
    "POSTGRES_URL",
    "DATABASE_URL",
    "POSTGRES_PRISMA_URL",
    "POSTGRES_URL_NON_POOLING",
    "SUPABASE_DB_URL",
  ];
  for (const key of priorityKeys) {
    const val = process.env[key]?.trim();
    if (val && val.startsWith("postgres")) {
      return { url: val, envKey: key };
    }
  }
  for (const [key, rawVal] of Object.entries(process.env)) {
    if (!rawVal) continue;
    const val = rawVal.trim();
    if (
      val.startsWith("postgres") &&
      /(POSTGRES_URL|DATABASE_URL|SUPABASE_DB_URL)$/i.test(key)
    ) {
      return { url: val, envKey: key };
    }
  }
  return null;
}

export function getPostgresUrl(): string | null {
  return resolvePostgresEnv()?.url ?? null;
}

export function isCloudPostgresConfigured(): boolean {
  return Boolean(resolvePostgresEnv());
}

export function getCloudSyncDiagnostics() {
  const env = resolvePostgresEnv();
  return {
    configured: Boolean(env),
    envKey: env?.envKey ?? null,
    lastHydratedUpdatedAt,
    lastError: lastCloudError,
  };
}

function getPool(): Pool | null {
  const env = resolvePostgresEnv();
  if (!env) return null;
  if (!cachedPool) {
    const isLocal = env.url.includes("localhost") || env.url.includes("127.0.0.1");
    cachedPool = new Pool({
      connectionString: env.url,
      ssl: isLocal ? false : { rejectUnauthorized: false },
      max: 3,
      idleTimeoutMillis: 15_000,
      connectionTimeoutMillis: 10_000,
    });
  }
  return cachedPool;
}

const PG_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS crypto_sim_snapshots (
  id TEXT PRIMARY KEY,
  sqlite_gzip BYTEA NOT NULL,
  equity_usd DOUBLE PRECISION NOT NULL,
  profit_usd DOUBLE PRECISION NOT NULL,
  open_positions INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS crypto_cloud_cycles (
  id BIGSERIAL PRIMARY KEY,
  local_cycle_id BIGINT,
  run_at TIMESTAMPTZ NOT NULL,
  brain_used TEXT NOT NULL,
  regime TEXT NOT NULL,
  orders_executed INTEGER NOT NULL DEFAULT 0,
  equity_after_usd DOUBLE PRECISION NOT NULL,
  profit_usd DOUBLE PRECISION NOT NULL,
  profit_pct DOUBLE PRECISION NOT NULL,
  mascot_line TEXT NOT NULL DEFAULT '',
  market_thesis TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS crypto_cloud_orders (
  id BIGSERIAL PRIMARY KEY,
  client_request_id TEXT UNIQUE NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  notional_usd DOUBLE PRECISION NOT NULL,
  executed_price_usd DOUBLE PRECISION,
  fee_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  regime TEXT,
  rationale TEXT,
  executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

async function ensurePgTables(pool: Pool): Promise<void> {
  await pool.query(PG_SCHEMA_SQL);
}

/**
 * Hydrates /tmp/crypto-sim.db from Neon/Supabase Postgres whenever the remote snapshot
 * is newer than what this serverless container last loaded (or on cold start).
 * Safe no-op when running locally without POSTGRES_URL/DATABASE_URL.
 */
export async function hydrateCryptoDbFromCloud(): Promise<{
  hydrated: boolean;
  provider: string;
  error?: string;
}> {
  const pool = getPool();
  if (!pool) return { hydrated: false, provider: "local_sqlite" };

  try {
    await ensurePgTables(pool);
    const meta = await pool.query<{ updated_at: Date | string }>(
      "SELECT updated_at FROM crypto_sim_snapshots WHERE id = 'primary' LIMIT 1"
    );
    const remoteTs = meta.rows[0]?.updated_at
      ? new Date(meta.rows[0].updated_at).toISOString()
      : null;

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
      const raw = zlib.gunzipSync(res.rows[0].sqlite_gzip);
      resetCachedCryptoDbConnection();
      // Remove stale WAL/SHM sidecars if present before replacing main DB file
      for (const suffix of ["-wal", "-shm"]) {
        if (fs.existsSync(dbPath + suffix)) {
          try {
            fs.unlinkSync(dbPath + suffix);
          } catch {
            // ignore
          }
        }
      }
      fs.writeFileSync(dbPath, raw);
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
 * Persists a compressed WAL-safe SQLite snapshot + structured cycle & order rows
 * directly into Neon / Supabase Postgres so data survives Vercel serverless restarts
 * and can be inspected in the Neon/Supabase SQL Editor.
 */
export async function persistCryptoDbToCloud(
  db?: Database.Database
): Promise<{ synced: boolean; envKey?: string; error?: string }> {
  const env = resolvePostgresEnv();
  const pool = getPool();
  if (!pool || !env) {
    return { synced: false, error: "POSTGRES_URL / DATABASE_URL non configurée" };
  }

  try {
    await ensurePgTables(pool);
    const activeDb = db ?? getCryptoDb();
    // Flush WAL into main file before snapshotting
    activeDb.pragma("wal_checkpoint(TRUNCATE)");
    const dbPath = getCryptoDbPath();
    if (!fs.existsSync(dbPath)) return { synced: false, envKey: env.envKey, error: "DB file missing" };

    const gzipped = zlib.gzipSync(fs.readFileSync(dbPath));
    const proj = getPaperPortfolioProjection(activeDb);
    const profitUsd = Number((proj.totalEquityUsd - proj.initialVirtualEquityUsd).toFixed(2));

    const snapRes = await pool.query<{ updated_at: Date | string }>(
      `INSERT INTO crypto_sim_snapshots (id, sqlite_gzip, equity_usd, profit_usd, open_positions, updated_at)
       VALUES ('primary', $1, $2, $3, $4, NOW())
       ON CONFLICT (id) DO UPDATE SET
         sqlite_gzip = EXCLUDED.sqlite_gzip,
         equity_usd = EXCLUDED.equity_usd,
         profit_usd = EXCLUDED.profit_usd,
         open_positions = EXCLUDED.open_positions,
         updated_at = NOW()
       RETURNING updated_at`,
      [gzipped, proj.totalEquityUsd, profitUsd, proj.positions.length]
    );
    if (snapRes.rows[0]?.updated_at) {
      lastHydratedUpdatedAt = new Date(snapRes.rows[0].updated_at).toISOString();
    }

    // Also mirror latest cycle & orders into readable Postgres tables for Supabase/Neon dashboards
    const lastCycle = activeDb
      .prepare("SELECT * FROM paper_ai_agent_cycles ORDER BY id DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    if (lastCycle) {
      await pool.query(
        `INSERT INTO crypto_cloud_cycles
         (local_cycle_id, run_at, brain_used, regime, orders_executed, equity_after_usd, profit_usd, profit_pct, mascot_line, market_thesis)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          lastCycle.id,
          lastCycle.run_at,
          lastCycle.brain_used,
          lastCycle.regime,
          lastCycle.orders_executed,
          lastCycle.equity_after_usd,
          lastCycle.profit_usd,
          lastCycle.profit_pct,
          lastCycle.mascot_line ?? "",
          lastCycle.market_thesis ?? "",
        ]
      );
    }

    const recentOrders = activeDb
      .prepare("SELECT * FROM paper_orders ORDER BY id DESC LIMIT 5")
      .all() as Array<Record<string, unknown>>;
    for (const o of recentOrders) {
      await pool.query(
        `INSERT INTO crypto_cloud_orders
         (client_request_id, symbol, side, notional_usd, executed_price_usd, fee_usd, regime, rationale, executed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (client_request_id) DO NOTHING`,
        [
          o.client_request_id,
          o.symbol,
          o.side,
          o.requested_notional_usd,
          o.executed_price_usd,
          o.fee_usd,
          o.regime_at_entry,
          o.rationale,
          o.created_at,
        ]
      );
    }

    lastCloudError = null;
    return { synced: true, envKey: env.envKey };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    lastCloudError = msg;
    console.error("[cloud-sync] persist error:", msg);
    return { synced: false, envKey: env.envKey, error: msg };
  }
}
