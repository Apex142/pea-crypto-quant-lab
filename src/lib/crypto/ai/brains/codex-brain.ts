import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import {
  AUTONOMOUS_JSON_SCHEMA,
  AutonomousDecisionOutput,
  AutonomousDecisionSchema,
  BrainExecutionContext,
  ITradingBrainStrategy,
} from "./types";
import { resolveCodexExecutable } from "./codex-resolver";

export class CodexBrainStrategy implements ITradingBrainStrategy {
  readonly id = "CODEX";

  isAvailable(): boolean {
    return process.env.VERCEL !== "1" && !process.env.AWS_LAMBDA_FUNCTION_NAME;
  }

  async deliberate(ctx: BrainExecutionContext): Promise<{ output: AutonomousDecisionOutput; brainUsed: string } | null> {
    if (!this.isAvailable()) return null;
    const remainingMs = ctx.deadlineAtMs === undefined ? 75_000 : ctx.deadlineAtMs - Date.now();
    if (remainingMs < 2_000) return null;

    const model = ctx.codexModel ?? process.env.CODEX_MODEL?.trim() ?? "gpt-5.6-sol";
    ctx.emit("ai_think", `Délibération Codex local (${model}) sur maths + orderbook + actus...`, 72);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crypto-auto-"));
    const schemaPath = path.join(tmp, "schema.json");
    const outPath = path.join(tmp, "out.json");

    try {
      fs.writeFileSync(schemaPath, JSON.stringify(AUTONOMOUS_JSON_SCHEMA), "utf8");
      const inv = resolveCodexExecutable([
        "exec",
        "-m",
        model,
        "--skip-git-repo-check",
        "-s",
        "read-only",
        "--output-schema",
        schemaPath,
        "-o",
        outPath,
        "-",
      ]);

      const start = Date.now();
      await new Promise<void>((resolve, reject) => {
        const child = spawn(inv.command, inv.args, {
          shell: false,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (d) => {
          stderr += d.toString();
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("Délai Codex dépassé"));
        }, Math.min(75_000, remainingMs));
        const tick = setInterval(() => {
          const sec = Math.round((Date.now() - start) / 1000);
          ctx.emit("ai_think", `Codex local analyse les 10 cryptos & 20 actus... (${sec}s)`, Math.min(88, 72 + Math.round(sec * 0.4)));
        }, 3000);
        child.on("error", (err) => {
          clearTimeout(timer);
          clearInterval(tick);
          reject(err);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          clearInterval(tick);
          if (code === 0) resolve();
          else reject(new Error(stderr.slice(0, 200) || `Codex exit ${code}`));
        });
        child.stdin.write(ctx.prompt);
        child.stdin.end();
      });

      const raw = fs.readFileSync(outPath, "utf8").trim();
      const output = AutonomousDecisionSchema.parse(JSON.parse(raw));
      return { output, brainUsed: `CODEX_LOCAL` };
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
}
