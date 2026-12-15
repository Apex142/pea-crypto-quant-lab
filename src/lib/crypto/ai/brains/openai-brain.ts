import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { AUTONOMOUS_JSON_SCHEMA, parseAutonomousDecision, type BrainExecutionContext, type ITradingBrainStrategy } from "./types";

const STATE_KEY = "crypto_openai_pause";
const BASE_MODEL = "gpt-6.2-sol";
const MINUTE = 60_000;

interface ProviderPause { key: string; until: number; status: number }

export class OpenAiBrainStrategy implements ITradingBrainStrategy {
  readonly id = "OPENAI";

  constructor(private readonly db?: Database.Database) {}

  isAvailable() {
    return Boolean(process.env.CRYPTO_OPENAI_API_KEY?.trim());
  }

  async deliberate(ctx: BrainExecutionContext) {
    const apiKey = process.env.CRYPTO_OPENAI_API_KEY?.trim();
    const now = Date.now();
    const remaining = (ctx.deadlineAtMs ?? now + 15_000) - now;
    if (!apiKey || remaining < 2_000) return null;
    const model = process.env.CRYPTO_OPENAI_MODEL?.trim() || BASE_MODEL;
    const key = createHash("sha256").update(apiKey).update("\0").update(model).digest("hex");
    const row = this.db?.prepare("SELECT value FROM crypto_config WHERE key = ?").get(STATE_KEY) as { value: string } | undefined;
    let pause: ProviderPause | undefined;
    try { if (row) pause = JSON.parse(row.value); } catch { /* Retry with fresh metadata. */ }
    if (pause?.key === key && pause.until > now) throw new Error(`pause après HTTP ${pause.status}`);

    ctx.emit("ai_think", `Analyse OpenAI avec ${model}.`, 86);
    let response: Response;
    try {
      response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(Math.floor(Math.min(remaining, 15_000))),
        body: JSON.stringify({
          model, input: ctx.prompt, store: false, max_output_tokens: 3500,
          ...(model === BASE_MODEL ? { reasoning: { effort: "low" } } : {}),
          text: { format: { type: "json_schema", name: "crypto_paper_cycle", strict: true, schema: AUTONOMOUS_JSON_SCHEMA } },
        }),
      });
    } catch { throw new Error("délai ou réseau indisponible"); }

    if (!response.ok) {
      const status = response.status;
      const after = response.headers.get("Retry-After");
      const serverDelay = after && /^\d+$/.test(after) ? Number(after) * 1000 : after ? Date.parse(after) - Date.now() : 0;
      const fallbackDelay = status === 429 ? 15 * MINUTE : status >= 500 ? 2 * MINUTE : 60 * MINUTE;
      const until = Date.now() + (serverDelay > 0 && Number.isFinite(serverDelay) ? serverDelay : fallbackDelay);
      this.db?.prepare(`INSERT INTO crypto_config (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(STATE_KEY, JSON.stringify({ key, until, status } satisfies ProviderPause), new Date().toISOString());
      throw new Error(`HTTP ${status}`);
    }

    const result = await response.json() as { status?: string; model?: string; output?: Array<{
      type: string; content?: Array<{ type: string; text?: string }>;
    }> };
    const content = (result.output ?? []).filter((item) => item.type === "message").flatMap((item) => item.content ?? []);
    if (result.status !== "completed" || content.some((part) => part.type === "refusal")) {
      throw new Error("réponse incomplète ou refusée");
    }
    const text = content.filter((part) => part.type === "output_text").map((part) => part.text ?? "").join("");
    const output = parseAutonomousDecision(text);
    const label = (result.model ?? model).toUpperCase().replace(/[^A-Z0-9._-]/g, "_");
    return { output, brainUsed: `OPENAI_${label}` };
  }
}
