import { withPeaRoute } from "@/lib/db/pea-state";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db/client";
import { validateCheckboxExecution } from "@/lib/db/ledger";
import { eurToMicro } from "@/lib/money";
import { verifyMutationRequest } from "@/lib/security/api-auth";

const ValidateSchema = z.object({
  proposedOrderId: z.number().int().positive(),
  clientRequestId: z.string().min(4),
  actualQty: z.number().int().positive(),
  actualUnitPriceEur: z.number().positive(),
  actualFeeEur: z.number().min(0),
  tradeDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  settlementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  emotionalTag: z.enum(["CALME", "PEUR", "FOMO", "IMPULSION"]),
  note: z.string().max(500).optional(),
});

async function POSTHandler(req: NextRequest) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

    const body = ValidateSchema.parse(await req.json());
    const db = getDb();

    const res = validateCheckboxExecution(db, {
      proposedOrderId: body.proposedOrderId,
      clientRequestId: body.clientRequestId,
      actualQty: body.actualQty,
      actualUnitPriceMicro: eurToMicro(body.actualUnitPriceEur),
      actualFeeMicro: eurToMicro(body.actualFeeEur),
      tradeDate: body.tradeDate,
      settlementDate: body.settlementDate,
      emotionalTag: body.emotionalTag,
      note: body.note,
    });

    return NextResponse.json(res);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur validation ordre" },
      { status: 400 }
    );
  }
}

export const POST = withPeaRoute(POSTHandler, true);
