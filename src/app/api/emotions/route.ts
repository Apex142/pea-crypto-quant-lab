import { withPeaRoute } from "@/lib/db/pea-state";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb, withImmediateTransaction } from "@/lib/db/client";
import { verifyMutationRequest } from "@/lib/security/api-auth";

const EmotionSchema = z.object({
  fearScore: z.number().int().min(0).max(10),
  euphoriaScore: z.number().int().min(0).max(10),
  impulseScore: z.number().int().min(0).max(10),
  note: z.string().max(400).optional(),
});

function getIsoWeekKey(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNum = Math.ceil((((d.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNum).padStart(2, "0")}`;
}

async function POSTHandler(req: NextRequest) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

    const body = EmotionSchema.parse(await req.json());
    const db = getDb();
    const now = new Date();
    const weekKey = getIsoWeekKey(now);
    const reflection = Math.max(body.fearScore, body.euphoriaScore, body.impulseScore) >= 8 ? 1 : 0;

    withImmediateTransaction(db, () => {
      db.prepare(
        `INSERT INTO emotional_checkins (week_key, fear_score, euphoria_score, impulse_score, reflection_recommended, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(week_key) DO UPDATE SET
           fear_score = excluded.fear_score,
           euphoria_score = excluded.euphoria_score,
           impulse_score = excluded.impulse_score,
           reflection_recommended = excluded.reflection_recommended,
           note = excluded.note`
      ).run(
        weekKey,
        body.fearScore,
        body.euphoriaScore,
        body.impulseScore,
        reflection,
        body.note ?? null,
        now.toISOString()
      );
    });

    return NextResponse.json({ weekKey, reflectionRecommended: reflection === 1 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur journal émotionnel" },
      { status: 400 }
    );
  }
}

export const POST = withPeaRoute(POSTHandler, true);
