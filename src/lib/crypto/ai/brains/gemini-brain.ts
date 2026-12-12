import {
  AutonomousDecisionOutput,
  AutonomousDecisionSchema,
  BrainExecutionContext,
  ITradingBrainStrategy,
} from "./types";
import { generateWithActiveGemini } from "./gemini-discovery";

function normalizeGeminiPayload(raw: Record<string, unknown>): AutonomousDecisionOutput {
  const normalized = {
    mascot_one_liner:
      typeof raw.mascot_one_liner === "string" && raw.mascot_one_liner.trim().length >= 5
        ? raw.mascot_one_liner
        : typeof raw.market_thesis === "string"
        ? raw.market_thesis.slice(0, 200)
        : "Analyse terminée, je surveille les cassures et les stops.",
    market_thesis: typeof raw.market_thesis === "string" ? raw.market_thesis : "Analyse Gemini en cours.",
    sector_rotation_view:
      typeof raw.sector_rotation_view === "string" ? raw.sector_rotation_view : "Rotation sectorielle analysée.",
    self_critique:
      typeof raw.self_critique === "string" ? raw.self_critique : "Discipline quant et stops maintenus.",
    regime_assessment: ["ATTACK_HIGH_DISPERSION", "ATTACK_MODERATE", "DEFENSIVE_CASH"].includes(
      String(raw.regime_assessment)
    )
      ? raw.regime_assessment
      : "DEFENSIVE_CASH",
    decisions: Array.isArray(raw.decisions)
      ? raw.decisions
          .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === "object"))
          .slice(0, 6)
          .map((d) => {
            const rawAct = String(d.action ?? "HOLD").toUpperCase();
            const action = ["BUY", "SELL", "SHORT", "COVER", "HOLD"].includes(rawAct) ? rawAct : "HOLD";
            const rawConv = Number(d.conviction_0_100 ?? 65);
            const conv = Number.isFinite(rawConv)
              ? rawConv <= 1
                ? Math.round(rawConv * 100)
                : Math.round(rawConv)
              : 65;
            const rawAlloc = Number(d.allocation_pct ?? 0);
            const alloc = Number.isFinite(rawAlloc) ? Math.max(0, Math.min(45, rawAlloc)) : 0;
            return {
              action,
              symbol: String(d.symbol ?? "BTC").toUpperCase().slice(0, 12),
              allocation_pct: alloc,
              conviction_0_100: Math.max(0, Math.min(100, conv)),
              hypothesis: typeof d.hypothesis === "string" ? d.hypothesis.slice(0, 400) : undefined,
              if_confirmed: typeof d.if_confirmed === "string" ? d.if_confirmed.slice(0, 400) : undefined,
              invalidation: typeof d.invalidation === "string" ? d.invalidation.slice(0, 400) : undefined,
              quant_reason:
                typeof d.quant_reason === "string" && d.quant_reason.trim().length >= 5
                  ? d.quant_reason.slice(0, 480)
                  : "Validation quantitative multi-facteurs.",
              news_factor:
                typeof d.news_factor === "string" && d.news_factor.trim().length >= 3
                  ? d.news_factor.slice(0, 380)
                  : "Contexte actualités intégré.",
            };
          })
      : [],
  };
  return AutonomousDecisionSchema.parse(normalized);
}

export class GeminiBrainStrategy implements ITradingBrainStrategy {
  readonly id = "GEMINI";

  isAvailable(): boolean {
    return Boolean(process.env.GEMINI_API_KEY?.trim());
  }

  async deliberate(ctx: BrainExecutionContext): Promise<{ output: AutonomousDecisionOutput; brainUsed: string } | null> {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) return null;

    ctx.emit("ai_think", "Délibération Gemini (découverte auto du meilleur modèle actif)...", 72);
    const { text, modelUsed } = await generateWithActiveGemini({
      apiKey,
      prompt: ctx.prompt,
      jsonMode: true,
      temperature: 0.2,
      timeoutMs: process.env.VERCEL === "1" ? 9_000 : 18_000,
      totalBudgetMs: process.env.VERCEL === "1" ? 14_500 : 28_000,
    });

    const cleaned = text.startsWith("```")
      ? text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
      : text;
    const parsedRaw = JSON.parse(cleaned) as Record<string, unknown>;
    const output = normalizeGeminiPayload(parsedRaw);
    const label = `GEMINI_${modelUsed.toUpperCase().replace(/[^A-Z0-9._-]/g, "_")}`;
    return { output, brainUsed: label };
  }
}
