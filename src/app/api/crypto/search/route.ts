import { NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { searchAllCryptos } from "@/lib/crypto/providers/market";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const q = (url.searchParams.get("q") ?? "").slice(0, 60);
    const res = await searchAllCryptos(getCryptoDb(), q, 40);
    return NextResponse.json(res);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erreur recherche" }, { status: 500 });
  }
}
