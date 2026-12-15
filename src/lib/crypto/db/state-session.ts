import { setTimeout as delay } from "node:timers/promises";
import { NextResponse } from "next/server";
import type Database from "better-sqlite3";
import { withStateLock, getStateContext, StateBusyError, StateResponseError, assertStateResult } from "../../db/state-lock";
import { hydrateCryptoDbFromCloud, persistCryptoDbToCloud, invalidateCryptoHydration, isCloudPostgresConfigured } from "./cloud-sync";
import { readCommittedCryptoSnapshot } from "./committed-snapshot";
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
    for (let waitMs = 250; ; waitMs *= 2) {
      try {
        return await withCryptoState(() => handler(req), write);
      } catch (error) {
        if (error instanceof StateResponseError) return error.response;
        if (error instanceof StateBusyError) {
          // A polling request can wait for a short operation that already owns the lock.
          if (req.method === "GET" && waitMs <= 2_000 && !req.signal.aborted) {
            await delay(waitMs);
            continue;
          }
          return NextResponse.json({ error: error.message }, { status: 503, headers: { "Retry-After": "3" } });
        }
        return NextResponse.json({ error: "État crypto indisponible, réessaie sans réinitialiser le portefeuille." }, { status: 503 });
      }
    }
  };
}

export function withCommittedCryptoRoute(read: (db: Database.Database, updatedAt: string | null) => Response) {
  const local = withCryptoRoute(async () => read(getCryptoDb(), null));
  return async (req: Request): Promise<Response> => {
    if (!isCloudPostgresConfigured()) return local(req);
    try {
      return await readCommittedCryptoSnapshot(read);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      const quotaReached = code === "53000" && error instanceof Error && /\bquota\b/i.test(error.message);
      console.error("[crypto] Lecture du portefeuille impossible.", typeof code === "string" ? code : "");
      return NextResponse.json(quotaReached
        ? { error: "Le stockage cloud a atteint son quota. Le portefeuille sera de nouveau accessible quand la base sera réactivée.", code: "STORAGE_QUOTA" }
        : { error: "Le portefeuille crypto est temporairement indisponible. Réessaie dans quelques secondes." },
      { status: 503 });
    }
  };
}
