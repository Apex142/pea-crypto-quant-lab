import { OHLCVBar } from "../data/market";

export interface CanarySignal {
  id: string;
  label: string;
  pair: string;
  value: number | null;
  change20dPct: number | null;
  status: "SAIN" | "NEUTRE" | "TENDU" | "INDISPONIBLE";
  explanation: string;
}

export interface PeaMomentumRow {
  ticker: string;
  name: string;
  isin: string;
  lastClose: number | null;
  ret1m: number | null;
  ret3m: number | null;
  ret6m: number | null;
  ret12m: number | null;
  drawdown52w: number | null;
  compositeScore: number | null;
}

export interface TensionIndexResult {
  score0To100: number | null; // Strictly NOT a probability (%) — composite tension index 0..100
  label: "CALME" | "MODÉRÉ" | "TENDU" | "STRESS ÉLEVÉ" | "INDISPONIBLE";
  components: Array<{
    name: string;
    weight: number;
    rawValue: string;
    contribution: number;
  }>;
  disclaimer: string;
}

export interface CrashScenarioRow {
  capitalLabel: string;
  capitalEur: number;
  shock20: { lossEur: number; remainingEur: number };
  shock35: { lossEur: number; remainingEur: number };
  shock50: { lossEur: number; remainingEur: number };
}

export interface DailyDecisionBanner {
  tone: "GREEN" | "AMBER" | "RED";
  actionBadge: string;
  oneSentence: string;
  subNote: string;
  whyNotTodayTitle: string;
  whyNotTodayReasons: string[];
  whyTargetDayTitle: string;
  whyTargetDayReasons: string[];
}

function ratioSeries(a: OHLCVBar[], b: OHLCVBar[]): Array<{ date: string; val: number }> {
  const bMap = new Map(b.map((x) => [x.date, x.close]));
  const out: Array<{ date: string; val: number }> = [];
  for (const x of a) {
    const bv = bMap.get(x.date);
    if (bv && bv > 0 && x.close > 0) {
      out.push({ date: x.date, val: x.close / bv });
    }
  }
  return out;
}

function pctChangeLookback(series: number[], lookback: number): number | null {
  if (series.length <= lookback) return null;
  const now = series[series.length - 1];
  const prev = series[series.length - 1 - lookback];
  if (!prev || prev <= 0) return null;
  return (now - prev) / prev;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function computeSmartMoneyCanaries(
  seriesByTicker: Record<string, OHLCVBar[]>
): CanarySignal[] {
  const vixR = ratioSeries(seriesByTicker["^VIX"] ?? [], seriesByTicker["^VIX3M"] ?? []);
  const hygR = ratioSeries(seriesByTicker["HYG"] ?? [], seriesByTicker["IEF"] ?? []);
  const rspR = ratioSeries(seriesByTicker["RSP"] ?? [], seriesByTicker["SPY"] ?? []);
  const xlyR = ratioSeries(seriesByTicker["XLY"] ?? [], seriesByTicker["XLP"] ?? []);
  const copR = ratioSeries(seriesByTicker["HG=F"] ?? [], seriesByTicker["GC=F"] ?? []);

  const buildCanary = (
    id: string,
    label: string,
    pair: string,
    ser: Array<{ date: string; val: number }>,
    invertAlert: boolean,
    explanation: string,
    hardThreshold?: number
  ): CanarySignal => {
    if (ser.length < 2) {
      return { id, label, pair, value: null, change20dPct: null, status: "INDISPONIBLE", explanation };
    }
    const vals = ser.map((s) => s.val);
    const cur = vals[vals.length - 1];
    const chg20 = pctChangeLookback(vals, 20);

    let status: CanarySignal["status"] = "NEUTRE";
    if (hardThreshold !== undefined) {
      status = cur >= hardThreshold ? "TENDU" : cur <= hardThreshold * 0.9 ? "SAIN" : "NEUTRE";
    } else if (chg20 !== null) {
      const bad = invertAlert ? chg20 > 0.02 : chg20 < -0.02;
      const good = invertAlert ? chg20 < -0.01 : chg20 > 0.01;
      status = bad ? "TENDU" : good ? "SAIN" : "NEUTRE";
    }

    return {
      id,
      label,
      pair,
      value: Number(cur.toFixed(4)),
      change20dPct: chg20 !== null ? Number((chg20 * 100).toFixed(2)) : null,
      status,
      explanation,
    };
  };

  return [
    buildCanary(
      "vix_term",
      "Panique Court Terme",
      "VIX / VIX3M",
      vixR,
      true,
      "> 1,00 = Backwardation (les pros paient cher la protection immédiate).",
      1.0
    ),
    buildCanary(
      "credit",
      "Crédit Obligataire",
      "HYG / IEF",
      hygR,
      false,
      "Baisse = stress sur la dette des entreprises (signale souvent les crises avant les actions)."
    ),
    buildCanary(
      "breadth",
      "Largeur de Marché",
      "RSP / SPY",
      rspR,
      false,
      "Hausse = le marché monte largement, pas seulement grâce à 5 méga-caps."
    ),
    buildCanary(
      "risk_appetite",
      "Appétit au Risque",
      "XLY / XLP",
      xlyR,
      false,
      "Consommation cyclique vs défensive : montre si les gérants jouent l'attaque ou la défense."
    ),
    buildCanary(
      "growth",
      "Croissance Mondiale",
      "Cuivre / Or",
      copR,
      false,
      "Dr. Copper vs Or refuge : baromètre de la dynamique industrielle mondiale."
    ),
  ];
}

const PEA_MOMENTUM_UNIVERSE: Array<{ ticker: string; name: string; isin: string }> = [
  { ticker: "WPEA.PA", name: "iShares MSCI World PEA", isin: "IE0002XZSHO1" },
  { ticker: "CL2.PA", name: "Amundi MSCI USA 2x", isin: "FR0010755611" },
  { ticker: "LQQ.PA", name: "Amundi Nasdaq-100 2x (Shadow)", isin: "FR0010342592" },
  { ticker: "ESE.PA", name: "BNP S&P 500 PEA", isin: "FR0011550185" },
  { ticker: "PUST.PA", name: "Amundi Nasdaq-100 PEA", isin: "FR0011871110" },
  { ticker: "ETZ.PA", name: "BNP STOXX Europe 600 PEA", isin: "FR0011550193" },
  { ticker: "PAEEM.PA", name: "Amundi Marchés Émergents PEA", isin: "FR0013412020" },
  { ticker: "TPXE.PA", name: "Amundi Japon TOPIX PEA", isin: "LU1681038243" },
  { ticker: "PINR.PA", name: "Amundi Inde PEA", isin: "FR0011869320" },
];

export function computePeaMomentumRanking(
  seriesByTicker: Record<string, OHLCVBar[]>
): PeaMomentumRow[] {
  const rows: PeaMomentumRow[] = PEA_MOMENTUM_UNIVERSE.map((meta) => {
    const bars = seriesByTicker[meta.ticker] ?? [];
    if (bars.length < 22) {
      return {
        ...meta,
        lastClose: bars.length ? Number(bars[bars.length - 1].close.toFixed(2)) : null,
        ret1m: null,
        ret3m: null,
        ret6m: null,
        ret12m: null,
        drawdown52w: null,
        compositeScore: null,
      };
    }
    const closes = bars.map((b) => b.close);
    const cur = closes[closes.length - 1];
    const ret1m = pctChangeLookback(closes, 21);
    const ret3m = pctChangeLookback(closes, 63);
    const ret6m = pctChangeLookback(closes, 126);
    const ret12m = pctChangeLookback(closes, 252);
    const high52w = Math.max(...closes.slice(-252));
    const drawdown52w = (cur - high52w) / high52w;

    const valid = [ret1m, ret3m, ret6m, ret12m].filter((x): x is number => x !== null);
    const compositeScore =
      valid.length > 0 ? Number(((valid.reduce((a, b) => a + b, 0) / valid.length) * 100).toFixed(1)) : null;

    return {
      ...meta,
      lastClose: Number(cur.toFixed(2)),
      ret1m: ret1m !== null ? Number((ret1m * 100).toFixed(1)) : null,
      ret3m: ret3m !== null ? Number((ret3m * 100).toFixed(1)) : null,
      ret6m: ret6m !== null ? Number((ret6m * 100).toFixed(1)) : null,
      ret12m: ret12m !== null ? Number((ret12m * 100).toFixed(1)) : null,
      drawdown52w: Number((drawdown52w * 100).toFixed(1)),
      compositeScore,
    };
  });

  return rows.sort((a, b) => (b.compositeScore ?? -999) - (a.compositeScore ?? -999));
}

/**
 * Transparent Composite Tension Index (0–100) — Shadow Mode ONLY.
 * Explicitly NOT a probability (%) of a crash.
 * Weights: P/SMA200 (35), RV20 (25), VIX/VIX3M (25), HYG/IEF 20d (15).
 */
export function computeCompositeTensionIndex(params: {
  smaRatio: number | null;
  rv20: number | null;
  vixRatio: number | null;
  hygIef20dPct: number | null;
}): TensionIndexResult {
  const disclaimer =
    "Indice composite de tension (0–100) en Shadow Mode — pas une probabilité calibrée de krach futur.";

  if (params.smaRatio === null || params.rv20 === null) {
    return { score0To100: null, label: "INDISPONIBLE", components: [], disclaimer };
  }

  // Normalized sub-scores clipped to [0, 1]
  // 1) P/SMA200: 1.05 -> 0 (calm), 0.92 -> 1 (high tension)
  const sSma = clamp((1.05 - params.smaRatio) / 0.13, 0, 1);
  // 2) RV20: 0.12 -> 0, 0.40 -> 1
  const sRv = clamp((params.rv20 - 0.12) / 0.28, 0, 1);
  // 3) VIX/VIX3M: 0.85 -> 0, 1.12 -> 1 (default 0.3 if missing)
  const sVix = params.vixRatio !== null ? clamp((params.vixRatio - 0.85) / 0.27, 0, 1) : 0.3;
  // 4) HYG/IEF 20d %: +2% -> 0, -4% -> 1 (default 0.3 if missing)
  const sCredit = params.hygIef20dPct !== null ? clamp((2 - params.hygIef20dPct) / 6, 0, 1) : 0.3;

  const cSma = Math.round(sSma * 35);
  const cRv = Math.round(sRv * 25);
  const cVix = Math.round(sVix * 25);
  const cCredit = Math.round(sCredit * 15);
  const total = clamp(cSma + cRv + cVix + cCredit, 0, 100);

  const label: TensionIndexResult["label"] =
    total >= 70 ? "STRESS ÉLEVÉ" : total >= 45 ? "TENDU" : total >= 25 ? "MODÉRÉ" : "CALME";

  return {
    score0To100: total,
    label,
    components: [
      { name: "Tendance P/SMA200", weight: 35, rawValue: params.smaRatio.toFixed(4), contribution: cSma },
      { name: "Volatilité RV20", weight: 25, rawValue: `${(params.rv20 * 100).toFixed(1)} %`, contribution: cRv },
      {
        name: "Structure VIX/VIX3M",
        weight: 25,
        rawValue: params.vixRatio !== null ? params.vixRatio.toFixed(3) : "N/A",
        contribution: cVix,
      },
      {
        name: "Crédit HYG/IEF (20j)",
        weight: 15,
        rawValue: params.hygIef20dPct !== null ? `${params.hygIef20dPct.toFixed(2)} %` : "N/A",
        contribution: cCredit,
      },
    ],
    disclaimer,
  };
}

/**
 * Uniform mechanical crash stress table (educational — NOT a forecast).
 */
export function computeCrashScenarios(currentPeaEur: number): CrashScenarioRow[] {
  const levels = [
    { label: `Ton PEA actuel (${Math.round(currentPeaEur)} €)`, eur: currentPeaEur },
    { label: "Palier intermédiaire (5 000 €)", eur: 5000 },
    { label: "Seuil Palier B (10 000 €)", eur: 10000 },
  ];

  const calc = (eur: number, dd: number) => ({
    lossEur: -Number((eur * dd).toFixed(0)),
    remainingEur: Number((eur * (1 - dd)).toFixed(0)),
  });

  return levels.map((l) => ({
    capitalLabel: l.label,
    capitalEur: Number(l.eur.toFixed(0)),
    shock20: calc(l.eur, 0.2),
    shock35: calc(l.eur, 0.35),
    shock50: calc(l.eur, 0.5),
  }));
}

/**
 * Strictly deterministic 1-sentence daily guidance banner for beginners.
 * Rules V6.2/V6.3 + data freshness ALWAYS prevail over secondary Codex commentary.
 */
export function computeDailyDecisionBanner(params: {
  isTodayFullCommonSession: boolean;
  todayStatus: string;
  nextBuyDateLabel: string;
  nextBuyIso?: string;
  regime: "GREEN" | "RED";
  smaRatio?: number | null;
  phase0GatePassed: boolean;
  rv20Triggered: boolean;
  rv20Annualized?: number | null;
  vixRatio?: number | null;
  cnnFearGreed?: number | null;
  hasData: boolean;
  tensionScore: number | null;
}): DailyDecisionBanner {
  const smaTxt = params.smaRatio ? `P/SMA200 = ${params.smaRatio.toFixed(4)}` : "tendance indisponible";
  const rvTxt = params.rv20Annualized ? `${(params.rv20Annualized * 100).toFixed(1)} %` : "N/A";
  const vixTxt = params.vixRatio ? params.vixRatio.toFixed(3) : "N/A";
  const fngTxt = params.cnnFearGreed !== undefined && params.cnnFearGreed !== null ? `${params.cnnFearGreed}/100` : "N/A";

  if (!params.hasData) {
    return {
      tone: "RED",
      actionBadge: "SYNCHRO REQUISE",
      oneSentence: "Clique sur « Synchroniser Marché & Actus » avant toute décision : les données ne sont pas encore chargées.",
      subNote: "Sécurité V6.2 : aucune augmentation de risque sans données fraîches.",
      whyNotTodayTitle: "Pourquoi ne PAS acheter maintenant ?",
      whyNotTodayReasons: [
        "La base locale ne contient pas encore les 200 séances requises pour calculer la SMA 200.",
        "Règle Fail-Safe V6.2 : interdit de passer un ordre à l'aveugle sans données vérifiées.",
      ],
      whyTargetDayTitle: "Que faire pour débloquer ?",
      whyTargetDayReasons: [
        "Clique sur « Synchroniser Marché & Actus » en haut à droite (~10 secondes).",
        "L'app recalculera aussitôt ta fenêtre optimale d'achat.",
      ],
    };
  }

  if (!params.isTodayFullCommonSession) {
    const whyNot: string[] = [
      `${params.todayStatus} : quand Paris et New York ne sont pas ouverts en même temps, les teneurs de marché élargissent les spreads (tu paies des frais cachés inutiles).`,
    ];
    if (params.rv20Triggered) {
      whyNot.push(`Volatilité court terme élevée (RV20 = ${rvTxt} ≥ 30 %) : mauvais contexte pour acheter dans la précipitation.`);
    }
    if (params.vixRatio && params.vixRatio > 1.0) {
      whyNot.push(`Stress immédiat sur les options (VIX/VIX3M = ${vixTxt} > 1,00) : pas de raison de forcer un ordre hors séance pleine.`);
    }
    if (!params.phase0GatePassed) {
      whyNot.push("Gate Phase 0 encore verrouillé : le levier CL2 reste bloqué à 0 %.");
    }

    const whyTarget: string[] = [
      `1re séance pleine commune Paris + New York (${params.nextBuyDateLabel}, 15h45–17h15) : liquidité maximale et spreads au plus bas sur BoursoBank.`,
      params.regime === "GREEN"
        ? `La tendance de fond reste VERTE (${smaTxt}) : acheter du WPEA (x1) en séance propre évite de rater un rebond.`
        : `Régime ROUGE (${smaTxt}) : seule la part Core WPEA s'investit, le reste attend en Lot Daté.`,
    ];
    if (params.cnnFearGreed !== undefined && params.cnnFearGreed !== null && params.cnnFearGreed <= 25) {
      whyTarget.push(
        `Peur de foule élevée (CNN Fear & Greed = ${fngTxt}) : historiquement, acheter un ETF solide x1 (WPEA) dans la peur est plus avantageux que dans l'euphorie.`
      );
    } else {
      whyTarget.push("Respecte la deadline mensuelle V6.3 : ton budget du mois est bien investi dans le mois sans traîner en cash.");
    }

    return {
      tone: "AMBER",
      actionBadge: "ATTENDS AUJOURD'HUI",
      oneSentence: `Ne passe aucun ordre aujourd'hui (${params.todayStatus}) — reviens ${params.nextBuyDateLabel} entre 15h45 et 17h15.`,
      subNote: `Tendance de fond : ${params.regime === "GREEN" ? "VERT" : "ROUGE"} • Indice de tension : ${
        params.tensionScore ?? "—"
      }/100.`,
      whyNotTodayTitle: "Pourquoi tu n'achètes PAS aujourd'hui ?",
      whyNotTodayReasons: whyNot,
      whyTargetDayTitle: `Pourquoi acheter plutôt ${params.nextBuyDateLabel} (hypothétiquement) ?`,
      whyTargetDayReasons: whyTarget,
    };
  }

  if (params.regime === "RED") {
    return {
      tone: "RED",
      actionBadge: "MODE DÉFENSIF (WAIT CL2)",
      oneSentence:
        "Tendance sous SMA 200 (ROUGE) : 0 % sur CL2. Investis uniquement ta part Core en WPEA et laisse la part tactique en Lot Daté.",
      subNote: "Les règles mécaniques V6.2 protègent ton capital tant que la tendance n'est pas repassée au vert.",
      whyNotTodayTitle: "Pourquoi PAS de levier CL2 aujourd'hui ?",
      whyNotTodayReasons: [
        `Le marché est sous sa moyenne 200 jours (${smaTxt}) : historiquement c'est la zone où le levier x2 subit les plus grosses pertes.`,
        "La part tactique reste protégée en Lot Daté (espèces PEA) pour éviter d'attraper un couteau qui tombe.",
      ],
      whyTargetDayTitle: "Pourquoi investir quand même la part Core WPEA (et attendre le VERT pour CL2) ?",
      whyTargetDayReasons: [
        "Acheter la part Core WPEA (x1) pendant une baisse te permet d'accumuler des parts moins chères à long terme.",
        "Le levier CL2 se réactivera automatiquement après 3 clôtures confirmées ≥ SMA200 + 1 %.",
      ],
    };
  }

  if (!params.phase0GatePassed) {
    return {
      tone: "GREEN",
      actionBadge: "GO — WPEA UNIQUEMENT",
      oneSentence:
        "Séance pleine ouverte et tendance VERTE : tu peux investir ton budget du mois (≥ 200 €) sur WPEA (x1) entre 15h45 et 17h15.",
      subNote: "Gate Phase 0 encore verrouillé → CL2 reste à 0 % par sécurité.",
      whyNotTodayTitle: "Pourquoi PAS de CL2 aujourd'hui ?",
      whyNotTodayReasons: [
        "Le Gate Phase 0 est verrouillé : le protocole interdit tout levier x2 tant que les 6 critères mathématiques ne sont pas tous au vert.",
        ...(params.rv20Triggered ? [`Volatilité RV20 élevée (${rvTxt}) : défavorable au levier x2.`] : []),
      ],
      whyTargetDayTitle: "Pourquoi acheter WPEA dès aujourd'hui (15h45–17h15) plutôt que d'attendre ?",
      whyTargetDayReasons: [
        `Séance pleine commune Paris + New York ouverte (spreads minimaux) et tendance de fond VERTE (${smaTxt}).`,
        "Statistiquement en marché haussier, acheter dès le Jour 1 bat l'attente dans ~2/3 des cas et évite de rater un rebond.",
      ],
    };
  }

  if (params.rv20Triggered) {
    return {
      tone: "AMBER",
      actionBadge: "GO PRUDENT — WPEA x1",
      oneSentence:
        "Tendance VERTE mais volatilité RV20 élevée (≥ 30 %) : privilégie WPEA (x1) aujourd'hui et évite d'ajouter du levier CL2.",
      subNote: `Indice de tension : ${params.tensionScore ?? "—"}/100 (Shadow).`,
      whyNotTodayTitle: "Pourquoi freiner sur le levier CL2 aujourd'hui ?",
      whyNotTodayReasons: [
        `Volatilité réalisée RV20 = ${rvTxt} (≥ 30 %) : les forts zigzags quotidiens créent du volatility drag sur un ETF x2.`,
        "Il faut 5 séances pleines consécutives calmes (≤ 20 %) pour lever cette vigilance.",
      ],
      whyTargetDayTitle: "Pourquoi WPEA (x1) reste achetable aujourd'hui ?",
      whyTargetDayReasons: [
        `Séance pleine commune ouverte et tendance long terme toujours VERTE (${smaTxt}).`,
        "Sur un ETF x1 diversifié, acheter pendant un pic de nervosité évite de manquer le rebond.",
      ],
    };
  }

  return {
    tone: "GREEN",
    actionBadge: "GO COMPLET (WPEA + CL2)",
    oneSentence:
      "Tous les feux mécaniques sont au VERT : saisis ton versement du mois dans le Cockpit et exécute ta checklist BoursoBank entre 15h45 et 17h15.",
    subNote: `Gate Phase 0 franchi • Indice de tension : ${params.tensionScore ?? "—"}/100.`,
    whyNotTodayTitle: "Aucun blocage aujourd'hui",
    whyNotTodayReasons: [
      "Séance pleine commune Paris + New York ouverte et données fraîches vérifiées.",
      `Tendance VERTE (${smaTxt}) et volatilité maîtrisée (RV20 = ${rvTxt}).`,
    ],
    whyTargetDayTitle: "Pourquoi passer à l'action aujourd'hui (15h45–17h15) ?",
    whyTargetDayReasons: [
      "Spreads optimaux pendant le chevauchement Europe/US sur BoursoBank.",
      "L'optimiseur lexicographique répartit ton versement sans bloquer sous le seuil des 200 €.",
    ],
  };
}
