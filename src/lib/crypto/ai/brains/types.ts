import { z } from "zod";
import { PaperPortfolioProjection } from "../../execution/paper-engine";
import { IntradayBreakoutSignal, Operational30DayTracker } from "../../execution/live-autopilot";
import { OnlineMlModelSummary } from "../../quant/online-ml";

export const AutonomousDecisionSchema = z.object({
  mascot_one_liner: z.string().min(3).max(400),
  market_thesis: z.string().min(5).max(4000),
  sector_rotation_view: z.string().min(3).max(3000),
  self_critique: z.string().min(3).max(3000),
  regime_assessment: z.enum(["ATTACK_HIGH_DISPERSION", "ATTACK_MODERATE", "DEFENSIVE_CASH"]),
  decisions: z
    .array(
      z.object({
        action: z.enum(["BUY", "SELL", "SHORT", "COVER", "HOLD"]),
        symbol: z.string().min(1).max(30),
        allocation_pct: z.number().min(0).max(45),
        conviction_0_100: z.number().int().min(0).max(100),
        hypothesis: z.string().max(1000).optional(),
        if_confirmed: z.string().max(1000).optional(),
        invalidation: z.string().max(1000).optional(),
        quant_reason: z.string().max(1500),
        news_factor: z.string().max(1500),
      })
    )
    .max(8),
});

export type AutonomousDecisionOutput = z.infer<typeof AutonomousDecisionSchema>;

export function parseAutonomousDecision(text: string): AutonomousDecisionOutput {
  if (text.length > 64_000) throw new Error("Réponse du modèle trop volumineuse.");
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const output = AutonomousDecisionSchema.strict().parse(JSON.parse(cleaned));
  const requiredText = [output.mascot_one_liner, output.market_thesis, output.sector_rotation_view, output.self_critique];
  if (requiredText.some((s) => s.trim().length < 3) || output.market_thesis.trim() === "Analyse Gemini en cours.") {
    throw new Error("Analyse vide ou incomplète.");
  }
  const symbols = new Set<string>();
  for (const decision of output.decisions) {
    decision.symbol = decision.symbol.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9._-]{0,29}$/.test(decision.symbol) || symbols.has(decision.symbol)) {
      throw new Error("Symbole invalide ou dupliqué.");
    }
    symbols.add(decision.symbol);
    if (decision.quant_reason.trim().length < 5 || decision.news_factor.trim().length < 3) {
      throw new Error("Décision sans justification exploitable.");
    }
    if ((decision.action === "BUY" || decision.action === "SHORT") && decision.allocation_pct <= 0) {
      throw new Error("Allocation nulle pour une nouvelle position.");
    }
  }
  return output;
}

export const AUTONOMOUS_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    "mascot_one_liner",
    "market_thesis",
    "sector_rotation_view",
    "self_critique",
    "regime_assessment",
    "decisions",
  ],
  properties: {
    mascot_one_liner: { type: "string" },
    market_thesis: { type: "string" },
    sector_rotation_view: { type: "string" },
    self_critique: { type: "string" },
    regime_assessment: { type: "string", enum: ["ATTACK_HIGH_DISPERSION", "ATTACK_MODERATE", "DEFENSIVE_CASH"] },
    decisions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "action",
          "symbol",
          "allocation_pct",
          "conviction_0_100",
          "hypothesis",
          "if_confirmed",
          "invalidation",
          "quant_reason",
          "news_factor",
        ],
        properties: {
          action: { type: "string", enum: ["BUY", "SELL", "SHORT", "COVER", "HOLD"] },
          symbol: { type: "string" },
          allocation_pct: { type: "number", minimum: 0, maximum: 45 },
          conviction_0_100: { type: "integer", minimum: 0, maximum: 100 },
          hypothesis: { type: "string" },
          if_confirmed: { type: "string" },
          invalidation: { type: "string" },
          quant_reason: { type: "string" },
          news_factor: { type: "string" },
        },
      },
    },
  },
};

export interface AutonomousProgressEvent {
  step: string;
  detail: string;
  pct: number;
}

export interface OrderBookMicro {
  bidAskImbalance: number;
  spreadBps: number;
  top20BidUsd: number;
  top20AskUsd: number;
}

export interface AutonomousCycleReport {
  cycleId: number;
  runAt: string;
  brainUsed: string;
  regime: string;
  dispersionPct: number;
  btcChange24hPct: number;
  mascotOneLiner: string;
  marketThesis: string;
  sectorRotationView: string;
  selfCritique: string;
  decisions: AutonomousDecisionOutput["decisions"];
  actionsExecuted: string[];
  ordersExecuted: number;
  signals: IntradayBreakoutSignal[];
  portfolio: PaperPortfolioProjection;
  tracker30d: Operational30DayTracker;
  contextSha256: string;
  contextStats: {
    candidatesAnalyzed: number;
    newsCount: number;
    orderbooksFetched: number;
    promptChars: number;
  };
}

export interface BrainExecutionContext {
  deadlineAtMs?: number;
  analysisPriority?: "routine" | "priority" | "emergency";
  advisoryOnly?: boolean;
  prompt: string;
  portfolio: PaperPortfolioProjection;
  regime: "ATTACK_HIGH_DISPERSION" | "ATTACK_MODERATE" | "DEFENSIVE_CASH";
  dispersionPct: number;
  btcChange24hPct: number;
  signals: IntradayBreakoutSignal[];
  mlModel?: OnlineMlModelSummary;
  codexModel?: string;
  allowShort?: boolean;
  emit: (step: string, detail: string, pct: number) => void;
}

export interface ITradingBrainStrategy {
  readonly id: string;
  isAvailable(ctx: BrainExecutionContext): boolean;
  deliberate(ctx: BrainExecutionContext): Promise<{ output: AutonomousDecisionOutput; brainUsed: string } | null>;
}
