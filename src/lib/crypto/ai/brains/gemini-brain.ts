import type Database from "better-sqlite3";
import {
  AutonomousDecisionOutput,
  AutonomousDecisionSchema,
  AUTONOMOUS_JSON_SCHEMA,
  BrainExecutionContext,
  ITradingBrainStrategy,
} from "./types";
import { generateWithActiveGemini } from "./gemini-discovery";

export function parseGeminiDecision(text: string): AutonomousDecisionOutput {
  if (text.length > 64_000) throw new Error("Réponse Gemini trop volumineuse.");
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  // Missing fields must trigger the brain chain fallback; never fabricate a successful HOLD cycle.
  const output = AutonomousDecisionSchema.strict().parse(JSON.parse(cleaned));
  const requiredText = [output.mascot_one_liner, output.market_thesis, output.sector_rotation_view, output.self_critique];
  if (requiredText.some((s) => s.trim().length < 3) || output.market_thesis.trim() === "Analyse Gemini en cours.") {
    throw new Error("Analyse Gemini vide ou incomplète.");
  }
  const symbols = new Set<string>();
  for (const decision of output.decisions) {
    decision.symbol = decision.symbol.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9._-]{0,29}$/.test(decision.symbol) || symbols.has(decision.symbol)) {
      throw new Error("Symbole Gemini invalide ou dupliqué.");
    }
    symbols.add(decision.symbol);
    if (decision.quant_reason.trim().length < 5 || decision.news_factor.trim().length < 3) {
      throw new Error("Décision Gemini sans justification exploitable.");
    }
    if ((decision.action === "BUY" || decision.action === "SHORT") && decision.allocation_pct <= 0) {
      throw new Error("Allocation Gemini nulle pour une nouvelle position.");
    }
  }
  return output;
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
    const { text, modelUsed } = await generateWithActiveGemini({
      apiKey,
      prompt: ctx.prompt,
      jsonMode: true,
      responseJsonSchema: AUTONOMOUS_JSON_SCHEMA,
      quotaDb: this.quotaDb,
      validateText: parseGeminiDecision,
      temperature: 0.2,
      timeoutMs: process.env.VERCEL === "1" ? 9_000 : 18_000,
      totalBudgetMs: Math.min(remainingMs, process.env.VERCEL === "1" ? 14_500 : 28_000),
    });

    const output = parseGeminiDecision(text);
    const label = `GEMINI_${modelUsed.toUpperCase().replace(/[^A-Z0-9._-]/g, "_")}`;
    return { output, brainUsed: label };
  }
}
