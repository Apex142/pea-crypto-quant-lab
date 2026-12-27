import { buildDeterministicQuantDecision } from "./brains/quant-brain";
import type { PreferredBrain, TradingBrainChain } from "./brains/brain-chain";
import type { AutonomousDecisionOutput, BrainExecutionContext } from "./brains/types";

// Only the audited deterministic/validated quantitative policy may produce executable decisions.
export function governedQuantDecision(ctx:BrainExecutionContext) {
  const output=buildDeterministicQuantDecision({...ctx,balancedCandidates:true});
  const score=(d:AutonomousDecisionOutput["decisions"][number])=>{
    if(d.action==="SELL"||d.action==="COVER")return 1000;
    if(d.action==="HOLD")return -1;
    const signal=ctx.signals.find(s=>s.symbol===d.symbol);
    return d.action==="SHORT"?signal?.shortScore??0:signal?.explosiveScore??0;
  };
  output.decisions.sort((a,b)=>score(b)-score(a));
  return {output,brainUsed:"QUANT_GOVERNED_V3"};
}
export function isExternalBrain(brain:string):boolean {
  return /^(GEMINI|OPENAI|CODEX)(?:_|$)/i.test(brain);
}
/** An AI review can narrate or challenge an already executed plan; it cannot edit its orders. */
export async function appendAdvisoryReview(chain:TradingBrainChain,pref:PreferredBrain,ctx:BrainExecutionContext,output:AutonomousDecisionOutput):Promise<string|null> {
  if(pref==="QUANT" || (pref==="AUTO" && (ctx.analysisPriority??"routine")==="routine")) return null;
  if(ctx.deadlineAtMs!==undefined&&ctx.deadlineAtMs-Date.now()<2000) {
    ctx.emit("ai_advisory_skip","Avis IA ignoré : budget temps cycle insuffisant (< 2 s).",96);
    return null;
  }
  try {
    const budgetMs = pref === "GEMINI" ? 10_000 : 7_500;
    const deadline = Math.min(ctx.deadlineAtMs ?? Infinity, Date.now() + budgetMs);
    const priority = pref === "GEMINI" && (ctx.analysisPriority ?? "routine") === "routine" ? "priority" : ctx.analysisPriority;
    const result = await chain.execute(pref, {
      ...ctx,
      advisoryOnly: true,
      analysisPriority: priority,
      deadlineAtMs: deadline,
      emit: (step, detail) => ctx.emit(step, `Avis non exécutable : ${detail}`, 96),
    });
    if (!isExternalBrain(result.brainUsed)) {
      const fallbackNote = result.output.self_critique.includes("|") ? result.output.self_critique.split("|").slice(1).join(" · ").trim() : "quota, cadence ou clé API indisponible";
      ctx.emit("ai_advisory_skip", `Avis IA non reçu (${fallbackNote.slice(0, 140)}).`, 97);
      return null;
    }
    output.self_critique = `${output.self_critique} | Avis IA non exécutable (${result.brainUsed}, dossier pré-exécution) : ${result.output.self_critique}`.slice(0, 1200);
    ctx.emit("ai_advisory_done", `Avis IA reçu (${result.brainUsed}) — revue consultative ajoutée.`, 98);
    return result.brainUsed;
  } catch (err) {
    const reason = err instanceof Error ? err.message.slice(0, 140) : "erreur réseau/timeout";
    ctx.emit("ai_advisory_skip", `Avis IA indisponible : ${reason}.`, 97);
    return null;
  }
}
