import { withPeaRoute } from "@/lib/db/pea-state";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb, withImmediateTransaction } from "@/lib/db/client";
import { eurToMicro } from "@/lib/money";
import { verifyMutationRequest } from "@/lib/security/api-auth";

const SettingsSchema = z.object({
  fredApiKey: z.string().max(128).optional(),
  codexModel: z.enum(["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]).optional(),
  minEtfOrderEur: z.number().min(50).max(2000).optional(),
});

async function POSTHandler(req: NextRequest) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

    const body = SettingsSchema.parse(await req.json());
    const db = getDb();
    const now = new Date().toISOString();

    withImmediateTransaction(db, () => {
      const upd = db.prepare(
        `INSERT INTO protocol_config (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      );
      if (body.fredApiKey !== undefined) upd.run("fred_api_key", body.fredApiKey.trim(), now);
      if (body.codexModel !== undefined) upd.run("codex_model", body.codexModel, now);
      if (body.minEtfOrderEur !== undefined) {
        upd.run("min_etf_order_micro", String(eurToMicro(body.minEtfOrderEur)), now);
      }
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur réglages" },
      { status: 400 }
    );
  }
}

export const POST = withPeaRoute(POSTHandler, true);
