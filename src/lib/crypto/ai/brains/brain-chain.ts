import { BrainExecutionContext, AutonomousDecisionOutput, ITradingBrainStrategy } from "./types";
import { GeminiBrainStrategy } from "./gemini-brain";
import { CodexBrainStrategy } from "./codex-brain";
import { QuantBrainStrategy } from "./quant-brain";
import { GeminiBudgetError } from "./gemini-budget";
import { GeminiPausedError } from "./gemini-quota";
import { OpenAiBrainStrategy } from "./openai-brain";

export type PreferredBrain = "AUTO" | "CODEX" | "GEMINI" | "QUANT";

/** Bounded provider attempts with a deterministic fallback for the simulation. */
export class TradingBrainChain {
  private readonly gemini: ITradingBrainStrategy;
  private readonly codex: ITradingBrainStrategy;
  private readonly quant: ITradingBrainStrategy;

  constructor(
    gemini: ITradingBrainStrategy = new GeminiBrainStrategy(),
    codex: ITradingBrainStrategy = new CodexBrainStrategy(),
    quant: ITradingBrainStrategy = new QuantBrainStrategy(),
    private readonly openai: ITradingBrainStrategy = new OpenAiBrainStrategy()
  ) {
    this.gemini = gemini;
    this.codex = codex;
    this.quant = quant;
  }

  private resolveOrder(pref: PreferredBrain): ITradingBrainStrategy[] {
    if (pref === "QUANT") return [this.quant];
    if (pref === "GEMINI") return [this.gemini, this.openai, this.quant];
    if (pref === "CODEX") return [this.codex, this.gemini, this.openai, this.quant];
    return [this.gemini, this.openai, this.codex, this.quant];
  }

  async execute(
    pref: PreferredBrain,
    ctx: BrainExecutionContext
  ): Promise<{ output: AutonomousDecisionOutput; brainUsed: string }> {
    const chain = this.resolveOrder(pref);
    const fallbacks: string[] = [];
    for (const strategy of chain) {
      if (!strategy.isAvailable(ctx)) continue;
      try {
        const remaining = ctx.deadlineAtMs === undefined ? 0 : ctx.deadlineAtMs - Date.now();
        const reserve = strategy === this.gemini && remaining >= 6_000 && this.openai.isAvailable(ctx)
          ? Math.min(7_500, Math.floor(remaining / 3)) : 0;
        const providerContext = reserve ? { ...ctx, deadlineAtMs: ctx.deadlineAtMs! - reserve } : ctx;
        const res = await strategy.deliberate(providerContext);
        if (res) {
          if (fallbacks.length) {
            res.output.self_critique = `${res.output.self_critique} | ${fallbacks.join(" · ")}`.slice(0, 2900);
          }
          return res;
        }
      } catch (err) {
        if (err instanceof GeminiBudgetError || err instanceof GeminiPausedError) {
          ctx.emit("ai_fallback", `${err.message} → moteur Quant local.`, 84);
          const res = await this.quant.deliberate(ctx);
          if (res) {
            res.output.self_critique = `${res.output.self_critique} | ${err.message}`.slice(0, 2900);
            return res;
          }
        }
        const msg = err instanceof Error ? err.message.slice(0, 160) : "erreur";
        const note = err instanceof GeminiPausedError ? msg : `${strategy.id} indisponible (${msg})`;
        fallbacks.push(note);
        ctx.emit("ai_fallback", `${note.replace(/\.$/, "")} → moteur de secours.`, 84);
      }
    }
    const fallback = await this.quant.deliberate(ctx);
    return fallback!;
  }
}
