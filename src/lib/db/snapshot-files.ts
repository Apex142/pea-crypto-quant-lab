import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import zlib from "node:zlib";

/** SQLite backup API includes committed WAL pages, unlike a raw main-file copy. */
export async function compressedDatabase(db: Database.Database): Promise<Buffer> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "quant-snapshot-"));
  const file = path.join(directory, "snapshot.db");
  try {
    await db.backup(file);
    return zlib.gzipSync(fs.readFileSync(file));
  } finally {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(directory);
  }
}

export async function installDatabaseSnapshot(file: string, compressed: Buffer, close: () => void): Promise<void> {
  const bytes = zlib.gunzipSync(compressed, { maxOutputLength: 256 * 1024 * 1024 });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "quant-restore-"));
  const temporary = path.join(directory, "snapshot.db");
  let candidate: Database.Database | undefined;
  try {
    fs.writeFileSync(temporary, bytes, { flag: "wx" });
    candidate = new Database(temporary, { readonly: true, fileMustExist: true });
    if (candidate.pragma("quick_check", { simple: true }) !== "ok" || candidate.pragma("page_count", { simple: true }) === 0) {
      throw new Error("Snapshot SQLite invalide.");
    }
    close();
    // Let SQLite replace the contents in a transaction, including any active WAL.
    const target = path.resolve(file);
    const timeoutAt = performance.now() + 5000;
    const timeoutMessage = "La restauration SQLite est bloquée ou a dépassé le délai. Réessaie dans quelques secondes.";
    do {
      try {
        const result = await candidate.backup(target, {
          progress() {
            if (performance.now() >= timeoutAt) {
              throw new Error(timeoutMessage);
            }
            return 100;
          },
        });
        // A busy first step can return zero pages in better-sqlite3 11.
        if (result.totalPages > 0) return;
      } catch (error) {
        const code = (error as { code?: string })?.code ?? "";
        if (!/^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) throw error;
      }
      await delay(50);
    } while (performance.now() < timeoutAt);
    throw new Error(timeoutMessage);
  } finally {
    candidate?.close();
    try { fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch { console.warn("[snapshot] Nettoyage de la copie temporaire différé."); }
  }
}
