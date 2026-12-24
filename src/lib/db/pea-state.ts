import fs from "node:fs";
import { NextResponse } from "next/server";
import { getDb, getDefaultDbPath, resetCachedDbConnection } from "./client";
import { getStateContext, withStateLock, StateResponseError, assertStateResult } from "./state-lock";
import { compressedDatabase, installDatabaseSnapshot } from "./snapshot-files";
import { prepareStateRecovery } from "./state-recovery";

let hydratedRevision: string | null = null;

export async function withPeaState<T>(action: () => Promise<T>, write = false): Promise<T> {
  const existing = getStateContext("pea");
  if (existing) {
    if (write) await prepareStateRecovery(existing, getDb, getDefaultDbPath(), resetCachedDbConnection);
    const result = await action();
    assertStateResult(result);
    return result;
  }
  return withStateLock("pea", async () => {
    const context = getStateContext("pea")!;
    const client = context.client;
    if (!client) {
      if ((process.env.VERCEL === "1" || process.env.AWS_LAMBDA_FUNCTION_NAME) && !process.env.PEA_DB_PATH) {
        throw new Error("Stockage durable PEA requis : Postgres ou PEA_DB_PATH sur un volume persistant.");
      }
      if (write) await prepareStateRecovery(context, getDb, getDefaultDbPath(), resetCachedDbConnection);
      const result = await action();
      assertStateResult(result);
      return result;
    }
    context.rollback.push(() => { hydratedRevision = null; });
    const state = await client.query<{ revision: string; sqlite_gzip: Buffer }>("SELECT revision::text,sqlite_gzip FROM pea_ledger_snapshots WHERE id='primary'");
    const row = state.rows[0];
    if (row && (row.revision !== hydratedRevision || !fs.existsSync(getDefaultDbPath()))) {
      await installDatabaseSnapshot(getDefaultDbPath(), row.sqlite_gzip, resetCachedDbConnection);
    }
    hydratedRevision = row?.revision ?? "0";
    if (write) await prepareStateRecovery(context, getDb, getDefaultDbPath(), resetCachedDbConnection);
    const result = await action();
    assertStateResult(result);
    if (context.writeRequested) {
      const snapshot = await compressedDatabase(getDb());
      const saved = await client.query<{ revision: string }>(
        `INSERT INTO pea_ledger_snapshots (id,sqlite_gzip,revision,updated_at) VALUES ('primary',$1,1,clock_timestamp())
         ON CONFLICT(id) DO UPDATE SET sqlite_gzip=EXCLUDED.sqlite_gzip,revision=pea_ledger_snapshots.revision+1,updated_at=clock_timestamp()
         WHERE pea_ledger_snapshots.revision=$2 RETURNING revision::text`, [snapshot, hydratedRevision]);
      if (!saved.rows.length) throw new Error("Conflit de révision PEA : écrasement refusé.");
      context.commit.push(() => { hydratedRevision = saved.rows[0].revision; });
    }
    return result;
  });
}

export function withPeaRoute<T extends Request>(handler: (req: T) => Promise<Response>, write = false) {
  return async (req: T): Promise<Response> => {
    try { return await withPeaState(() => handler(req), write); }
    catch (error) {
      if (error instanceof StateResponseError) return error.response;
      return NextResponse.json({ error: "État PEA indisponible : aucune opération confirmée. Vérifie le stockage durable et réessaie." }, { status: 503 });
    }
  };
}
