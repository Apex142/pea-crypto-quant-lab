import nextEnv from "@next/env";
import Database from "better-sqlite3";
import pg from "pg";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";

nextEnv.loadEnvConfig(process.cwd(), false, { info() {}, error() {} });
const directory = path.resolve("data", "backups", `pre-upgrade-${new Date().toISOString().replace(/[:.]/g, "-")}`);
fs.mkdirSync(directory, { recursive: true });
const manifest = { createdAt: new Date().toISOString(), files: [] };
function record(file, source) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    if (db.pragma("quick_check", { simple: true }) !== "ok") throw new Error("Sauvegarde invalide.");
    manifest.files.push({ file: path.basename(file), source, sha256: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") });
  } finally { db.close(); }
}
for (const name of ["crypto-sim.db", "invest.db"]) {
  const original = path.resolve("data", name);
  if (!fs.existsSync(original)) continue;
  const db = new Database(original, { readonly: true, fileMustExist: true });
  try { const file = path.join(directory, name); await db.backup(file); record(file, "local"); }
  finally { db.close(); }
}
const rawUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL;
if (rawUrl) {
  const url = new URL(rawUrl); url.searchParams.set("sslmode", "verify-full");
  const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 15_000 });
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    const result = await client.query("SELECT sqlite_gzip,updated_at FROM crypto_sim_snapshots WHERE id='primary'");
    if (result.rows[0]) {
      const file = path.join(directory, "neon-crypto.db");
      fs.writeFileSync(file, zlib.gunzipSync(result.rows[0].sqlite_gzip, { maxOutputLength: 256 * 1024 * 1024 }), { flag: "wx" });
      record(file, `Neon snapshot ${new Date(result.rows[0].updated_at).toISOString()}`);
    }
    await client.query("COMMIT");
  } finally { await client.end(); }
}
fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2));
console.log(JSON.stringify({ directory, ...manifest }, null, 2));
