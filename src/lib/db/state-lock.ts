import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolClient } from "pg";
import { ensurePgTables, getPgPool } from "../crypto/db/pg-pool";

export type StateContext = {
  kind: string; client: PoolClient | null; writeRequested: boolean;
  recoveryPrepared?: Promise<void>;
  commit: Array<() => void | Promise<void>>;
  rollback: Array<() => void | Promise<void>>;
};
const contexts = new AsyncLocalStorage<StateContext>();
const busy = new Set<string>();

export class StateBusyError extends Error {
  constructor() { super("Une opération est déjà en cours. Réessaie dans quelques secondes."); }
}

export class StateResponseError extends Error {
  constructor(readonly response: Response) { super(`Opération HTTP refusée (${response.status}).`); }
}

export function assertStateResult(result: unknown): void {
  if (result instanceof Response && !result.ok) throw new StateResponseError(result);
}

export function getStateContext(kind: string): StateContext | undefined {
  const context = contexts.getStore();
  return context?.kind === kind ? context : undefined;
}

/** Hold one transaction/connection across hydrate → computation → persist.
 * Transaction-scoped advisory locks also work with Neon transaction poolers.
 * Reads share this lock: they must never replace a DB used by a running cycle.
 */
export async function withStateLock<T>(kind: "crypto" | "pea", action: () => Promise<T>): Promise<T> {
  if (getStateContext(kind)) return action();
  if (busy.has(kind)) throw new StateBusyError();
  busy.add(kind);
  let client: PoolClient | null = null;
  const context: StateContext = { kind, client, writeRequested: false, commit: [], rollback: [] };
  try {
    const pool = getPgPool();
    if (pool) {
      await ensurePgTables(pool);
      client = await pool.connect();
      context.client = client;
      await client.query("BEGIN");
      const lock = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_xact_lock($1) AS locked", [kind === "crypto" ? 8421901 : 8421902]);
      if (!lock.rows[0]?.locked) throw new StateBusyError();
      await client.query("SET LOCAL idle_in_transaction_session_timeout = '180s'");
    }
    const result = await contexts.run(context, action);
    if (client) await client.query("COMMIT");
    // A cleanup error after COMMIT cannot roll back an already committed cloud state.
    for (const callback of context.commit) {
      try { await callback(); } catch { console.error("[state-lock] Nettoyage post-commit différé."); }
    }
    return result;
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => undefined);
    const recoveryErrors: unknown[] = [];
    for (const callback of context.rollback) {
      try { await callback(); } catch (recoveryError) { recoveryErrors.push(recoveryError); }
    }
    if (recoveryErrors.length) throw new AggregateError([error, ...recoveryErrors], "Restauration locale incomplète ; copies de récupération conservées.");
    throw error;
  } finally {
    client?.release();
    busy.delete(kind);
  }
}
