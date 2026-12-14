import { withPeaRoute } from "@/lib/db/pea-state";
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db/client";
import { getPriceSeries, syncAllMarketData } from "@/lib/data/market";
import { syncAllFreeMacroData, syncNewsFeeds } from "@/lib/data/news";
import { analyzeIntraMonth } from "@/lib/strategy/intramonth";
import {
  evaluateMaturedLiveSnapshots,
  evaluatePrequentialWalkForward,
  recordLiveForecastSnapshots,
  runShadowMlArenaWalkForward,
} from "@/lib/strategy/calibration";
import { verifyMutationRequest } from "@/lib/security/api-auth";

async function POSTHandler(req: Request) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

    const db = getDb();

    const [market, news, macro] = await Promise.all([
      syncAllMarketData(db, "2y"),
      syncNewsFeeds(db),
      syncAllFreeMacroData(db),
    ]);

    // V6.5 Closed-loop: record immutable live forecast snapshots & evaluate matured ones
    const todayIso = new Date().toISOString().slice(0, 10);
    const wpeaBars = getPriceSeries(db, "WPEA.PA", 500);
    const cw8Bars = getPriceSeries(db, "CW8.PA", 4000);
    const cl2Bars = getPriceSeries(db, "CL2.PA", 4000);
    const wpeaUse = wpeaBars.length >= 60 ? wpeaBars : cw8Bars;
    const wpeaAnalysis = analyzeIntraMonth("WPEA.PA", wpeaUse, todayIso);
    const arenaWpea = runShadowMlArenaWalkForward("CW8/WPEA", cw8Bars.length >= 320 ? cw8Bars : wpeaBars);
    const cal5 = evaluatePrequentialWalkForward(cw8Bars.length >= 200 ? cw8Bars : wpeaBars, 5);
    const cal20 = evaluatePrequentialWalkForward(cw8Bars.length >= 200 ? cw8Bars : wpeaBars, 20);

    const latestCodex = db
      .prepare("SELECT output_json FROM ai_committee_runs ORDER BY id DESC LIMIT 1")
      .get() as { output_json?: string } | undefined;
    const codexProb = latestCodex?.output_json
      ? (JSON.parse(latestCodex.output_json)?.shadow_overlay?.prob_drop_3pct_10d ?? null)
      : null;

    let snapshotsRecorded = 0;
    if (wpeaAnalysis && wpeaUse.length > 0) {
      snapshotsRecorded += recordLiveForecastSnapshots(db, {
        ticker: "WPEA.PA",
        dataCutoff: wpeaUse[wpeaUse.length - 1].date,
        analysis: wpeaAnalysis,
        volScale5: cal5.recommendedVolScale,
        volScale20: cal20.recommendedVolScale,
        probDrop3Mech: arenaWpea?.latestProbMechanical ?? 0.2,
        probDrop3Ml: arenaWpea?.latestProbMlLogistic ?? 0.2,
        probDrop3Codex: typeof codexProb === "number" ? codexProb : null,
      });
    }
    const cl2Analysis = analyzeIntraMonth("CL2.PA", cl2Bars, todayIso);
    const arenaCl2 = runShadowMlArenaWalkForward("CL2.PA", cl2Bars);
    if (cl2Analysis && cl2Bars.length > 0) {
      snapshotsRecorded += recordLiveForecastSnapshots(db, {
        ticker: "CL2.PA",
        dataCutoff: cl2Bars[cl2Bars.length - 1].date,
        analysis: cl2Analysis,
        volScale5: 1.0,
        volScale20: 1.0,
        probDrop3Mech: arenaCl2?.latestProbMechanical ?? 0.25,
        probDrop3Ml: arenaCl2?.latestProbMlLogistic ?? 0.25,
        probDrop3Codex: typeof codexProb === "number" ? codexProb : null,
      });
    }

    const snapshotsEvaluated = evaluateMaturedLiveSnapshots(db);

    return NextResponse.json({
      market,
      news,
      macro,
      calibration: { snapshotsRecorded, snapshotsEvaluated },
      syncedAt: new Date().toISOString(),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur synchronisation données" },
      { status: 500 }
    );
  }
}

export const POST = withPeaRoute(POSTHandler, true);
