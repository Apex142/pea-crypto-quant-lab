import Database from "better-sqlite3";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { compressedDatabase, installDatabaseSnapshot } from "./snapshot-files";
import type { StateContext } from "./state-lock";

/** Prepare before any mutation. The SQLite backup API captures WAL pages too.
 * Failed operations retain both the before-copy and, when possible, the failed state.
 * Restoration runs while the operation lock remains held and invalidates cached handles.
 */
export async function prepareStateRecovery(context: StateContext, getDb: () => Database.Database,
  file: string, close: () => void): Promise<void> {
  context.writeRequested = true;
  if (context.recoveryPrepared) return context.recoveryPrepared;
  context.recoveryPrepared = (async () => {
    const before = await compressedDatabase(getDb());
    const prefix = `${file}.operation-${randomUUID()}`;
    const beforeFile = `${prefix}.before.gz`;
    fs.writeFileSync(beforeFile, before, { flag: "wx" });
    context.commit.push(() => { if (fs.existsSync(beforeFile)) fs.unlinkSync(beforeFile); });
    context.rollback.push(async () => {
      try {
        const failed = await compressedDatabase(getDb());
        fs.writeFileSync(`${prefix}.failed.gz`, failed, { flag: "wx" });
      } catch { /* The before-copy remains available even if a failed-state copy cannot be written. */ }
      await installDatabaseSnapshot(file, before, close);
    });
  })();
  return context.recoveryPrepared;
}
