import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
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

export function installDatabaseSnapshot(file: string, compressed: Buffer, close: () => void): void {
  const bytes = zlib.gunzipSync(compressed, { maxOutputLength: 256 * 1024 * 1024 });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.hydrate-${process.pid}-${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporary, bytes, { flag: "wx" });
    const candidate = new Database(temporary, { readonly: true, fileMustExist: true });
    try {
      if (candidate.pragma("quick_check", { simple: true }) !== "ok") throw new Error("Snapshot SQLite invalide.");
    } finally { candidate.close(); }
    close();
    for (const suffix of ["-wal", "-shm"]) if (fs.existsSync(file + suffix)) fs.unlinkSync(file + suffix);
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}
