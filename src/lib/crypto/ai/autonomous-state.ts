import Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";

export type AutonomousBrainMode = "AUTO" | "CODEX" | "GEMINI" | "QUANT";

export interface AutonomousControlState {
  enabled: boolean;
  brain: AutonomousBrainMode;
  cadenceMin: number;
  startedAt: string | null;
  lastRunAt: string | null;
}

function getCfg(db: Database.Database, key: string): string | null {
  const row = db.prepare("SELECT value FROM crypto_config WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function setCfg(db: Database.Database, key: string, value: string, now: string): void {
  db.prepare(
    `INSERT INTO crypto_config (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, value, now);
}

export function getAutonomousControlState(db: Database.Database): AutonomousControlState {
  const enabled = getCfg(db, "autonomous_enabled") === "1";
  const rawBrain = getCfg(db, "autonomous_brain") ?? "AUTO";
  const brain: AutonomousBrainMode = (["AUTO", "CODEX", "GEMINI", "QUANT"].includes(rawBrain)
    ? rawBrain
    : "AUTO") as AutonomousBrainMode;
  const rawCadence = Number(getCfg(db, "autonomous_cadence_min") ?? "5");
  const cadenceMin = Number.isFinite(rawCadence) && rawCadence >= 1 && rawCadence <= 60 ? rawCadence : 5;
  const startedAt = getCfg(db, "autonomous_started_at");
  const lastRunAt = getCfg(db, "autonomous_last_run_at");
  return { enabled, brain, cadenceMin, startedAt, lastRunAt };
}

export function setAutonomousControlState(
  db: Database.Database,
  patch: Partial<{
    enabled: boolean;
    brain: AutonomousBrainMode;
    cadenceMin: number;
    lastRunAt: string;
    lastSignals: unknown[];
  }>
): AutonomousControlState {
  const now = new Date().toISOString();
  withCryptoTransaction(db, () => {
    if (typeof patch.enabled === "boolean") {
      setCfg(db, "autonomous_enabled", patch.enabled ? "1" : "0", now);
      if (patch.enabled) {
        const existingStart = getCfg(db, "autonomous_started_at");
        if (!existingStart) setCfg(db, "autonomous_started_at", now, now);
      }
    }
    if (patch.brain && ["AUTO", "CODEX", "GEMINI", "QUANT"].includes(patch.brain)) {
      setCfg(db, "autonomous_brain", patch.brain, now);
    }
    if (typeof patch.cadenceMin === "number" && Number.isFinite(patch.cadenceMin)) {
      const clamped = Math.max(1, Math.min(60, Math.round(patch.cadenceMin)));
      setCfg(db, "autonomous_cadence_min", String(clamped), now);
    }
    if (patch.lastRunAt) {
      setCfg(db, "autonomous_last_run_at", patch.lastRunAt, now);
    }
    if (Array.isArray(patch.lastSignals)) {
      setCfg(db, "autonomous_last_signals_json", JSON.stringify(patch.lastSignals.slice(0, 15)), now);
    }
  });
  return getAutonomousControlState(db);
}

export function getPersistedScannerSignals(db: Database.Database): unknown[] {
  const raw = getCfg(db, "autonomous_last_signals_json");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
