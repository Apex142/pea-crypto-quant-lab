import { NextResponse } from "next/server";
import { withStateLock, getStateContext, StateBusyError, StateResponseError, assertStateResult } from "../../db/state-lock";
import { hydrateCryptoDbFromCloud, persistCryptoDbToCloud, invalidateCryptoHydration } from "./cloud-sync";
import { getCryptoDb, getCryptoDbPath, resetCachedCryptoDbConnection } from "./client";
import { prepareStateRecovery } from "../../db/state-recovery";

/** Serialize the entire operation, not just snapshot writes. Never continue from
 * a fresh/old local DB after an unsuccessful cloud hydration.
 */
export async function withCryptoState<T>(action: () => Promise<T>, write = false): Promise<T> {
  const existing = getStateContext("crypto");
  if (existing) {
    if (write) await prepareStateRecovery(existing, getCryptoDb, getCryptoDbPath(), resetCachedCryptoDbConnection);
    const result = await action();
    assertStateResult(result);
    return result;
  }
  return withStateLock("crypto", async () => {
    const context = getStateContext("crypto")!;
    context.rollback.push(invalidateCryptoHydration);
    const hydrated = await hydrateCryptoDbFromCloud();
    if (hydrated.error) throw new Error("État cloud indisponible : opération annulée pour préserver les données.");
    if (write) await prepareStateRecovery(context, getCryptoDb, getCryptoDbPath(), resetCachedCryptoDbConnection);
    const result = await action();
    assertStateResult(result);
    if (context.writeRequested && context.client) {
      const saved = await persistCryptoDbToCloud();
      if (!saved.synced) throw new Error("Sauvegarde cloud échouée : aucune réussite confirmée.");
    }
    return result;
  });
}

export function withCryptoRoute<T extends Request>(handler: (req: T) => Promise<Response>, write = false) {
  return async (req: T): Promise<Response> => {
    try { return await withCryptoState(() => handler(req), write); }
    catch (error) {
      if (error instanceof StateResponseError) return error.response;
      return NextResponse.json({ error: error instanceof StateBusyError ? error.message : "État crypto indisponible, réessaie sans réinitialiser le portefeuille." }, { status: 503 });
    }
  };
}
