import { withCryptoRoute } from "@/lib/crypto/db/state-session";
import { NextResponse } from "next/server";
import { getCryptoDb, withCryptoTransaction } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud, persistCryptoDbToCloud } from "@/lib/crypto/db/cloud-sync";
import { runFullCryptoAnalysis } from "@/lib/crypto/analysis";
import { SCIENCE_ENGINE_VERSION } from "@/lib/crypto/quant/science-engine";

export const dynamic = "force-dynamic";

async function GETHandler(req: Request) {
  try {
    const url = new URL(req.url);
    const assetKey = url.searchParams.get("assetKey") ?? "";
    const horizon = Number(url.searchParams.get("horizon") ?? 30);
    const seed = Number(url.searchParams.get("seed") ?? 20261211);
    const paths = Number(url.searchParams.get("paths") ?? 600);
    const capital = Number(url.searchParams.get("capital") ?? 10000);
    const archive = url.searchParams.get("archive") === "1";
    if (!assetKey) return NextResponse.json({ error: "assetKey requis" }, { status: 400 });

    await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();
    const result = runFullCryptoAnalysis(db, {
      assetKey,
      horizonDays: Number.isFinite(horizon) ? horizon : 30,
      seed: Number.isFinite(seed) ? Math.floor(seed) : 20261211,
      paths: Number.isFinite(paths) ? paths : 600,
      capitalUsd: Number.isFinite(capital) ? capital : 10000,
    });
    if (!result) {
      return NextResponse.json(
        { error: "Historique insuffisant (< 40 bougies journalières). Synchronise cette crypto d'abord." },
        { status: 422 }
      );
    }

    if (archive) {
      const now = new Date().toISOString();
      withCryptoTransaction(db, () => {
        db.prepare(
          `INSERT INTO crypto_simulation_runs
           (asset_key, run_type, manifest_hash, seed, data_cutoff, engine_version, params_json, result_json, created_at)
           VALUES (?, 'FULL_SUITE', ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          assetKey,
          `${result.monteCarlo.manifestHash}:${result.arena.manifestHash}`,
          result.monteCarlo.seed,
          result.snapshot.asOf,
          SCIENCE_ENGINE_VERSION,
          JSON.stringify({ horizon, paths, capital, seed }),
          JSON.stringify({
            mc: { ...result.monteCarlo, fanChart: undefined },
            arena: result.arena.strategies.map((s) => ({ ...s, equityCurve: undefined })),
          }),
          now
        );
      });
      await persistCryptoDbToCloud(db);
    }

    // Trim heavy arrays for transport
    return NextResponse.json({
      ...result,
      arena: {
        ...result.arena,
        strategies: result.arena.strategies.map((s) => ({
          ...s,
          equityCurve: s.equityCurve.filter((_, i, arr) => i % 3 === 0 || i === arr.length - 1),
        })),
      },
    });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erreur analyse" }, { status: 500 });
  }
}

export const GET = withCryptoRoute(GETHandler, true);
