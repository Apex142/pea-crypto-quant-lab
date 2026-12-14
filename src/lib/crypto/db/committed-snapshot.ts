import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { installDatabaseSnapshot } from "../../db/snapshot-files";
import { openCryptoDatabase } from "./client";
import { ensurePgTables, getPgPool } from "./pg-pool";

/** Read the committed snapshot while a cycle holds the writer lock and edits its own copy. */
export async function readCommittedCryptoSnapshot<T>(
  read: (db: Database.Database, updatedAt: string | null) => T,
): Promise<T> {
  const pool = getPgPool();
  if (!pool) throw new Error("Stockage Postgres non configuré.");
  const load = () => pool.query<{ sqlite_gzip: Buffer; updated_at: Date }>(
    "SELECT sqlite_gzip, updated_at FROM crypto_sim_snapshots WHERE id='primary'",
  );
  const result = await load().catch(async (error: { code?: string }) => {
    if (error.code !== "42P01") throw error;
    await ensurePgTables(pool);
    return load();
  });
  const snapshot = result.rows[0];
  const directory = mkdtempSync(join(tmpdir(), "quant-committed-"));
  const file = join(directory, "snapshot.db");
  let db: Database.Database | undefined;
  try {
    if (snapshot) installDatabaseSnapshot(file, snapshot.sqlite_gzip, () => undefined);
    db = openCryptoDatabase(file);
    db.pragma("query_only = ON");
    return await read(db, snapshot ? new Date(snapshot.updated_at).toISOString() : null);
  } finally {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
