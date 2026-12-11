import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db/client";
import { skipProposedOrder } from "@/lib/db/ledger";

const SkipSchema = z.object({
  proposedOrderId: z.number().int().positive(),
  reason: z.string().min(3).max(300),
});

export async function POST(req: NextRequest) {
  try {
    const body = SkipSchema.parse(await req.json());
    const db = getDb();
    const res = skipProposedOrder(db, body.proposedOrderId, body.reason);
    return NextResponse.json(res);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur report/ignorance ordre" },
      { status: 400 }
    );
  }
}
