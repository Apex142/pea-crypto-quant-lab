import crypto from "crypto";
import Database from "better-sqlite3";
import { OHLCVBar } from "../data/market";
import { withImmediateTransaction } from "../db/client";
import { IntraMonthAnalysis } from "./intramonth";

export interface HorizonCalibrationReport {
  horizonDays: number;
  effectiveSamples: number;
  coverage80: number; // target 0.80
  coverage50: number; // target 0.50
  empQuantiles: { p10: number; p25: number; p50: number; p75: number; p90: number };
  meanPinballLoss: number;
  meanWis: number;
  shapeErrorFrozen: boolean;
  shapeErrorNote: string | null;
  recommendedVolScale: number; // bounded [0.80, 1.40], stays 1.00 if effectiveSamples < 100 or shapeError
  verdict: string;
}

export interface ShadowArenaReport {
  ticker: string;
  eventDefinition: string;
  effectiveSamples: number;
  climatologyRate: number;
  brierClimatology: number;
  brierMechanical: number;
  brierMlLogistic: number;
  bssMechanical: number; // 1 - BS_mech / BS_clim
  bssMlLogistic: number; // 1 - BS_ml / BS_clim
  latestProbClimatology: number;
  latestProbMechanical: number;
  latestProbMlLogistic: number;
  mlFeatureWeights: { sma200Ratio: number; rv20: number; ret20d: number; dd60d: number };
  verdict: string;
}

export interface LiveProspectiveSummary {
  totalSnapshots: number;
  evaluatedCount: number;
  coverage80Live: number | null;
  meanWisLive: number | null;
  brierMechLive: number | null;
  brierMlLive: number | null;
  brierCodexLive: number | null;
}

function pinballLoss(y: number, qPred: number, tau: number): number {
  const diff = y - qPred;
  return diff >= 0 ? tau * diff : (tau - 1) * diff;
}

/**
 * Weighted Interval Score (Bracher et al.) — proper scoring rule balancing calibration AND sharpness.
 */
export function computeWis(
  y: number,
  q: { p10: number; p25: number; p50: number; p75: number; p90: number }
): number {
  const is80 =
    q.p90 -
    q.p10 +
    (2 / 0.2) * Math.max(0, q.p10 - y) +
    (2 / 0.2) * Math.max(0, y - q.p90);
  const is50 =
    q.p75 -
    q.p25 +
    (2 / 0.5) * Math.max(0, q.p25 - y) +
    (2 / 0.5) * Math.max(0, y - q.p75);
  const medErr = Math.abs(y - q.p50);
  // Normalize by median price for scale-free comparison (%)
  const norm = Math.max(1e-6, q.p50);
  return ((0.5 * medErr + 0.1 * is80 + 0.25 * is50) / 2.5 / norm) * 100;
}

/**
 * Strict prequential non-overlapping walk-forward calibration by horizon (J+5 or J+20).
 * Verrou 4/5/6/7/8: non-overlapping effective samples, shape-error freeze check, WIS & Pinball Loss.
 */
export function evaluatePrequentialWalkForward(
  bars: OHLCVBar[],
  horizonDays: 5 | 20
): HorizonCalibrationReport {
  const closes = bars.map((b) => b.close);
  if (closes.length < 120 + horizonDays) {
    return {
      horizonDays,
      effectiveSamples: 0,
      coverage80: 0,
      coverage50: 0,
      empQuantiles: { p10: 0, p25: 0, p50: 0, p75: 0, p90: 0 },
      meanPinballLoss: 0,
      meanWis: 0,
      shapeErrorFrozen: false,
      shapeErrorNote: null,
      recommendedVolScale: 1.0,
      verdict: "Historique insuffisant pour la calibration préquentielle.",
    };
  }

  // Precompute causal EWMA daily variance (lambda = 0.94)
  const lambda = 0.94;
  const ewmaSigmas: number[] = [0.012];
  let v = 0.00015;
  for (let i = 1; i < closes.length; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    v = lambda * v + (1 - lambda) * r * r;
    ewmaSigmas.push(Math.sqrt(v));
  }

  // Non-overlapping stride = horizonDays so samples are genuinely non-overlapping!
  let n = 0;
  let in80 = 0;
  let in50 = 0;
  let below10 = 0;
  let below25 = 0;
  let below50 = 0;
  let below75 = 0;
  let below90 = 0;
  let sumPinball = 0;
  let sumWis = 0;

  // Student-t / normal-adjusted z-multipliers (fat tails df~7 approximation)
  const z10 = -1.35;
  const z25 = -0.71;
  const z75 = 0.71;
  const z90 = 1.35;

  for (let i = 100; i + horizonDays < closes.length; i += horizonDays) {
    const p0 = closes[i];
    const sigH = ewmaSigmas[i] * Math.sqrt(horizonDays);
    const q = {
      p10: p0 * Math.exp(z10 * sigH),
      p25: p0 * Math.exp(z25 * sigH),
      p50: p0,
      p75: p0 * Math.exp(z75 * sigH),
      p90: p0 * Math.exp(z90 * sigH),
    };

    const y = closes[i + horizonDays];
    n++;
    if (y >= q.p10 && y <= q.p90) in80++;
    if (y >= q.p25 && y <= q.p75) in50++;
    if (y <= q.p10) below10++;
    if (y <= q.p25) below25++;
    if (y <= q.p50) below50++;
    if (y <= q.p75) below75++;
    if (y <= q.p90) below90++;

    const pb =
      (pinballLoss(y, q.p10, 0.1) +
        pinballLoss(y, q.p25, 0.25) +
        pinballLoss(y, q.p50, 0.5) +
        pinballLoss(y, q.p75, 0.75) +
        pinballLoss(y, q.p90, 0.9)) /
      5 /
      p0;
    sumPinball += pb * 100;
    sumWis += computeWis(y, q);
  }

  const coverage80 = n > 0 ? in80 / n : 0;
  const coverage50 = n > 0 ? in50 / n : 0;
  const empQuantiles = {
    p10: n > 0 ? below10 / n : 0,
    p25: n > 0 ? below25 / n : 0,
    p50: n > 0 ? below50 / n : 0,
    p75: n > 0 ? below75 / n : 0,
    p90: n > 0 ? below90 / n : 0,
  };

  // Verrou 7: Shape error check (median bias or strong tail asymmetry -> freeze volScale!)
  const medianBias = Math.abs(empQuantiles.p50 - 0.5);
  const tailAsymmetry = Math.abs(empQuantiles.p10 - 0.1 - (0.9 - empQuantiles.p90));
  const shapeErrorFrozen = medianBias > 0.12 || tailAsymmetry > 0.1;
  const shapeErrorNote = shapeErrorFrozen
    ? `Erreur de forme détectée (biais médiane ${(medianBias * 100).toFixed(1)} pts, asymétrie queues ${(
        tailAsymmetry * 100
      ).toFixed(1)} pts) : auto-ajustement volScale gelé à 1,00.`
    : null;

  // Verrou 5: Auto-adaptation ONLY if effectiveSamples >= 100 and !shapeErrorFrozen
  let recommendedVolScale = 1.0;
  if (n >= 100 && !shapeErrorFrozen) {
    if (coverage80 < 0.74) {
      recommendedVolScale = Math.min(1.4, Number((1 + (0.8 - coverage80) * 1.2).toFixed(2)));
    } else if (coverage80 > 0.87) {
      recommendedVolScale = Math.max(0.8, Number((1 - (coverage80 - 0.8) * 1.2).toFixed(2)));
    }
  }

  let verdict: string;
  if (n < 100) {
    verdict = `Échantillon effectif insuffisant (${n}/100) — volScale maintenu à 1,00 (observation en cours).`;
  } else if (shapeErrorFrozen) {
    verdict = `Couverture ${(coverage80 * 100).toFixed(1)} % (cible 80 %) — erreur de forme détectée, volScale gelé.`;
  } else if (coverage80 < 0.74) {
    verdict = `Cône trop étroit (${(coverage80 * 100).toFixed(1)} % vs 80 %) → volScale ajusté à ${recommendedVolScale.toFixed(2)}.`;
  } else if (coverage80 > 0.87) {
    verdict = `Cône trop large (${(coverage80 * 100).toFixed(1)} % vs 80 %) → volScale resserré à ${recommendedVolScale.toFixed(2)}.`;
  } else {
    verdict = `Cône bien calibré (${(coverage80 * 100).toFixed(1)} % dans P10–P90, cible 80 %) → volScale = 1,00.`;
  }

  return {
    horizonDays,
    effectiveSamples: n,
    coverage80: Number(coverage80.toFixed(4)),
    coverage50: Number(coverage50.toFixed(4)),
    empQuantiles: {
      p10: Number(empQuantiles.p10.toFixed(3)),
      p25: Number(empQuantiles.p25.toFixed(3)),
      p50: Number(empQuantiles.p50.toFixed(3)),
      p75: Number(empQuantiles.p75.toFixed(3)),
      p90: Number(empQuantiles.p90.toFixed(3)),
    },
    meanPinballLoss: Number((sumPinball / Math.max(1, n)).toFixed(3)),
    meanWis: Number((sumWis / Math.max(1, n)).toFixed(3)),
    shapeErrorFrozen,
    shapeErrorNote,
    recommendedVolScale,
    verdict,
  };
}

function sigmoid(z: number): number {
  if (z > 20) return 1 - 1e-9;
  if (z < -20) return 1e-9;
  return 1 / (1 + Math.exp(-z));
}

function normalCdf(x: number): number {
  // Abramowitz & Stegun 26.2.17 standard normal CDF approximation (error < 7.5e-8)
  const absX = Math.abs(x);
  const t = 1 / (1 + 0.2316419 * absX);
  const d = 0.3989422804014327 * Math.exp((-absX * absX) / 2);
  const p =
    d *
    t *
    (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

/**
 * Normalized 3-Way Shadow ML Arena (Verrou 3, 10, 11):
 * Common event E_10: "ETF drops <= -3% over the next 10 trading sessions".
 * Strict causal purge: targetEnd(train) < forecastOrigin(test), scalers fitted ONLY on past train!
 * Compares: Causal Climatology vs Mechanical EWMA vs Ridge L2 Logistic Regression (Walk-Forward).
 */
export function runShadowMlArenaWalkForward(
  ticker: string,
  bars: OHLCVBar[]
): ShadowArenaReport | null {
  const H = 10;
  const dropThreshold = -0.03;
  const closes = bars.map((b) => b.close);
  if (closes.length < 320) return null;

  // Precompute strictly causal features at each index t (using ONLY data <= t)
  const features: Array<[number, number, number, number] | null> = new Array(closes.length).fill(null);
  const ewmaSigmas: number[] = new Array(closes.length).fill(0.012);

  let ewmaVar = 0.00015;
  for (let t = 1; t < closes.length; t++) {
    const r = Math.log(closes[t] / closes[t - 1]);
    ewmaVar = 0.94 * ewmaVar + 0.06 * r * r;
    ewmaSigmas[t] = Math.sqrt(ewmaVar);

    if (t >= 200) {
      let sum200 = 0;
      for (let k = t - 199; k <= t; k++) sum200 += closes[k];
      const smaRatio = closes[t] / (sum200 / 200);

      let sumSq = 0;
      for (let k = t - 19; k <= t; k++) {
        const lr = Math.log(closes[k] / closes[k - 1]);
        sumSq += lr * lr;
      }
      const rv20 = Math.sqrt(252 * (sumSq / 20));
      const ret20 = (closes[t] - closes[t - 20]) / closes[t - 20];
      let max60 = 0;
      for (let k = t - 59; k <= t; k++) if (closes[k] > max60) max60 = closes[k];
      const dd60 = (closes[t] - max60) / max60;

      features[t] = [smaRatio, rv20, ret20, dd60];
    }
  }

  // Labels y[t] = 1 iff close[t + H] / close[t] - 1 <= -0.03
  const labels: Array<number | null> = new Array(closes.length).fill(null);
  for (let t = 200; t + H < closes.length; t++) {
    labels[t] = (closes[t + H] - closes[t]) / closes[t] <= dropThreshold ? 1 : 0;
  }

  // Fit Ridge L2 Logistic Regression strictly on indices <= maxTrainOrigin (where maxTrainOrigin + H < testOrigin!)
  const fitRidgeLogistic = (maxTrainOrigin: number) => {
    const xs: Array<[number, number, number, number]> = [];
    const ys: number[] = [];
    for (let t = 200; t <= maxTrainOrigin; t++) {
      if (features[t] && labels[t] !== null) {
        xs.push(features[t]!);
        ys.push(labels[t]!);
      }
    }
    const n = xs.length;
    if (n < 40) return null;

    // Fit Z-score scalers strictly on past train window (zero leakage!)
    const means = [0, 0, 0, 0];
    const stds = [1, 1, 1, 1];
    for (let j = 0; j < 4; j++) {
      means[j] = xs.reduce((a, row) => a + row[j], 0) / n;
      const variance = xs.reduce((a, row) => a + Math.pow(row[j] - means[j], 2), 0) / n;
      stds[j] = Math.max(1e-6, Math.sqrt(variance));
    }

    const w = [0, 0, 0, 0];
    let b = Math.log((ys.reduce((a, y) => a + y, 0) + 1) / (n - ys.reduce((a, y) => a + y, 0) + 1));
    const l2 = 2.0; // strong L2 regularization against overfitting
    const lr = 0.08;

    for (let epoch = 0; epoch < 60; epoch++) {
      const gw = [0, 0, 0, 0];
      let gb = 0;
      for (let i = 0; i < n; i++) {
        let z = b;
        for (let j = 0; j < 4; j++) z += w[j] * ((xs[i][j] - means[j]) / stds[j]);
        const err = sigmoid(z) - ys[i];
        gb += err;
        for (let j = 0; j < 4; j++) gw[j] += err * ((xs[i][j] - means[j]) / stds[j]);
      }
      b -= (lr * gb) / n;
      for (let j = 0; j < 4; j++) {
        w[j] -= (lr * (gw[j] + l2 * w[j])) / n;
      }
    }

    const clim = ys.reduce((a, y) => a + y, 0) / n;
    return {
      means,
      stds,
      w,
      b,
      clim,
      predict: (feat: [number, number, number, number]) => {
        let z = b;
        for (let j = 0; j < 4; j++) z += w[j] * ((feat[j] - means[j]) / stds[j]);
        return sigmoid(z);
      },
    };
  };

  // Non-overlapping walk-forward test every H=10 sessions starting at t = 300
  let count = 0;
  let sumBsClim = 0;
  let sumBsMech = 0;
  let sumBsMl = 0;
  let sumY = 0;

  let cachedModel: ReturnType<typeof fitRidgeLogistic> = null;
  for (let t = 300; t + H < closes.length; t += H) {
    const feat = features[t];
    const y = labels[t];
    if (!feat || y === null) continue;

    // Strict causal purge: targetEnd(train) = maxTrainOrigin + H < t  => maxTrainOrigin = t - H - 1
    const maxTrainOrigin = t - H - 1;
    // Refit every 50 sessions (5 non-overlapping steps) to keep runtime ultra-fast
    if (!cachedModel || count % 5 === 0) {
      cachedModel = fitRidgeLogistic(maxTrainOrigin);
    }
    if (!cachedModel) continue;

    const pClim = cachedModel.clim;
    const pMl = cachedModel.predict(feat);
    const sigH = ewmaSigmas[t] * Math.sqrt(H);
    const pMech = normalCdf(Math.log(1 + dropThreshold) / Math.max(1e-6, sigH));

    sumBsClim += Math.pow(pClim - y, 2);
    sumBsMech += Math.pow(pMech - y, 2);
    sumBsMl += Math.pow(pMl - y, 2);
    sumY += y;
    count++;
  }

  // Final causal model fitted on all matured history (< lastIdx - H) for today's live prediction
  const lastIdx = closes.length - 1;
  const finalModel = fitRidgeLogistic(lastIdx - H - 1);
  const lastFeat = features[lastIdx];
  const latestProbClimatology = finalModel ? finalModel.clim : 0.15;
  const latestProbMlLogistic = finalModel && lastFeat ? finalModel.predict(lastFeat) : latestProbClimatology;
  const latestProbMechanical = normalCdf(Math.log(1 + dropThreshold) / Math.max(1e-6, ewmaSigmas[lastIdx] * Math.sqrt(H)));

  const bsClim = count > 0 ? sumBsClim / count : 0.2;
  const bsMech = count > 0 ? sumBsMech / count : 0.2;
  const bsMl = count > 0 ? sumBsMl / count : 0.2;
  const bssMech = bsClim > 0 ? 1 - bsMech / bsClim : 0;
  const bssMl = bsClim > 0 ? 1 - bsMl / bsClim : 0;

  let verdict: string;
  if (count < 20) {
    verdict = `Échantillon walk-forward court (${count} fenêtres non chevauchantes) — observation en cours.`;
  } else if (bssMl > bssMech && bssMl > 0.01) {
    verdict = `Le Challenger ML (BSS ${(bssMl * 100).toFixed(1)} %) devance l'EWMA mécanique (${(
      bssMech * 100
    ).toFixed(1)} %) en Shadow historique — à confirmer en prospectif live.`;
  } else if (bssMech >= bssMl && bssMech > 0) {
    verdict = `L'EWMA mécanique (BSS ${(bssMech * 100).toFixed(1)} %) reste aussi bon ou meilleur que le Challenger ML (${(
      bssMl * 100
    ).toFixed(1)} %) — preuve que la parcimonie paie.`;
  } else {
    verdict = `Aucun modèle ne bat clairement la climatologie (BSS ≤ 0) sur l'événement -3 %/10j — le moteur réel reste 100 % protégé.`;
  }

  return {
    ticker,
    eventDefinition: "Baisse ≤ -3,0 % sur les 10 prochaines séances pleines",
    effectiveSamples: count,
    climatologyRate: Number((sumY / Math.max(1, count)).toFixed(3)),
    brierClimatology: Number(bsClim.toFixed(4)),
    brierMechanical: Number(bsMech.toFixed(4)),
    brierMlLogistic: Number(bsMl.toFixed(4)),
    bssMechanical: Number(bssMech.toFixed(4)),
    bssMlLogistic: Number(bssMl.toFixed(4)),
    latestProbClimatology: Number(latestProbClimatology.toFixed(3)),
    latestProbMechanical: Number(latestProbMechanical.toFixed(3)),
    latestProbMlLogistic: Number(latestProbMlLogistic.toFixed(3)),
    mlFeatureWeights: finalModel
      ? {
          sma200Ratio: Number(finalModel.w[0].toFixed(3)),
          rv20: Number(finalModel.w[1].toFixed(3)),
          ret20d: Number(finalModel.w[2].toFixed(3)),
          dd60d: Number(finalModel.w[3].toFixed(3)),
        }
      : { sma200Ratio: 0, rv20: 0, ret20d: 0, dd60d: 0 },
    verdict,
  };
}

/**
 * Append-only live forecast snapshot writer (Verrou 1: NEVER updates an existing snapshot).
 */
export function recordLiveForecastSnapshots(
  db: Database.Database,
  params: {
    ticker: string;
    dataCutoff: string;
    analysis: IntraMonthAnalysis;
    volScale5: number;
    volScale20: number;
    probDrop3Mech: number;
    probDrop3Ml: number;
    probDrop3Codex: number | null;
  }
): number {
  const future = params.analysis.fanChart.filter((p) => p.historical === null);
  if (future.length < 20) return 0;

  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO forecast_snapshots
     (ticker, data_cutoff, horizon_days, engine_version, current_price, vol_scale_used,
      p10, p25, p50, p75, p90, barrier_level, barrier_prob,
      prob_drop3_mech, prob_drop3_ml, prob_drop3_codex, input_sha256, issued_at)
     VALUES (?, ?, ?, 'V6.5', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  let inserted = 0;
  withImmediateTransaction(db, () => {
    const horizons: Array<{
      h: 5 | 10 | 20;
      pt: (typeof future)[number];
      scale: number;
      includeDrop3: boolean;
    }> = [
      { h: 5, pt: future[4], scale: params.volScale5, includeDrop3: false },
      { h: 10, pt: future[9], scale: params.volScale5, includeDrop3: true },
      { h: 20, pt: future[19], scale: params.volScale20, includeDrop3: false },
    ];
    for (const item of horizons) {
      const hash = crypto
        .createHash("sha256")
        .update(`${params.ticker}|${params.dataCutoff}|${item.h}|${params.analysis.currentPrice}|${item.scale}`)
        .digest("hex");
      const res = stmt.run(
        params.ticker,
        params.dataCutoff,
        item.h,
        params.analysis.currentPrice,
        item.scale,
        item.pt.p10 ?? params.analysis.currentPrice,
        item.pt.p25 ?? params.analysis.currentPrice,
        item.pt.p50 ?? params.analysis.currentPrice,
        item.pt.p75 ?? params.analysis.currentPrice,
        item.pt.p90 ?? params.analysis.currentPrice,
        params.analysis.limitAnalysis.targetLimitPrice,
        params.analysis.limitAnalysis.hitProbability,
        item.includeDrop3 ? params.probDrop3Mech : null,
        item.includeDrop3 ? params.probDrop3Ml : null,
        item.includeDrop3 ? params.probDrop3Codex : null,
        hash,
        now
      );
      if (res.changes > 0) inserted++;
    }
  });
  return inserted;
}

/**
 * Evaluates all matured live snapshots in forecast_evaluations (append-only).
 */
export function evaluateMaturedLiveSnapshots(db: Database.Database): number {
  const pending = db
    .prepare(
      `SELECT fs.* FROM forecast_snapshots fs
       LEFT JOIN forecast_evaluations fe ON fe.snapshot_id = fs.id
       WHERE fe.id IS NULL`
    )
    .all() as Array<{
    id: number;
    ticker: string;
    data_cutoff: string;
    horizon_days: number;
    current_price: number;
    p10: number;
    p25: number;
    p50: number;
    p75: number;
    p90: number;
    barrier_level: number | null;
    prob_drop3_mech: number | null;
    prob_drop3_ml: number | null;
    prob_drop3_codex: number | null;
  }>;

  let evaluated = 0;
  const now = new Date().toISOString();
  const ins = db.prepare(
    `INSERT OR IGNORE INTO forecast_evaluations
     (snapshot_id, target_date, realized_close, realized_min_low, inside_p10_p90, inside_p25_p75,
      pinball_loss, wis_score, barrier_hit, event_drop3_realized, brier_mech, brier_ml, brier_codex, evaluated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  for (const snap of pending) {
    const futureBars = db
      .prepare(
        `SELECT date, low, close FROM price_history
         WHERE ticker = ? AND date > ?
         ORDER BY date ASC
         LIMIT ?`
      )
      .all(snap.ticker, snap.data_cutoff, snap.horizon_days) as Array<{
      date: string;
      low: number;
      close: number;
    }>;

    if (futureBars.length < snap.horizon_days) continue;
    const targetBar = futureBars[futureBars.length - 1];
    const minLow = Math.min(...futureBars.map((b) => b.low));
    const y = targetBar.close;

    const inside80 = y >= snap.p10 && y <= snap.p90 ? 1 : 0;
    const inside50 = y >= snap.p25 && y <= snap.p75 ? 1 : 0;
    const pb =
      ((pinballLoss(y, snap.p10, 0.1) +
        pinballLoss(y, snap.p25, 0.25) +
        pinballLoss(y, snap.p50, 0.5) +
        pinballLoss(y, snap.p75, 0.75) +
        pinballLoss(y, snap.p90, 0.9)) /
        5 /
        snap.current_price) *
      100;
    const wis = computeWis(y, snap);
    const barrierHit = snap.barrier_level !== null ? (minLow < snap.barrier_level ? 1 : 0) : null;
    const evDrop3 = (y - snap.current_price) / snap.current_price <= -0.03 ? 1 : 0;

    const bMech = snap.prob_drop3_mech !== null ? Math.pow(snap.prob_drop3_mech - evDrop3, 2) : null;
    const bMl = snap.prob_drop3_ml !== null ? Math.pow(snap.prob_drop3_ml - evDrop3, 2) : null;
    const bCodex = snap.prob_drop3_codex !== null ? Math.pow(snap.prob_drop3_codex - evDrop3, 2) : null;

    withImmediateTransaction(db, () => {
      const r = ins.run(
        snap.id,
        targetBar.date,
        y,
        minLow,
        inside80,
        inside50,
        Number(pb.toFixed(4)),
        Number(wis.toFixed(4)),
        barrierHit,
        evDrop3,
        bMech,
        bMl,
        bCodex,
        now
      );
      if (r.changes > 0) evaluated++;
    });
  }

  return evaluated;
}

export function getLiveProspectiveSummary(db: Database.Database): LiveProspectiveSummary {
  const totalSnapshots = (db.prepare("SELECT COUNT(*) AS c FROM forecast_snapshots").get() as { c: number }).c;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt,
              AVG(inside_p10_p90) AS cov80,
              AVG(wis_score) AS wis,
              AVG(brier_mech) AS bm,
              AVG(brier_ml) AS bml,
              AVG(brier_codex) AS bc
       FROM forecast_evaluations`
    )
    .get() as {
    cnt: number;
    cov80: number | null;
    wis: number | null;
    bm: number | null;
    bml: number | null;
    bc: number | null;
  };

  return {
    totalSnapshots,
    evaluatedCount: row.cnt,
    coverage80Live: row.cov80 !== null ? Number(row.cov80.toFixed(3)) : null,
    meanWisLive: row.wis !== null ? Number(row.wis.toFixed(3)) : null,
    brierMechLive: row.bm !== null ? Number(row.bm.toFixed(4)) : null,
    brierMlLive: row.bml !== null ? Number(row.bml.toFixed(4)) : null,
    brierCodexLive: row.bc !== null ? Number(row.bc.toFixed(4)) : null,
  };
}
