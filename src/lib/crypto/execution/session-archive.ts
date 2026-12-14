import Database from "better-sqlite3";

/** An explicit reset starts a new session without erasing its predecessor. */
export function archivePaperSession(db: Database.Database, now: string): void {
  db.exec(`CREATE TABLE IF NOT EXISTS paper_session_archives (
    id INTEGER PRIMARY KEY AUTOINCREMENT, archived_at TEXT NOT NULL, payload_json TEXT NOT NULL)`);
  const tables = ["paper_ledger_entries", "paper_postings", "paper_orders", "paper_positions", "paper_equity_history", "paper_autopilot_logs"];
  const payload: Record<string, unknown> = {};
  for (const table of tables) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) {
      payload[table] = db.prepare(`SELECT * FROM ${table}`).all();
    }
  }
  db.prepare("INSERT INTO paper_session_archives (archived_at,payload_json) VALUES (?,?)").run(now, JSON.stringify(payload));
}
