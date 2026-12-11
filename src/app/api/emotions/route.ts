import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb, withImmediateTransaction } from "@/lib/db/client";

const EmotionSchema = z.object({
  fearScore: z.number().int().min(0).max(10),
  euphoriaScore: z.number().int().min(0).max(10),
  impulseScore: z.number().int().min(0).max(10),
  note: z.string().max(400).optional(),
});

export async function POST(req: NextRequest) {
  try {
    const body = EmotionSchema.parse(await req.json());
    const db = getDb();
    const now = new Date();
    const startOfYear = new Date(now.getFullYear(), 0, 1);
    const weekNum = Math.ceil(((now.getTime() - startOfYear.getTime()) / 86400000 + startOfYear.getDay() + 1) / 7);
    const weekKey = `${now.getFullYear()}-W${String(weekNum).padStart(2, "0")}`;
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
