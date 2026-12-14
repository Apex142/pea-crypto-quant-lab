import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolClient } from "pg";
import { ensurePgTables, getPgPool } from "../crypto/db/pg-pool";

type StateContext = { kind: string; client: PoolClient | null; commit: Array<() => void>; rollback: Array<() => void> };
const contexts = new AsyncLocalStorage<StateContext>();
const busy = new Set<string>();

export class StateBusyError extends Error {
  constructor() { super("Une opération est déjà en cours. Réessaie dans quelques secondes."); }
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
  const context: StateContext = { kind, client, commit: [], rollback: [] };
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
    for (const callback of context.commit) callback();
    return result;
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => undefined);
    for (const callback of context.rollback) callback();
    throw error;
  } finally {
    client?.release();
    busy.delete(kind);
  }
}
