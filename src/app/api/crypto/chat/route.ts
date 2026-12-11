import { NextResponse } from "next/server";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud } from "@/lib/crypto/db/cloud-sync";
import { getPaperPortfolioProjection } from "@/lib/crypto/execution/paper-engine";
import { trainOnlineMlModel } from "@/lib/crypto/quant/online-ml";

export const dynamic = "force-dynamic";

function resolveCodex(args: string[]): { command: string; args: string[] } {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    const js = path.join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
    if (fs.existsSync(js)) return { command: process.execPath, args: [js, ...args] };
  }
  return { command: "codex", args };
}

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as { message?: string };
    const userMsg = (body.message ?? "").trim().slice(0, 600);
    if (!userMsg) return NextResponse.json({ error: "Message vide" }, { status: 400 });

    await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();
    const proj = getPaperPortfolioProjection(db);
    const ml = trainOnlineMlModel(db);
    const lastCycle = db
      .prepare("SELECT run_at, brain_used, regime, market_thesis, mascot_line, orders_executed FROM paper_ai_agent_cycles ORDER BY id DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;

    const context = {
      capitalVirtuelUsd: proj.totalEquityUsd,
      cashUsd: proj.cashUsd,
      profitUsd: Number((proj.totalEquityUsd - proj.initialVirtualEquityUsd).toFixed(2)),
      positions: proj.positions.map((p) => `${p.symbol} (${p.unrealizedPnlPct}%, stop ${p.stopLossUsd ?? "—"})`),
      mlRecorded: ml.totalRecorded,
      mlMistakes: ml.recentMistakes.slice(0, 3).map((m) => m.lesson),
      lastCycle: lastCycle ?? null,
    };

    const prompt = `Tu es Nova, la mascotte IA sympa, vive et ultra-compétente de l'app de simulation Trading Crypto + PEA.
Réponds en 1 à 2 phrases MAXIMUM en français, très clair, direct et utile, en t'appuyant sur ces chiffres réels de simulation :
${JSON.stringify(context)}

Question de l'utilisateur : "${userMsg}"`;

    let reply = "";
    try {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nova-chat-"));
      const outPath = path.join(tmp, "reply.txt");
      try {
        const inv = resolveCodex([
          "exec",
          "--ignore-user-config",
          "-m",
          "gpt-5.6-sol",
          "-c",
          'model_reasoning_effort="low"',
          "--skip-git-repo-check",
          "-s",
          "read-only",
          "-o",
          outPath,
          "-",
        ]);
        await new Promise<void>((resolve, reject) => {
          const child = spawn(inv.command, inv.args, { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("timeout"));
          }, 30_000);
          child.on("error", (e) => {
            clearTimeout(timer);
            reject(e);
          });
          child.on("close", (code) => {
            clearTimeout(timer);
            if (code === 0) resolve();
            else reject(new Error(`code ${code}`));
          });
          child.stdin.write(prompt);
          child.stdin.end();
        });
        reply = fs.readFileSync(outPath, "utf8").trim().slice(0, 500);
      } finally {
        try {
          fs.rmSync(tmp, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    } catch {
      const profit = (proj.totalEquityUsd - proj.initialVirtualEquityUsd).toFixed(2);
      reply = `Ton portefeuille simulé est à ${proj.totalEquityUsd.toFixed(2)} $ (${Number(profit) >= 0 ? "+" : ""}${profit} $), avec ${proj.positions.length} position(s) ouverte(s) et ${ml.totalRecorded} décisions archivées pour le ML.`;
    }

    return NextResponse.json({ reply });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erreur chat Nova" }, { status: 500 });
  }
}
