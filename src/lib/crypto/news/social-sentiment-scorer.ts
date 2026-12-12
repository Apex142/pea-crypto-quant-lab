/**
 * Codex-Spec Institutional Social Mood & Crowd Positioning Scorer (<= 140 lines):
 * - Negation-aware crypto lexicon: p_i = tanh(sum(a_ij * l_j) / sqrt(1 + n_i)) in [-1, 1]
 * - Separate Hype/Euphoria tracker h_i in [0, 1] (preserves FOMO signal for crowding detection)
 * - Bounded engagement & anti-spam weighting: w_i = q_i * exp(-age/tau) * min(3, 1 + ln(1 + e_i))
 * - Standardized log-ratio cohort divergence D = ln(L_top) - ln(L_global) (never raw subtraction)
 */

export interface RawSocialPost {
  source: string;
  text: string;
  ageHours: number;
  engagement?: number;
  author?: string;
}

export interface CrowdPositioningInput {
  btcGlobalLsRatio: number | null;
  btcTopTraderLsRatio: number | null;
  btcTakerBuySellRatio: number | null;
  ethGlobalLsRatio: number | null;
  ethTopTraderLsRatio: number | null;
}

export interface SocialMoodScoreSummary {
  moodScore: number; // [-1, +1] weighted polarity across deduplicated posts
  hypeScore: number; // [0, 1] retail euphoria / FOMO intensity
  moodLabel: "PANIQUE_EXTREME" | "PEUR" | "NEUTRE" | "OPTIMISTE" | "EUPHORIE_CROWD";
  postsAnalyzed: number;
  uniqueClusters: number;
  effectiveSampleSize: number; // N_eff = (sum w)^2 / sum(w^2)
  cohortDivergenceLog: number; // ln(L_top) - ln(L_global)
  crowdingEuphoriaFlag: boolean; // E = 1: high hype + crowded retail longs -> shrink size
  contrarianPanicCandidate: boolean; // C = 1: deep panic + positive cohort divergence + positive taker flow
  perSourceMood: Record<string, { score: number; count: number }>;
}

const BULL_TOKENS = new Set([
  "bullish", "breakout", "rally", "surge", "soar", "adoption", "etf", "inflow", "inflows",
  "accumulation", "accumulate", "rebound", "recovery", "upgrade", "launch", "partnership",
  "hausse", "rebond", "haussier", "record", "ath", "institutional", "approved", "approval",
]);

const BEAR_TOKENS = new Set([
  "bearish", "crash", "dump", "plunge", "capitulation", "liquidation", "liquidated", "hack",
  "hacked", "exploit", "insolvent", "bankrupt", "bankruptcy", "scam", "rug", "rugpull", "ban",
  "lawsuit", "sec", "outflow", "outflows", "fear", "panic", "selloff", "bleed", "collapse",
  "chute", "krach", "baissier", "panique", "piratage", "faillite", "effondrement",
]);

const HYPE_TOKENS = new Set([
  "moon", "mooning", "100x", "1000x", "lambo", "fomo", "parabolic", "euphoria", "rocket",
  "generational", "allin", "wagmi", "gm", "sendit", "ape", "pump", "exploding", "skyrocket",
]);

const NEGATORS = new Set(["not", "no", "never", "without", "denies", "denied", "pas", "aucun", "jamais", "sans"]);
const SPAM_PATTERNS = /(airdrop|giveaway|free\s*crypto|t\.me\/|whatsapp|dm\s*me|referral|promo\s*code|join\s*my\s*vip|guaranteed\s*profit)/i;

export function scoreSingleSocialPost(text: string): { polarity: number; hype: number; quality: number; normKey: string } {
  const clean = text.replace(/https?:\/\/\S+/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const normKey = clean.toLowerCase().replace(/[^a-z0-9]+/g, " ").slice(0, 64).trim();
  const quality = SPAM_PATTERNS.test(clean) ? 0.1 : clean.length < 18 ? 0.35 : 1.0;

  const tokens = clean.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter(Boolean);
  let polSum = 0;
  let matched = 0;
  let hypeHits = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const negated = (i > 0 && NEGATORS.has(tokens[i - 1])) || (i > 1 && NEGATORS.has(tokens[i - 2]));
    const sign = negated ? -0.75 : 1.0;

    if (BULL_TOKENS.has(tok)) { polSum += 1.0 * sign; matched++; }
    else if (BEAR_TOKENS.has(tok)) { polSum -= 1.0 * sign; matched++; }
    if (HYPE_TOKENS.has(tok) && !negated) hypeHits++;
  }

  const polarity = matched > 0 ? Math.tanh(polSum / Math.sqrt(1 + matched)) : 0;
  const hype = Math.min(1, hypeHits / 2.5);
  return { polarity, hype, quality, normKey };
}

export function aggregateSocialMoodAndPositioning(
  posts: RawSocialPost[],
  positioning: CrowdPositioningInput,
  _trendingCount = 0
): SocialMoodScoreSummary {
  const seen = new Set<string>();
  const authorCounts = new Map<string, number>();
  const sourceBuckets = new Map<string, { wSum: number; wpSum: number; count: number }>();

  let wTotal = 0;
  let wSqTotal = 0;
  let polWeighted = 0;
  let hypeWeighted = 0;
  let uniqueClusters = 0;

  for (const p of posts) {
    if (!p || typeof p.text !== "string") continue;
    const s = scoreSingleSocialPost(p.text);
    if (!s.normKey || seen.has(s.normKey)) continue;

    // Cap per-author dominance when author metadata exists (anti-bot/shill burst protection)
    if (p.author) {
      const authKey = `${p.source}:${p.author.toLowerCase()}`;
      const prevAuth = authorCounts.get(authKey) ?? 0;
      if (prevAuth >= 3) continue;
      authorCounts.set(authKey, prevAuth + 1);
    }

    const safeAgeH = Number.isFinite(p.ageHours) ? Math.max(0, p.ageHours) : 12;
    const safeEng = Number.isFinite(p.engagement) ? Math.max(0, p.engagement ?? 0) : 0;
    const decay = Math.exp(-safeAgeH / 18);
    const engBoost = Math.min(3.0, 1 + Math.log(1 + safeEng));
    const w = s.quality * decay * engBoost;
    if (!Number.isFinite(w) || w <= 0) continue;

    seen.add(s.normKey);
    uniqueClusters++;
    wTotal += w;
    wSqTotal += w * w;
    polWeighted += w * s.polarity;
    hypeWeighted += w * s.hype;

    const sb = sourceBuckets.get(p.source) ?? { wSum: 0, wpSum: 0, count: 0 };
    sb.wSum += w;
    sb.wpSum += w * s.polarity;
    sb.count++;
    sourceBuckets.set(p.source, sb);
  }

  const moodScore = wTotal > 0 ? Number((polWeighted / wTotal).toFixed(3)) : 0;
  const hypeScore = wTotal > 0 ? Number((hypeWeighted / wTotal).toFixed(3)) : 0;
  const effectiveSampleSize = wSqTotal > 0 ? Number(((wTotal * wTotal) / wSqTotal).toFixed(1)) : 0;

  // Standardized log-ratio cohort divergence: ln(L_top) - ln(L_global)
  const gLs = positioning.btcGlobalLsRatio;
  const tLs = positioning.btcTopTraderLsRatio;
  const taker = positioning.btcTakerBuySellRatio;
  const cohortDivergenceLog =
    gLs !== null && tLs !== null && Number.isFinite(gLs) && Number.isFinite(tLs) && gLs > 0 && tLs > 0
      ? Number((Math.log(tLs) - Math.log(gLs)).toFixed(3))
      : 0;

  // Conditional Extreme Gates (Codex-Hardened: require finite confirmation, no feed-shape triggers)
  const crowdingEuphoriaFlag = Boolean(
    (hypeScore >= 0.28 || moodScore >= 0.38) &&
      ((gLs !== null && Number.isFinite(gLs) && gLs >= 2.2) || (hypeScore >= 0.35 && moodScore >= 0.45 && effectiveSampleSize >= 8))
  );
  const contrarianPanicCandidate = Boolean(
    moodScore <= -0.18 && cohortDivergenceLog >= 0.12 && taker !== null && Number.isFinite(taker) && taker >= 1.02
  );

  const moodLabel: SocialMoodScoreSummary["moodLabel"] = crowdingEuphoriaFlag
    ? "EUPHORIE_CROWD"
    : moodScore <= -0.25
    ? "PANIQUE_EXTREME"
    : moodScore <= -0.07
    ? "PEUR"
    : moodScore >= 0.18
    ? "OPTIMISTE"
    : "NEUTRE";

  const perSourceMood: Record<string, { score: number; count: number }> = {};
  for (const [src, b] of sourceBuckets.entries()) {
    perSourceMood[src] = { score: b.wSum > 0 ? Number((b.wpSum / b.wSum).toFixed(3)) : 0, count: b.count };
  }

  return {
    moodScore,
    hypeScore,
    moodLabel,
    postsAnalyzed: posts.length,
    uniqueClusters,
    effectiveSampleSize,
    cohortDivergenceLog,
    crowdingEuphoriaFlag,
    contrarianPanicCandidate,
    perSourceMood,
  };
}
