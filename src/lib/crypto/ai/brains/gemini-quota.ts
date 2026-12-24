import { createHash } from "node:crypto";
import type Database from "better-sqlite3";

type Pause = { until: number; reason: string };
const STATE_KEY = "gemini_availability";
const MINUTE = 60_000;
const PACIFIC_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", dateStyle: "short" });

export interface GeminiAvailability {
  keyId: string;
  projectPause?: Pause;
  modelPauses: Record<string, Pause>;
  workingModels: Partial<Record<"text" | "json", string>>;
  catalog?: { models: string[]; expiresAt: number };
  premiumRequests?: { day: string; lastAt: number; counts: Record<string, number> };
}

export function geminiQuotaDay(now: number): string {
  return PACIFIC_DAY.format(now);
}

export function geminiKeyId(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

export function readGeminiAvailability(apiKey: string, db?: Database.Database): GeminiAvailability {
  const keyId = geminiKeyId(apiKey);
  const row = db?.prepare("SELECT value FROM crypto_config WHERE key = ?").get(STATE_KEY) as { value: string } | undefined;
  if (row) {
    try {
      const state = JSON.parse(row.value) as GeminiAvailability;
      if (state.keyId === keyId && state.modelPauses && state.workingModels) return state;
    } catch { /* Rebuild invalid metadata on the next provider response. */ }
  }
  return { keyId, modelPauses: {}, workingModels: {} };
}

export function saveGeminiAvailability(state: GeminiAvailability, db?: Database.Database): void {
  if (!db) return;
  const now = Date.now();
  const pending = Object.entries(state.modelPauses).filter(([, pause]) => pause.until > now);
  const saved = { ...state, modelPauses: Object.fromEntries(pending),
    projectPause: state.projectPause && state.projectPause.until > now ? state.projectPause : undefined };
  db.prepare(`INSERT INTO crypto_config (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    WHERE value <> excluded.value`).run(STATE_KEY, JSON.stringify(saved), new Date(now).toISOString());
}

export function nextPacificMidnight(now: number): number {
  const today = PACIFIC_DAY.format(now);
  let low = Math.floor(now / MINUTE);
  let high = low + 26 * 60;
  while (high - low > 1) {
    const middle = Math.floor((high + low) / 2);
    if (PACIFIC_DAY.format(middle * MINUTE) === today) low = middle;
    else high = middle;
  }
  return high * MINUTE;
}

interface QuotaDetail {
  "@type"?: string;
  retryDelay?: string;
  violations?: Array<{ quotaId?: string; quotaMetric?: string; quotaValue?: string | number; quotaDimensions?: Record<string, string> }>;
}

export function readGeminiPause(status: number, header: string | null, body: string, now: number) {
  if (status === 402) return {
    projectWide: true,
    pause: { until: now + 60 * MINUTE, reason: "crédits Gemini épuisés (HTTP 402)" },
  };
  if (status !== 429) return null;
  let details: QuotaDetail[] = [];
  try {
    const data = JSON.parse(body);
    if (Array.isArray(data?.error?.details)) {
      details = data.error.details.filter((detail: QuotaDetail | null) => typeof detail?.["@type"] === "string");
    }
  } catch { /* A bare 429 still needs a cooldown. */ }
  const violations = details.filter((detail) => detail["@type"]?.endsWith("QuotaFailure")).flatMap((detail) =>
    Array.isArray(detail.violations) ? detail.violations.filter(Boolean) : []);
  const identifier = (v: (typeof violations)[number]) => `${v.quotaId ?? ""} ${v.quotaMetric ?? ""}`;
  const projectViolations = violations.filter((v) => /project|spend|billing/i.test(identifier(v)) &&
    !Object.keys(v.quotaDimensions ?? {}).some((key) => /model/i.test(key)) && !/model/i.test(identifier(v)));
  const projectWide = projectViolations.length > 0 || violations.length === 0;
  const relevant = projectWide ? projectViolations : violations;
  const daily = relevant.some((v) => /per.?day|daily|\/day/i.test(identifier(v)));
  const inactive = relevant.some((v) => v.quotaValue === "0" || v.quotaValue === 0);
  const retryValue = details.find((detail) => detail["@type"]?.endsWith("RetryInfo"))?.retryDelay;
  const retryDelay = typeof retryValue === "string" && /^\d+(\.\d+)?s$/.test(retryValue) ? Number(retryValue.slice(0, -1)) * 1000 : 0;
  const retryHeader = header && /^\d+$/.test(header.trim()) ? Number(header) * 1000 : header ? Date.parse(header) - now : 0;
  const serverDelay = Math.max(Number.isFinite(retryDelay) ? retryDelay : 0, Number.isFinite(retryHeader) ? retryHeader : 0);
  const estimatedUntil = inactive ? now + 6 * 60 * MINUTE : daily ? nextPacificMidnight(now) : now + (serverDelay > 0 ? 0 : 15 * MINUTE);
  const until = Math.max(now + 1000, now + serverDelay, estimatedUntil);
  const reason = inactive ? "quota Gemini à zéro (HTTP 429)" : daily ? "quota journalier Gemini atteint (HTTP 429)" : "limite Gemini atteinte (HTTP 429)";
  return { projectWide, pause: { until, reason } };
}

export class GeminiPausedError extends Error {
  constructor(readonly pause: Pause) {
    const localTime = new Intl.DateTimeFormat("fr-FR", {
      timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).format(pause.until);
    super(`${pause.reason}. Prochaine tentative à partir du ${localTime} (Paris).`);
    this.name = "GeminiPausedError";
  }
}
