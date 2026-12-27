import { withCryptoRoute } from "@/lib/crypto/db/state-session";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud } from "@/lib/crypto/db/cloud-sync";
import { executePaperOrder, resetPaperPortfolio } from "@/lib/crypto/execution/paper-engine";
import { EXCHANGE_VENUES, isValidExchangeVenueId, setActiveExchangeVenue } from "@/lib/crypto/execution/exchange-venues";
import { buildScienceSnapshot, getAssetRow } from "@/lib/crypto/analysis";
import { getCryptoBars } from "@/lib/crypto/providers/market";
import { verifyMutationRequest } from "@/lib/security/api-auth";

export const dynamic = "force-dynamic";

const OrderSchema = z.object({
  action: z.literal("order"),
  clientRequestId: z.string().min(6).max(120),
  assetKey: z.string().min(3),
  side: z.enum(["BUY", "SELL", "SHORT", "COVER"]),
  orderType: z.enum(["MARKET", "LIMIT"]).default("MARKET"),
  notionalUsd: z.number().positive().max(1_000_000),
  limitPriceUsd: z.number().positive().nullable().optional(),
  stopLossUsd: z.number().positive().nullable().optional(),
  takeProfitUsd: z.number().positive().nullable().optional(),
  emotionalTag: z.enum(["CALME", "PEUR", "FOMO", "IMPULSION"]).default("CALME"),
  riskProfile: z.enum(["PRUDENT", "CONVEXITY"]).default("PRUDENT"),
  rationale: z.string().max(500).optional(),
});
const ResetSchema = z.object({ action: z.literal("reset"), capitalUsd: z.number().min(50).max(1_000_000) });

async function POSTHandler(req: Request) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

    const body = await req.json();
    await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();

    if (body?.action === "reset") {
      const { capitalUsd } = ResetSchema.parse(body);
      resetPaperPortfolio(db, capitalUsd);
      return NextResponse.json({ ok: true, message: `Portefeuille virtuel réinitialisé à ${capitalUsd} $.` });
    }
    if (body?.action === "set_venue") {
      const venueId = String(body?.venueId ?? "");
      if (!isValidExchangeVenueId(venueId)) throw new Error("Place d'échange inconnue.");
      const venue = setActiveExchangeVenue(db, venueId);
      return NextResponse.json({ ok: true, venue, venues: Object.values(EXCHANGE_VENUES), message: `Place simulée activée : ${venue.label} (${venue.takerFeeBps} bps taker, min ${venue.minOrderUsd} $, ${venue.allowShort ? "Long+Short" : "Spot-only"}).` });
    }

    const o = OrderSchema.parse(body);
    const asset = getAssetRow(db, o.assetKey);
    if (!asset) throw new Error("Crypto inconnue : ajoute-la d'abord à la watchlist.");
    const bars = getCryptoBars(db, o.assetKey, "1d", 30);
    const last = bars[bars.length - 1];
    const price = asset.last_price_usd ?? last?.close;
    if (!price) throw new Error("Prix indisponible : synchronise cette crypto.");

    // Realistic slippage inputs from causal data
    const snap = buildScienceSnapshot(db, o.assetKey);
    const dailyVol = snap ? snap.volatility.value.garchAnnualized / Math.sqrt(365) : 0.04;
    const adv =
      bars.length > 0 ? bars.slice(-20).reduce((a, b) => a + b.volume * b.close, 0) / Math.min(20, bars.length) : 5_000_000;

    const res = executePaperOrder(db, {
      clientRequestId: o.clientRequestId,
      assetKey: o.assetKey,
      symbol: asset.symbol,
      side: o.side,
      orderType: o.orderType,
      notionalUsd: o.notionalUsd,
      currentPriceUsd: price,
      limitPriceUsd: o.limitPriceUsd ?? null,
      stopLossUsd: o.stopLossUsd ?? null,
      takeProfitUsd: o.takeProfitUsd ?? null,
      dailyVol,
      advUsd: adv,
      regime: snap?.regime.value.regime,
      emotionalTag: o.emotionalTag,
      riskProfile: o.riskProfile,
      rationale: o.rationale,
    });
    return NextResponse.json({ ok: true, ...res });
  } catch (err) {
    const msg =
      err instanceof z.ZodError ? err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : err instanceof Error ? err.message : "Erreur ordre";
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}

export const POST = withCryptoRoute(POSTHandler, true);
