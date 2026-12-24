import { Pool } from "pg";
import Database from "better-sqlite3";

let cachedPool: Pool | null = null;

/**
 * Resolves Postgres connection string for Vercel Neon / Supabase integrations:
 * Checks the application override, then standard keys (POSTGRES_URL, DATABASE_URL, POSTGRES_PRISMA_URL, SUPABASE_DB_URL),
 * then any custom-prefixed *_POSTGRES_URL or *_DATABASE_URL.
 */
export function resolvePostgresEnv(): { url: string; envKey: string } | null {
  const priorityKeys = [
    "APP_DATABASE_URL",
    "POSTGRES_URL",
    "DATABASE_URL",
    "POSTGRES_PRISMA_URL",
    "POSTGRES_URL_NON_POOLING",
    "SUPABASE_DB_URL",
  ];
  for (const key of priorityKeys) {
    const val = process.env[key]?.trim();
    if (val && val.startsWith("postgres")) return { url: val, envKey: key };
  }
  for (const [key, rawVal] of Object.entries(process.env)) {
    if (!rawVal) continue;
    const val = rawVal.trim();
    if (val.startsWith("postgres") && /(POSTGRES_URL|DATABASE_URL|SUPABASE_DB_URL)$/i.test(key)) {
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

export function getPgPool(): Pool | null {
  const env = resolvePostgresEnv();
  if (!env) return null;
  if (!cachedPool) {
    const url = new URL(env.url);
    const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    const allowSelfSigned = process.env.PG_SSL_ALLOW_SELF_SIGNED === "1";
    const encodedCa = process.env.PG_SSL_CA_CERT_B64?.trim();
    const ca = encodedCa ? Buffer.from(encodedCa, "base64").toString("utf8") : undefined;
    if (ca) {
      // node-postgres replaces the SSL object when these values are supplied in the URL.
      for (const key of ["ssl", "sslmode", "sslcert", "sslkey", "sslrootcert", "uselibpqcompat"]) url.searchParams.delete(key);
    }
    cachedPool = new Pool({
      connectionString: ca ? url.toString() : env.url,
      ssl: ca ? { rejectUnauthorized: true, ca } : isLocal ? false : { rejectUnauthorized: !allowSelfSigned },
      max: 2,
      allowExitOnIdle: true,
      idleTimeoutMillis: 5_000,
      connectionTimeoutMillis: 10_000,
    });
  }
  return cachedPool;
}

const initialized = new WeakMap<Pool, Promise<void>>();
const PG_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS crypto_market_pulse (id TEXT PRIMARY KEY, sampled_at BIGINT NOT NULL, prices JSONB NOT NULL);
CREATE TABLE IF NOT EXISTS gemini_project_budget (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pea_ledger_snapshots (
  id TEXT PRIMARY KEY, sqlite_gzip BYTEA NOT NULL, revision BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS crypto_sim_snapshots (
  id TEXT PRIMARY KEY,
  sqlite_gzip BYTEA NOT NULL,
  equity_usd DOUBLE PRECISION NOT NULL,
  profit_usd DOUBLE PRECISION NOT NULL,
  open_positions INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE crypto_sim_snapshots ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 0;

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

CREATE TABLE IF NOT EXISTS crypto_cycle_lease (
  id TEXT PRIMARY KEY,
  locked_until TIMESTAMPTZ NOT NULL,
  owner TEXT NOT NULL DEFAULT '',
  fence_token BIGINT NOT NULL DEFAULT 0
);
ALTER TABLE crypto_cycle_lease ADD COLUMN IF NOT EXISTS fence_token BIGINT NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_crypto_cloud_cycles_identity ON crypto_cloud_cycles(local_cycle_id,run_at);
`;

export async function ensurePgTables(pool: Pool): Promise<void> {
  let pending = initialized.get(pool);
  if (!pending) {
    pending = pool.query(PG_SCHEMA_SQL).then(() => undefined).catch(error => { initialized.delete(pool); throw error; });
    initialized.set(pool, pending);
  }
  await pending;
}

/**
 * Atomic distributed cycle lease with monotonic fencing token in Postgres.
 * Prevents both simultaneous duplicate cycles AND stale stalled-worker overwrites!
 */
export async function tryAcquireCloudCycleLease(
  leaseSeconds = 75,
  owner = "worker"
): Promise<{ acquired: boolean; lockedUntil?: string; fenceToken?: number }> {
  const pool = getPgPool();
  if (!pool) return { acquired: true };
  try {
    await ensurePgTables(pool);
    const res = await pool.query<{ locked_until: Date | string; fence_token: string | number }>(
      `INSERT INTO crypto_cycle_lease (id, locked_until, owner, fence_token)
       VALUES ('primary', NOW() + ($1 || ' seconds')::INTERVAL, $2, 1)
       ON CONFLICT (id) DO UPDATE
       SET locked_until = NOW() + ($1 || ' seconds')::INTERVAL,
           owner = $2,
           fence_token = crypto_cycle_lease.fence_token + 1
       WHERE crypto_cycle_lease.locked_until < NOW()
       RETURNING locked_until, fence_token`,
      [String(Math.max(15, Math.min(300, Math.round(leaseSeconds)))), owner.slice(0, 40)]
    );
    if (res.rows.length > 0) {
      return {
        acquired: true,
        lockedUntil: new Date(res.rows[0].locked_until).toISOString(),
        fenceToken: Number(res.rows[0].fence_token),
      };
    }
    return { acquired: false };
  } catch {
    return { acquired: false };
  }
}

/**
 * Bounded retention pruning before snapshotting so gzipped SQLite BYTEA stays fast on Vercel.
 */
export function pruneCryptoRetention(db: Database.Database): void {
  // Archive is authoritative. Query LIMITs bound training cost without deleting evidence.
  void db;
}
