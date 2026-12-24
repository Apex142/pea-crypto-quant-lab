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
    const generate = (budgetLane: "routine" | "priority" | "emergency") => generateWithActiveGemini({
      apiKey,
      prompt: ctx.prompt,
      jsonMode: true,
      responseJsonSchema: AUTONOMOUS_JSON_SCHEMA,
      quotaDb: this.quotaDb,
      quality: ctx.analysisPriority === "emergency" ? "priority" : ctx.analysisPriority ?? "routine",
      budgetLane,
      validateText: parseAutonomousDecision,
      temperature: 0.2,
      timeoutMs: process.env.VERCEL === "1" ? 9_000 : 18_000,
      totalBudgetMs: Math.min(ctx.deadlineAtMs === undefined ? Infinity : ctx.deadlineAtMs - Date.now(), process.env.VERCEL === "1" ? 14_500 : 28_000),
    });

    const requestedLane = ctx.analysisPriority ?? "routine";
    const { text, modelUsed } = await generate(requestedLane).catch(error => {
      if (!ctx.advisoryOnly && error instanceof GeminiBudgetError && requestedLane !== "routine" && /journalier atteint|Budgets des modèles/.test(error.message)) return generate("routine");
      throw error;
    });
    const output = parseAutonomousDecision(text);
    const label = `GEMINI_${modelUsed.toUpperCase().replace(/[^A-Z0-9._-]/g, "_")}`;
    return { output, brainUsed: label };
  }
}
