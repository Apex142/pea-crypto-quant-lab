import { BrainExecutionContext, AutonomousDecisionOutput, ITradingBrainStrategy } from "./types";
import { GeminiBrainStrategy } from "./gemini-brain";
import { CodexBrainStrategy } from "./codex-brain";
import { QuantBrainStrategy } from "./quant-brain";
import { GeminiPausedError } from "./gemini-quota";

export type PreferredBrain = "AUTO" | "CODEX" | "GEMINI" | "QUANT";

/**
 * Chain of Responsibility orchestrating AI Brain Strategies:
 * AUTO  -> Gemini (dynamic active model) -> Local Codex CLI -> Adaptive Quant ML
 * CODEX -> Local Codex CLI -> Gemini -> Adaptive Quant ML
 * GEMINI -> Gemini -> Adaptive Quant ML
 * QUANT -> Adaptive Quant ML (0 quota)
 */
export class TradingBrainChain {
  private readonly gemini: ITradingBrainStrategy;
  private readonly codex: ITradingBrainStrategy;
  private readonly quant: ITradingBrainStrategy;

  constructor(
    gemini: ITradingBrainStrategy = new GeminiBrainStrategy(),
    codex: ITradingBrainStrategy = new CodexBrainStrategy(),
    quant: ITradingBrainStrategy = new QuantBrainStrategy()
  ) {
    this.gemini = gemini;
    this.codex = codex;
    this.quant = quant;
  }

  private resolveOrder(pref: PreferredBrain): ITradingBrainStrategy[] {
    if (pref === "QUANT") return [this.quant];
    if (pref === "GEMINI") return [this.gemini, this.quant];
    if (pref === "CODEX") return [this.codex, this.gemini, this.quant];
    // AUTO: try Gemini (cloud/local), then local Codex CLI, then Adaptive Quant
    return [this.gemini, this.codex, this.quant];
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
        const res = await strategy.deliberate(ctx);
        if (res) {
          if (fallbacks.length) {
            res.output.self_critique = `${res.output.self_critique} | ${fallbacks.join(" · ")}`.slice(0, 2900);
          }
          return res;
        }
      } catch (err) {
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
