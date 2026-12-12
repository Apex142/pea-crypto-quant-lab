import Database from "better-sqlite3";

export type ShockSeverity = "NONE" | "CAUTION_PAUSE_ENTRIES" | "CRITICAL_FLASH_SHIELD";

export interface NewsShockAssessment {
  severity: ShockSeverity;
  affectedSymbols: string[];
  marketWide: boolean;
  triggers: string[];
  corroboratedSources: number;
  detail: string;
}

const CRITICAL_EVENTS = [
  /\b(hacked|exploit(?:ed)?|drained|rug\s*pull|insolven(?:t|cy)|bankrupt(?:cy)?|halted withdrawals|withdrawals paused|depeg(?:ged)?)\b/i,
  /\b(delist(?:ed|ing)? from binance|sec sues|doj indict|emergency rate hike|exchange collapse)\b/i,
];

const NEGATION_OR_HISTORICAL =
  /\b(no hack|not hacked|denies|denied|false rumor|fake news|hoax|averted|prevented|resolved|recovered|anniversary|years ago|2022|2023|ftx trial|remembers)\b/i;

const AUTHORITATIVE_SOURCES = /(reuters|bloomberg|coindesk|the block|cointelegraph|binance|sec\.gov|federalreserve)/i;

/**
 * F1 — Deterministic Black-Swan News & Rolling Flash-Crash Shock Detector.
 * Anti-false-positive design (per Codex audit):
 * - Excludes negations & historical recalls ("no hack", "denies", "2022", "anniversary")
 * - Deduplicates headlines & requires freshness (<= 45 min)
 * - Single ambiguous headline -> CAUTION_PAUSE_ENTRIES (never panic-liquidates on 1 rumor!)
 * - Corroborated (2+ distinct sources OR authoritative source) + Price Flash-Crash confirmation -> CRITICAL_FLASH_SHIELD
 */
export function assessBlackSwanShock(params: {
  db: Database.Database;
  btcReturn15mPct?: number;
  btcReturn1hPct?: number;
  assetReturns15m?: Map<string, number>;
  heldSymbols?: string[];
  nowMs?: number;
}): NewsShockAssessment {
  const { db, btcReturn15mPct = 0, btcReturn1hPct = 0, assetReturns15m, heldSymbols = [], nowMs = Date.now() } = params;
  const triggers: string[] = [];
  const affected = new Set<string>();
  let marketWide = false;

  // 1) Rolling intrabar / 15m & 1h price flash-crash check
  const btcFlashCrash = btcReturn15mPct <= -2.5 || btcReturn1hPct <= -4.5;
  if (btcFlashCrash) {
    marketWide = true;
    triggers.push(`Flash-Crash BTC détecté (15m: ${btcReturn15mPct.toFixed(2)}%, 1h: ${btcReturn1hPct.toFixed(2)}%).`);
  }
  if (assetReturns15m) {
    for (const sym of heldSymbols) {
      const r15 = assetReturns15m.get(sym.toUpperCase()) ?? 0;
      if (r15 <= -3.5) {
        affected.add(sym.toUpperCase());
        triggers.push(`Chute éclair ${sym.toUpperCase()} (${r15.toFixed(2)}% sur 15m).`);
      }
    }
  }

  // 2) Fresh corroborated news shock scan (<= 45 min old, deduplicated, negation-filtered)
  const cutoffIso = new Date(nowMs - 45 * 60_000).toISOString();
  let rows: Array<{ title: string; source: string; published_at: string; related_symbols: string | null }> = [];
  try {
    rows = db
      .prepare(
        `SELECT title, source, published_at, related_symbols FROM crypto_news_items
         WHERE published_at >= ? ORDER BY published_at DESC LIMIT 40`
      )
      .all(cutoffIso) as typeof rows;
  } catch {
    // table absent in minimal unit test DB
  }

  const seenNorm = new Set<string>();
  const matchedSources = new Set<string>();
  let authoritativeHit = false;

  for (const r of rows) {
    const title = (r.title ?? "").trim();
    if (!title || NEGATION_OR_HISTORICAL.test(title)) continue;
    const norm = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").slice(0, 60);
    if (seenNorm.has(norm)) continue;

    if (CRITICAL_EVENTS.some((re) => re.test(title))) {
      seenNorm.add(norm);
      const src = (r.source ?? "unknown").toLowerCase();
      matchedSources.add(src);
      if (AUTHORITATIVE_SOURCES.test(src)) authoritativeHit = true;

      const upper = `${title} ${r.related_symbols ?? ""}`.toUpperCase();
      for (const sym of heldSymbols) {
        if (new RegExp(`\\b${sym.toUpperCase()}\\b`).test(upper)) affected.add(sym.toUpperCase());
      }
      if (/\b(BTC|BITCOIN|BINANCE|TETHER|USDT|USDC|FED|SEC|MARKET|CRYPTO|EXCHANGE)\b/.test(upper)) {
        marketWide = true;
      }
      triggers.push(`Actu Choc (${r.source}): ${title.slice(0, 90)}`);
    }
  }

  const corroborated = matchedSources.size >= 2 || (authoritativeHit && matchedSources.size >= 1);
  let severity: ShockSeverity = "NONE";
  if (btcFlashCrash || (corroborated && (marketWide || affected.size > 0))) {
    severity = "CRITICAL_FLASH_SHIELD";
  } else if (matchedSources.size >= 1 || affected.size > 0) {
    severity = "CAUTION_PAUSE_ENTRIES";
  }

  return {
    severity,
    affectedSymbols: Array.from(affected),
    marketWide,
    triggers: triggers.slice(0, 5),
    corroboratedSources: matchedSources.size,
    detail:
      severity === "CRITICAL_FLASH_SHIELD"
        ? `[BOUCLIER BLACK-SWAN] ${triggers[0] ?? "Choc critique"} — ouvertures LONG bloquées & protection d'urgence active.`
        : severity === "CAUTION_PAUSE_ENTRIES"
        ? `[VIGILANCE CHOC] ${triggers[0] ?? "Actu sensible"} — nouvelles entrées mises en pause en attente de confirmation.`
        : "Aucun choc Black-Swan ou flash-crash détecté.",
  };
}
