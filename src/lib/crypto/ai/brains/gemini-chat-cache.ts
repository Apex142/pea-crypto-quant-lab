import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
const KEY = "gemini_chat_exact_cache_v1";
const TTL_MS = 5 * 60_000;

function promptHash(prompt: string): string { return createHash("sha256").update(prompt).digest("hex"); }
export function readExactGeminiChat(db: Database.Database, prompt: string, now = Date.now()): string | null {
  const row = db.prepare("SELECT value FROM crypto_config WHERE key=?").get(KEY) as { value:string } | undefined;
  try {
    const item = row && JSON.parse(row.value) as { hash:string; reply:string; at:number };
    return item && item.hash === promptHash(prompt) && typeof item.reply === "string" && now >= item.at && now-item.at < TTL_MS ? item.reply : null;
  } catch { return null; }
}
export function saveExactGeminiChat(db: Database.Database, prompt: string, reply: string, now = Date.now()): void {
  db.prepare(`INSERT INTO crypto_config(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
    .run(KEY, JSON.stringify({ hash:promptHash(prompt), reply:reply.slice(0,500), at:now }), new Date(now).toISOString());
}
