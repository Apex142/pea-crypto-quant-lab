import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type { Pool } from "pg";
import { installDatabaseSnapshot } from "../../db/snapshot-files";
import { openCryptoDatabase } from "./client";
import { ensurePgTables, getPgPool } from "./pg-pool";

type SnapshotBytes = { version: string; compressed: Buffer };
const downloaded = new WeakMap<Pool, SnapshotBytes>();

/** Read the committed snapshot while a cycle holds the writer lock and edits its own copy. */
export async function readCommittedCryptoSnapshot<T>(
  read: (db: Database.Database, updatedAt: string | null) => T,
): Promise<T> {
  const pool = getPgPool();
  if (!pool) throw new Error("Stockage Postgres non configuré.");
  const cached = downloaded.get(pool);
  const load = () => pool.query<{ sqlite_gzip: Buffer | null; version: string; updated_at: Date }>(
    `SELECT CASE WHEN updated_at::text = $1 THEN NULL ELSE sqlite_gzip END AS sqlite_gzip,
            updated_at::text AS version, updated_at
     FROM crypto_sim_snapshots WHERE id='primary'`,
    [cached?.version ?? null],
  );
  const result = await load().catch(async (error: { code?: string }) => {
    if (error.code !== "42P01") throw error;
    await ensurePgTables(pool);
    return load();
  });
  const snapshot = result.rows[0];
  if (!snapshot) downloaded.delete(pool);
  const compressed = snapshot?.sqlite_gzip ?? cached?.compressed;
  const directory = mkdtempSync(join(tmpdir(), "quant-committed-"));
  const file = join(directory, "snapshot.db");
  let db: Database.Database | undefined;
  try {
    if (snapshot) {
      if (!compressed) throw new Error("Copie du portefeuille indisponible.");
      await installDatabaseSnapshot(file, compressed, () => undefined);
      downloaded.set(pool, { version: snapshot.version, compressed });
    }
    db = openCryptoDatabase(file);
    db.pragma("query_only = ON");
    return await read(db, snapshot ? new Date(snapshot.updated_at).toISOString() : null);
  } finally {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
