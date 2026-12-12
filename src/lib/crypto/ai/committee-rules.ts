import { z } from "zod";
import type { CryptoScienceSnapshot, NewsShockInput } from "../quant/science-engine";

export const CryptoCommitteeSchema = z.object({
  regime_probabilities: z.object({
    BULL_TREND: z.number().min(0).max(1),
    MEAN_REVERT: z.number().min(0).max(1),
    HIGH_VOL_CRASH: z.number().min(0).max(1),
    ACCUMULATION: z.number().min(0).max(1),
  }),
  news_classification: z.array(
    z.object({
      title: z.string(),
      classification: z.enum(["BRUIT", "VOLATILITE", "CHOC_STRUCTUREL"]),
      sentiment: z.number().min(-1).max(1),
      hypothesis: z.string(),
    })
  ),
  shock: z.object({
    direction: z.enum(["POSITIVE", "NEGATIVE", "NEUTRAL"]),
    magnitude0To1: z.number().min(0).max(1),
    confidence0To1: z.number().min(0).max(1),
    ttlHours: z.number().min(12).max(240),
  }),
  risk_flags: z.array(z.string()),
  beginner_explanation: z.array(z.string()).min(2).max(6),
  abstain: z.boolean(),
  advisory_summary: z.string(),
});

export type CryptoCommitteeOutput = z.infer<typeof CryptoCommitteeSchema>;

export const CRYPTO_COMMITTEE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "regime_probabilities",
    "news_classification",
    "shock",
    "risk_flags",
    "beginner_explanation",
    "abstain",
    "advisory_summary",
  ],
  properties: {
    regime_probabilities: {
      type: "object",
      additionalProperties: false,
      required: ["BULL_TREND", "MEAN_REVERT", "HIGH_VOL_CRASH", "ACCUMULATION"],
      properties: {
        BULL_TREND: { type: "number", minimum: 0, maximum: 1 },
        MEAN_REVERT: { type: "number", minimum: 0, maximum: 1 },
        HIGH_VOL_CRASH: { type: "number", minimum: 0, maximum: 1 },
        ACCUMULATION: { type: "number", minimum: 0, maximum: 1 },
      },
    },
    news_classification: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "classification", "sentiment", "hypothesis"],
        properties: {
          title: { type: "string" },
          classification: { type: "string", enum: ["BRUIT", "VOLATILITE", "CHOC_STRUCTUREL"] },
          sentiment: { type: "number", minimum: -1, maximum: 1 },
          hypothesis: { type: "string" },
        },
      },
    },
    shock: {
      type: "object",
      additionalProperties: false,
      required: ["direction", "magnitude0To1", "confidence0To1", "ttlHours"],
      properties: {
        direction: { type: "string", enum: ["POSITIVE", "NEGATIVE", "NEUTRAL"] },
        magnitude0To1: { type: "number", minimum: 0, maximum: 1 },
        confidence0To1: { type: "number", minimum: 0, maximum: 1 },
        ttlHours: { type: "number", minimum: 12, maximum: 240 },
      },
    },
    risk_flags: { type: "array", items: { type: "string" } },
    beginner_explanation: { type: "array", items: { type: "string" } },
    abstain: { type: "boolean" },
    advisory_summary: { type: "string" },
  },
};

/** Deterministic fallback: neutral shock, abstain=true. */
export function buildAbstainFallback(
  snapshot: CryptoScienceSnapshot,
  reason: string
): CryptoCommitteeOutput {
  const s = snapshot.regime.value.scores;
  const total = Math.max(1, s.BULL_TREND + s.MEAN_REVERT + s.HIGH_VOL_CRASH + s.ACCUMULATION);
  return {
    regime_probabilities: {
      BULL_TREND: Number((s.BULL_TREND / total).toFixed(3)),
      MEAN_REVERT: Number((s.MEAN_REVERT / total).toFixed(3)),
      HIGH_VOL_CRASH: Number((s.HIGH_VOL_CRASH / total).toFixed(3)),
      ACCUMULATION: Number((s.ACCUMULATION / total).toFixed(3)),
    },
    news_classification: [],
    shock: { direction: "NEUTRAL", magnitude0To1: 0, confidence0To1: 0, ttlHours: 72 },
    risk_flags: [`Comité Codex indisponible : ${reason.slice(0, 160)}`],
    beginner_explanation: [
      `Régime mathématique détecté : ${snapshot.regime.value.regime} — ${snapshot.regime.value.rationale}`,
      "Sans avis IA, la simulation utilise un choc d'actualité NUL (abstention prudente).",
    ],
    abstain: true,
    advisory_summary: "Abstention : moteur déterministe uniquement (aucun choc actu appliqué).",
  };
}

/** Clamp & normalize: shock magnitude max 0.8, abstain => neutral, probabilities normalized. */
export function enforceCryptoCommitteeRules(out: CryptoCommitteeOutput): CryptoCommitteeOutput {
  const p = out.regime_probabilities;
  const sum = p.BULL_TREND + p.MEAN_REVERT + p.HIGH_VOL_CRASH + p.ACCUMULATION;
  const norm =
    sum > 0
      ? {
          BULL_TREND: Number((p.BULL_TREND / sum).toFixed(3)),
          MEAN_REVERT: Number((p.MEAN_REVERT / sum).toFixed(3)),
          HIGH_VOL_CRASH: Number((p.HIGH_VOL_CRASH / sum).toFixed(3)),
          ACCUMULATION: Number((p.ACCUMULATION / sum).toFixed(3)),
        }
      : { BULL_TREND: 0.25, MEAN_REVERT: 0.25, HIGH_VOL_CRASH: 0.25, ACCUMULATION: 0.25 };

  const shock: NewsShockInput = out.abstain
    ? { direction: "NEUTRAL", magnitude0To1: 0, confidence0To1: 0, ttlHours: 72 }
    : {
        direction: out.shock.direction,
        magnitude0To1: Math.min(0.8, Math.max(0, out.shock.magnitude0To1)),
        confidence0To1: Math.min(1, Math.max(0, out.shock.confidence0To1)),
        ttlHours: Math.min(240, Math.max(12, out.shock.ttlHours)),
      };
  if (shock.direction === "NEUTRAL") shock.magnitude0To1 = 0;

  return { ...out, regime_probabilities: norm, shock };
}
