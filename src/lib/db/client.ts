import Database from "better-sqlite3";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { SCHEMA_SQL, DEFAULT_ACCOUNTS } from "./schema";
import { eurToMicro } from "../money";

let cachedDb: Database.Database | null = null;

export function getDefaultDbPath(): string {
  if (process.env.PEA_DB_PATH?.trim()) return path.resolve(process.env.PEA_DB_PATH);
  if (process.env.VERCEL === "1" || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    return path.join(os.tmpdir(), "invest.db");
  }
  return path.join(process.cwd(), "data", "invest.db");
}

export function openDatabase(dbPath: string = getDefaultDbPath()): Database.Database {
  if (dbPath !== ":memory:") {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const db = new Database(dbPath);
  db.exec(SCHEMA_SQL);
  initializeAccountsAndDefaults(db);
  return db;
}

export function resetCachedDbConnection(): void {
  cachedDb?.close(); cachedDb = null;
}

export function getDb(): Database.Database {
  if (!cachedDb) {
    cachedDb = openDatabase();
  }
  return cachedDb;
}

/**
 * Executes a write operation inside BEGIN IMMEDIATE with SQLITE_BUSY retries
 * and explicit ROLLBACK on any failure.
 */
export function withImmediateTransaction<T>(
  db: Database.Database,
  fn: () => T,
  maxRetries = 5
): T {
  let attempt = 0;
  while (true) {
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Already rolled back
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
          // Short synchronous backoff for better-sqlite3
        }
        continue;
      }
      throw err;
    }
  }
}

/**
 * Safe WAL-compatible SQLite backup via VACUUM INTO (never raw file copy).
 */
export function backupDatabase(db: Database.Database, targetPath: string): string {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (fs.existsSync(targetPath)) {
    fs.unlinkSync(targetPath);
  }
  const stmt = db.prepare("VACUUM INTO ?");
  stmt.run(targetPath);
  return targetPath;
}

function initializeAccountsAndDefaults(db: Database.Database): void {
  const insertAccount = db.prepare(
    `INSERT OR IGNORE INTO accounts (code, name, category, pocket) VALUES (?, ?, ?, ?)`
  );
  const insertConfig = db.prepare(
    `INSERT OR IGNORE INTO protocol_config (key, value, updated_at) VALUES (?, ?, ?)`
  );

  const now = new Date().toISOString();
  const defaultManifestHash = crypto
    .createHash("sha256")
    .update("V6.2-PEA-BOURSOBANK-HIGH-OCTANE-LIFECYCLE")
    .digest("hex");

  withImmediateTransaction(db, () => {
    for (const acc of DEFAULT_ACCOUNTS) {
      insertAccount.run(acc.code, acc.name, acc.category, acc.pocket);
    }

    const defaults: Record<string, string> = {
      protocol_version: "V6.2",
      broker: "BoursoBank",
      broker_plan: "Découverte",
      pea_opened_date: "2024-06-10",
      pea_5y_date: "2029-06-10",
      min_etf_order_micro: String(eurToMicro(200)),
      glidepath_tier: "A",
      current_phase: "0",
      phase0_gate_passed: "0",
      rv20_promoted: "0",
      fomc_cpi_delay_promoted: "0",
      regime_state: "GREEN",
      manifest_hash: defaultManifestHash,
      fred_api_key: "",
      codex_model: "gpt-5.6-sol",
    };

    for (const [k, v] of Object.entries(defaults)) {
      insertConfig.run(k, v, now);
    }

    // Seed user's initial 646 EUR PEA positions once (idempotent via client_request_id)
    const existingSeed = db
      .prepare("SELECT id FROM ledger_entries WHERE client_request_id = ?")
      .get("SEED_INITIAL_PEA_2024_06_10");

    if (!existingSeed) {
      const seedEntry = db
        .prepare(
          `INSERT INTO ledger_entries (client_request_id, entry_type, trade_date, settlement_date, description, created_at)
           VALUES (?, 'INITIAL_SEED', '2024-06-10', '2024-06-10', ?, ?)`
        )
        .run(
          "SEED_INITIAL_PEA_2024_06_10",
          "État initial PEA BoursoBank (289 € WPEA, 220 € PUST, 137 € ESEH)",
          now
        );

      const entryId = Number(seedEntry.lastInsertRowid);
      const insertPosting = db.prepare(
        `INSERT INTO ledger_postings (entry_id, account_code, debit_micro, credit_micro, asset_isin, qty_delta, unit_price_micro)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );

      // 289 EUR WPEA (~43 shares @ 6.72 EUR), 220 EUR PUST (~3 shares @ 73.33 EUR), 137 EUR ESEH (~5 shares @ 27.40 EUR)
      const wpeaMicro = eurToMicro(289);
      const pustMicro = eurToMicro(220);
      const esehMicro = eurToMicro(137);
      const totalMicro = wpeaMicro + pustMicro + esehMicro; // 646 EUR

      insertPosting.run(entryId, "ASSET_WPEA_CORE", wpeaMicro, 0, "IE0002XZSHO1", 43, Math.round(wpeaMicro / 43));
      insertPosting.run(entryId, "ASSET_PUST_LEGACY", pustMicro, 0, "FR0011871110", 3, Math.round(pustMicro / 3));
      insertPosting.run(entryId, "ASSET_ESEH_LEGACY", esehMicro, 0, "FR0013041530", 5, Math.round(esehMicro / 5));
      insertPosting.run(entryId, "EQUITY_DEPOSITS", 0, totalMicro, null, 0, 0);
    }
  });
}
