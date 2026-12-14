import { NextResponse } from "next/server";
import { withStateLock, getStateContext, StateBusyError } from "../../db/state-lock";
import { hydrateCryptoDbFromCloud, persistCryptoDbToCloud, invalidateCryptoHydration } from "./cloud-sync";

/** Serialize the entire operation, not just snapshot writes. Never continue from
 * a fresh/old local DB after an unsuccessful cloud hydration.
 */
export async function withCryptoState<T>(action: () => Promise<T>, write = false): Promise<T> {
  if (getStateContext("crypto")) return action();
  return withStateLock("crypto", async () => {
    const context = getStateContext("crypto")!;
    context.rollback.push(invalidateCryptoHydration);
    const hydrated = await hydrateCryptoDbFromCloud();
    if (hydrated.error) throw new Error("État cloud indisponible : opération annulée pour préserver les données.");
    const result = await action();
    if (write && context.client) {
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
      return NextResponse.json({ error: error instanceof StateBusyError ? error.message : "État crypto indisponible, réessaie sans réinitialiser le portefeuille." }, { status: 503 });
    }
  };
}
