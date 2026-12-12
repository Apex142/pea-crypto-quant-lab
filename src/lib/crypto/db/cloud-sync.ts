import fs from "fs";
import path from "path";
import zlib from "zlib";
import { Pool } from "pg";
import Database from "better-sqlite3";
import { getCryptoDb, getCryptoDbPath, resetCachedCryptoDbConnection } from "./client";
import { getPaperPortfolioProjection } from "../execution/paper-engine";

let cachedPool: Pool | null = null;
let lastHydratedUpdatedAt: string | null = null;
let lastCloudError: string | null = null;
let hydrateInFlight: Promise<{ hydrated: boolean; provider: string; error?: string }> | null = null;

const PG_SYNC_LOCK_KEY = 8421901;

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
    envKey: env ? "POSTGRES_CONFIGURED" : null,
    lastHydratedUpdatedAt,
    lastError: lastCloudError ? "Erreur de synchronisation Postgres (voir logs serveur)." : null,
  };
}

function getPool(): Pool | null {
  const env = resolvePostgresEnv();
  if (!env) return null;
  if (!cachedPool) {
    const isLocal = env.url.includes("localhost") || env.url.includes("127.0.0.1");
    const allowSelfSigned = process.env.PG_SSL_ALLOW_SELF_SIGNED === "1";
    cachedPool = new Pool({
      connectionString: env.url,
      ssl: isLocal ? false : { rejectUnauthorized: !allowSelfSigned },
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
 * Bounded retention pruning before snapshotting so gzipped SQLite BYTEA stays fast on Vercel.
 */
function pruneCryptoRetention(db: Database.Database): void {
  const rules: Array<{ table: string; keep: number }> = [
    { table: "paper_equity_history", keep: 5000 },
    { table: "paper_autopilot_logs", keep: 1000 },
    { table: "crypto_news_items", keep: 1000 },
    { table: "paper_ml_experiences", keep: 2500 },
  ];
  for (const r of rules) {
    try {
      db.prepare(
        `DELETE FROM ${r.table} WHERE id NOT IN (SELECT id FROM ${r.table} ORDER BY id DESC LIMIT ?)`
      ).run(r.keep);
    } catch {
      // ignore if table absent in minimal DB
    }
  }
}

/**
 * Hydrates /tmp/crypto-sim.db from Neon/Supabase Postgres whenever the remote snapshot
 * is newer than what this serverless container last loaded (or on cold start).
 * Uses an in-process mutex + atomic rename to prevent handle/file races across concurrent requests.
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
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const raw = zlib.gunzipSync(res.rows[0].sqlite_gzip);
      const tmpPath = `${dbPath}.hydrate-${process.pid}-${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, raw);
      resetCachedCryptoDbConnection();
      for (const suffix of ["-wal", "-shm"]) {
        if (fs.existsSync(dbPath + suffix)) {
          try {
            fs.unlinkSync(dbPath + suffix);
          } catch {
            // ignore
          }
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
 * Persists a compressed WAL-safe SQLite snapshot + deduplicated cycle & order rows
 * into Neon / Supabase Postgres under a Postgres transaction advisory lock so concurrent
 * serverless invocations serialize cleanly.
 */
export async function persistCryptoDbToCloud(
  db?: Database.Database
): Promise<{ synced: boolean; envKey?: string; error?: string }> {
  const env = resolvePostgresEnv();
  const pool = getPool();
  if (!pool || !env) {
    return { synced: false, error: "POSTGRES_URL / DATABASE_URL non configurée" };
  }

  const client = await pool.connect();
  try {
    await ensurePgTables(pool);
    const activeDb = db ?? getCryptoDb();
    pruneCryptoRetention(activeDb);
    // Flush WAL into main file before snapshotting
    activeDb.pragma("wal_checkpoint(TRUNCATE)");
    const dbPath = getCryptoDbPath();
    if (!fs.existsSync(dbPath)) return { synced: false, envKey: env.envKey, error: "DB file missing" };

    const gzipped = zlib.gzipSync(fs.readFileSync(dbPath));
    const proj = getPaperPortfolioProjection(activeDb);
    const profitUsd = Number((proj.totalEquityUsd - proj.initialVirtualEquityUsd).toFixed(2));

    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [PG_SYNC_LOCK_KEY]);

    const snapRes = await client.query<{ updated_at: Date | string }>(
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

    // Mirror latest cycle idempotently (no duplicates on PATCH / repeated persist calls)
    const lastCycle = activeDb
      .prepare("SELECT * FROM paper_ai_agent_cycles ORDER BY id DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
    if (lastCycle) {
      await client.query(
        `INSERT INTO crypto_cloud_cycles
         (local_cycle_id, run_at, brain_used, regime, orders_executed, equity_after_usd, profit_usd, profit_pct, mascot_line, market_thesis)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
         WHERE NOT EXISTS (
           SELECT 1 FROM crypto_cloud_cycles WHERE local_cycle_id = $1 AND run_at = $2
         )`,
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
      await client.query(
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

    await client.query("COMMIT");
    lastCloudError = null;
    return { synced: true, envKey: env.envKey };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback errors
    }
    const msg = err instanceof Error ? err.message : String(err);
    lastCloudError = msg;
    console.error("[cloud-sync] persist error:", msg);
    return { synced: false, envKey: env.envKey, error: msg };
  } finally {
    client.release();
  }
}
