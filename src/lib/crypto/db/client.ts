import Database from "better-sqlite3";
import fs from "fs";
import os from "os";
import path from "path";
import { CRYPTO_SCHEMA_SQL, DEFAULT_CRYPTO_WATCHLIST, DEFAULT_PAPER_ACCOUNTS } from "./schema";

let cachedCryptoDb: Database.Database | null = null;

export const MICRO_SCALE = 1_000_000;
export const ATOMIC_SCALE = 100_000_000n; // 1e8 atomic units per coin

export function usdToMicro(usd: number): number {
  return Math.round(usd * MICRO_SCALE);
}

export function microToUsd(micro: number): number {
  return micro / MICRO_SCALE;
}

export function floatToAtomic(qty: number): string {
  if (!Number.isFinite(qty) || qty === 0) return "0";
  const scaled = Math.round(qty * 1e8);
  return BigInt(scaled).toString();
}

export function atomicToFloat(atomic: string): number {
  try {
    return Number(BigInt(atomic)) / 1e8;
  } catch {
    return 0;
  }
}

/**
 * Physically isolated path: NEVER touches data/invest.db (PEA).
 * On Vercel Serverless (read-only /var/task), writes cleanly to os.tmpdir()
 * and syncs with Neon/Supabase Postgres via cloud-sync.ts.
 */
export function getCryptoDbPath(): string {
  if (process.env.VERCEL === "1" || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    return path.join(os.tmpdir(), "crypto-sim.db");
  }
  return path.join(process.cwd(), "data", "crypto-sim.db");
}

export function resetCachedCryptoDbConnection(): void {
  if (cachedCryptoDb) {
    try {
      cachedCryptoDb.close();
    } catch {
      // ignore
    }
    cachedCryptoDb = null;
  }
}

export function openCryptoDatabase(dbPath: string = getCryptoDbPath()): Database.Database {
  if (dbPath !== ":memory:") {
    const resolved = path.resolve(dbPath);
    if (resolved.toLowerCase().endsWith("invest.db")) {
      throw new Error("VIOLATION D'ISOLATION : crypto-sim ne peut jamais ouvrir invest.db.");
    }
    const dir = path.dirname(resolved);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const db = new Database(dbPath);
  db.exec(CRYPTO_SCHEMA_SQL);
  ensureCryptoColumnUpgrades(db);
  initializeCryptoDefaults(db);
  return db;
}

function ensureCryptoColumnUpgrades(db: Database.Database): void {
  try {
    db.exec("ALTER TABLE paper_ai_agent_cycles ADD COLUMN mascot_line TEXT NOT NULL DEFAULT ''");
  } catch {
    // Column already exists
  }
  try {
    db.exec("ALTER TABLE paper_positions ADD COLUMN direction TEXT NOT NULL DEFAULT 'LONG'");
  } catch {
    // Column already exists
  }
  // Safe migration check for legacy DBs lacking SHORT/COVER in paper_orders CHECK constraint.
  // Never drop data silently unless explicitly authorized via ALLOW_CRYPTO_DESTRUCTIVE_MIGRATION=1.
  const ordSql =
    (
      db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='paper_orders'").get() as
        | { sql?: string }
        | undefined
    )?.sql ?? "";
  if (ordSql && !ordSql.includes("SHORT")) {
    if (process.env.ALLOW_CRYPTO_DESTRUCTIVE_MIGRATION === "1") {
      db.exec(`
        PRAGMA foreign_keys = OFF;
        DROP TABLE IF EXISTS paper_postings;
        DROP TABLE IF EXISTS paper_ledger_entries;
        DROP TABLE IF EXISTS paper_orders;
        DROP TABLE IF EXISTS paper_positions;
        DROP TABLE IF EXISTS paper_ml_experiences;
        PRAGMA foreign_keys = ON;
      `);
      db.exec(CRYPTO_SCHEMA_SQL);
    } else {
      console.warn(
        "[crypto-db] Legacy paper_orders schema detected (missing SHORT/COVER). Set ALLOW_CRYPTO_DESTRUCTIVE_MIGRATION=1 to reset paper tables."
      );
    }
  }
}

export function getCryptoDb(): Database.Database {
  if (!cachedCryptoDb) {
    cachedCryptoDb = openCryptoDatabase();
  }
  return cachedCryptoDb;
}

export function withCryptoTransaction<T>(db: Database.Database, fn: () => T, maxRetries = 5): T {
  let attempt = 0;
  while (true) {
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore
        }
        throw err;
      }
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      if ((code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") && attempt < maxRetries) {
        attempt++;
        const waitMs = 25 * Math.pow(2, attempt);
        const start = Date.now();
        while (Date.now() - start < waitMs) {
          // brief sync backoff
        }
        continue;
      }
      throw err;
    }
  }
}

function initializeCryptoDefaults(db: Database.Database): void {
  const now = new Date().toISOString();

  withCryptoTransaction(db, () => {
    const insAcc = db.prepare(
      `INSERT OR IGNORE INTO paper_accounts (code, name, category) VALUES (?, ?, ?)`
    );
    for (const acc of DEFAULT_PAPER_ACCOUNTS) {
      insAcc.run(acc.code, acc.name, acc.category);
    }

    const insCfg = db.prepare(
      `INSERT OR IGNORE INTO crypto_config (key, value, updated_at) VALUES (?, ?, ?)`
    );
    const defaults: Record<string, string> = {
      engine_version: "CRYPTO-SIM-2.0",
      mode: "SIMULATION_ONLY",
      initial_virtual_usd: "100",
      max_risk_per_trade_pct: "3.5",
      max_asset_weight_pct: "45.0",
      max_drawdown_pause_pct: "35.0",
      maker_fee_bps: "10",
      taker_fee_bps: "10",
      half_spread_bps: "5",
      codex_model: "gpt-5.6-sol",
    };
    for (const [k, v] of Object.entries(defaults)) {
      insCfg.run(k, v, now);
    }

    const insAsset = db.prepare(
      `INSERT OR IGNORE INTO crypto_assets
       (asset_key, symbol, name, chain, contract, coingecko_id, binance_symbol, yahoo_symbol, market_cap_rank, updated_at)
       VALUES (?, ?, ?, 'native', '-', ?, ?, ?, ?, ?)`
    );
    const insWatch = db.prepare(
      `INSERT OR IGNORE INTO crypto_watchlist (asset_key, sort_rank, notes, added_at)
       VALUES (?, ?, 'Watchlist initiale', ?)`
    );
    for (const item of DEFAULT_CRYPTO_WATCHLIST) {
      insAsset.run(
        item.assetKey,
        item.symbol,
        item.name,
        item.coingeckoId,
        item.binanceSymbol,
        item.yahooSymbol,
        item.rank,
        now
      );
      insWatch.run(item.assetKey, item.rank, now);
    }

    // Seed 100 USD virtual paper capital once (double-entry balanced)
    const existingAny = db.prepare("SELECT COUNT(*) AS c FROM paper_ledger_entries").get() as { c: number };

    if (existingAny.c === 0) {
      const seedMicro = usdToMicro(100);
      const entryRes = db
        .prepare(
          `INSERT INTO paper_ledger_entries (client_request_id, entry_type, executed_at, description, created_at)
           VALUES ('SEED_PAPER_VIRTUAL_100_USD', 'INITIAL_VIRTUAL_SEED', ?, 'Capital virtuel initial Simulation (100 $)', ?)`
        )
        .run(now, now);
      const entryId = Number(entryRes.lastInsertRowid);
      const insPost = db.prepare(
        `INSERT INTO paper_postings (entry_id, account_code, debit_micro, credit_micro, asset_key, qty_atomic_delta, unit_price_usd)
         VALUES (?, ?, ?, ?, NULL, '0', 0)`
      );
      insPost.run(entryId, "PAPER_CASH_USD", seedMicro, 0);
      insPost.run(entryId, "PAPER_VIRTUAL_EQUITY", 0, seedMicro);
    }
  });
}
