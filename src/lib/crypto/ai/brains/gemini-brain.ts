import type Database from "better-sqlite3";
import {
  AutonomousDecisionOutput,
  parseAutonomousDecision,
  AUTONOMOUS_JSON_SCHEMA,
  BrainExecutionContext,
  ITradingBrainStrategy,
} from "./types";
import { GeminiBudgetError } from "./gemini-budget";
import { generateWithActiveGemini } from "./gemini-discovery";

export { parseAutonomousDecision as parseGeminiDecision };

const ADVISORY_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["market_thesis", "self_critique", "regime_assessment"],
  properties: {
    market_thesis: { type: "string" },
    self_critique: { type: "string" },
    regime_assessment: { type: "string", enum: ["ATTACK_HIGH_DISPERSION", "ATTACK_MODERATE", "DEFENSIVE_CASH"] },
  },
};

function parseAdvisoryDecision(text: string): AutonomousDecisionOutput {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const parsed = JSON.parse(cleaned) as { market_thesis?: string; self_critique?: string; regime_assessment?: AutonomousDecisionOutput["regime_assessment"] };
  const thesis = String(parsed.market_thesis ?? "").trim();
  const critique = String(parsed.self_critique ?? "").trim();
  if (thesis.length < 5 || critique.length < 5) throw new Error("Avis consultatif Gemini incomplet.");
  const regime = parsed.regime_assessment === "DEFENSIVE_CASH" || parsed.regime_assessment === "ATTACK_HIGH_DISPERSION" || parsed.regime_assessment === "ATTACK_MODERATE"
    ? parsed.regime_assessment : "ATTACK_MODERATE";
  return { mascot_one_liner: critique.slice(0, 240), market_thesis: thesis, sector_rotation_view: "Revue consultative Gemini.", self_critique: critique, regime_assessment: regime, decisions: [] };
}

export class GeminiBrainStrategy implements ITradingBrainStrategy {
  readonly id = "GEMINI";

  constructor(private readonly quotaDb?: Database.Database) {}

  isAvailable(): boolean {
    return Boolean(process.env.GEMINI_API_KEY?.trim());
  }

  async deliberate(ctx: BrainExecutionContext): Promise<{ output: AutonomousDecisionOutput; brainUsed: string } | null> {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) return null;
    const remainingMs = ctx.deadlineAtMs === undefined ? Infinity : ctx.deadlineAtMs - Date.now();
    if (remainingMs < 2_000) return null;

    ctx.emit("ai_think", "Sélection d’un modèle Gemini disponible…", 72);
    const advisory = Boolean(ctx.advisoryOnly);
    const prompt = advisory
      ? `Revue consultative rapide (2 phrases max, français). Régime=${ctx.regime}, BTC 24h=${ctx.btcChange24hPct.toFixed(1)}%, dispersion=${ctx.dispersionPct.toFixed(1)}%, cash=${ctx.portfolio.cashUsd.toFixed(1)}$, positions=${ctx.portfolio.positions.map(p => `${p.direction} ${p.symbol} (${p.unrealizedPnlPct.toFixed(1)}%)`).join(", ") || "aucune"}.\nContexte:\n${ctx.prompt.slice(0, 4200)}\nRéponds STRICTEMENT en JSON {market_thesis, self_critique, regime_assessment}.`
      : ctx.prompt;
    const generate = (budgetLane: "routine" | "priority" | "emergency") => generateWithActiveGemini({
      apiKey,
      prompt,
      jsonMode: true,
      responseJsonSchema: advisory ? ADVISORY_JSON_SCHEMA : AUTONOMOUS_JSON_SCHEMA,
      quotaDb: this.quotaDb,
      quality: advisory ? "routine" : ctx.analysisPriority === "emergency" ? "priority" : ctx.analysisPriority ?? "routine",
      budgetLane,
      maxOutputTokens: advisory ? 350 : 4096,
      validateText: advisory ? parseAdvisoryDecision : parseAutonomousDecision,
      temperature: 0.2,
      timeoutMs: process.env.VERCEL === "1" ? 9_000 : 18_000,
      totalBudgetMs: Math.min(ctx.deadlineAtMs === undefined ? Infinity : ctx.deadlineAtMs - Date.now(), process.env.VERCEL === "1" ? 14_500 : 28_000),
    });

    const requestedLane = ctx.analysisPriority ?? "routine";
    const { text, modelUsed } = await generate(requestedLane).catch(error => {
      if (error instanceof GeminiBudgetError && requestedLane !== "routine" && /journalier atteint|Budgets des modèles|Cadence Gemini/.test(error.message)) return generate("routine");
      throw error;
    });
    const output = advisory ? parseAdvisoryDecision(text) : parseAutonomousDecision(text);
    const label = `GEMINI_${modelUsed.toUpperCase().replace(/[^A-Z0-9._-]/g, "_")}`;
    return { output, brainUsed: label };
  }
}
