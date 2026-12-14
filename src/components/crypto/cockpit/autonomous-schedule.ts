export interface AutonomousScheduleInput {
  cadenceMin: number;
  lastRunAtIso: string | null;
  fallbackAnchorMs: number;
}

/** Fixed deadline anchored to the last completed run, also for the 15 minute cadence. */
export function nextAutonomousRunAt({ cadenceMin, lastRunAtIso, fallbackAnchorMs }: AutonomousScheduleInput): number {
  const parsedLastRun = lastRunAtIso ? Date.parse(lastRunAtIso) : NaN;
  const anchor = Number.isFinite(parsedLastRun) ? parsedLastRun : fallbackAnchorMs;
  const cadence = Number.isFinite(cadenceMin) ? Math.max(1, Math.min(60, cadenceMin)) : 5;
  return anchor + cadence * 60_000;
}

export function autonomousCountdownSec(deadlineMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
}

export async function patchAutonomousControl(patch: { enabled?: boolean; brain?: string; cadenceMin?: number }) {
  const response = await fetch("/api/crypto/autonomous", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error ?? `Erreur sauvegarde HTTP ${response.status}`);
  return payload.controlState;
}
