import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  cloud: true, failCommit: false, failHydrate: false, failSave: false, locked: true,
  directory: "", cryptoPath: "", peaPath: "", crypto: null as any, pea: null as any,
  openCrypto: null as any, remote: {} as Record<string, any>, draft: {} as Record<string, any>,
  sql: [] as string[], release: vi.fn(),
  quota: false, snapshotTransfers: 0,
}));

async function query(sql: string, args: any[] = []) {
  state.sql.push(sql);
  if (sql === "BEGIN") { state.draft = { ...state.remote }; return { rows: [] }; }
  if (sql === "COMMIT") {
    if (state.failCommit) throw new Error("COMMIT unavailable");
    state.remote = { ...state.draft }; return { rows: [] };
  }
  if (sql === "ROLLBACK") { state.draft = {}; return { rows: [] }; }
  if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ locked: state.locked }] };
  const kind = sql.includes("pea_ledger_snapshots") ? "pea" : "crypto";
  if (sql.startsWith("SELECT revision")) {
    if (state.failHydrate) throw new Error("remote unavailable");
    const row = state.draft[kind] ?? state.remote[kind];
    return { rows: row ? [row] : [] };
  }
  if (sql.includes("INSERT INTO crypto_sim_snapshots") || sql.includes("INSERT INTO pea_ledger_snapshots")) {
    if (state.failSave) throw new Error("snapshot refused");
    const previous = state.draft[kind] ?? state.remote[kind];
    const expected = String(args[kind === "crypto" ? 4 : 1]);
    if (previous && String(previous.revision) !== expected) return { rows: [] };
    const saved = { revision: String(Number(previous?.revision ?? 0) + 1), updated_at: new Date(), sqlite_gzip: args[0] };
    state.draft[kind] = saved;
    return { rows: [saved] };
  }
  return { rows: [] };
}

vi.mock("../src/lib/crypto/db/pg-pool", () => {
  const pool = {
    query: async (sql: string, args: string[] = []) => {
      if (!sql.startsWith("SELECT CASE WHEN updated_at")) return query(sql, args);
      if (state.quota) throw Object.assign(new Error("Your account or project has exceeded the quota."), { code: "53000" });
      const row = state.remote.crypto;
      if (!row) return { rows: [] };
      const cached = args[0] === row.revision;
      if (!cached) state.snapshotTransfers++;
      return { rows: [{ ...row, version: row.revision, sqlite_gzip: cached ? null : row.sqlite_gzip }] };
    },
    connect: async () => ({ query, release: state.release }),
  };
  return {
    getPgPool: () => state.cloud ? pool : null,
    ensurePgTables: async () => undefined,
    resolvePostgresEnv: () => state.cloud ? { envKey: "DATABASE_URL", url: "postgresql://test.invalid/db" } : null,
    getPostgresUrl: () => null,
    isCloudPostgresConfigured: () => state.cloud,
  };
});
vi.mock("../src/lib/crypto/db/client", async (original) => ({
  ...await original<typeof import("../src/lib/crypto/db/client")>(),
  getCryptoDbPath: () => state.cryptoPath,
  getCryptoDb: () => state.crypto ??= state.openCrypto(state.cryptoPath),
  resetCachedCryptoDbConnection: () => { state.crypto?.close(); state.crypto = null; },
}));
vi.mock("../src/lib/db/client", () => ({
  getDefaultDbPath: () => state.peaPath,
  getDb: () => state.pea ??= new Database(state.peaPath),
  resetCachedDbConnection: () => { state.pea?.close(); state.pea = null; },
}));

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv("VERCEL", ""); vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");
  Object.assign(state, { cloud: true, failCommit: false, failHydrate: false, failSave: false, locked: true,
    remote: {}, draft: {}, sql: [], crypto: null, pea: null, quota: false, snapshotTransfers: 0 });
  state.release.mockClear();
  state.directory = fs.mkdtempSync(path.join(os.tmpdir(), "quant-state-test-"));
  state.cryptoPath = path.join(state.directory, "crypto.db");
  state.peaPath = path.join(state.directory, "pea.db");
  const crypto = await vi.importActual<typeof import("../src/lib/crypto/db/client")>("../src/lib/crypto/db/client");
  state.openCrypto = crypto.openCryptoDatabase;
  state.crypto = state.openCrypto(state.cryptoPath);
  state.crypto.prepare("INSERT INTO crypto_config (key,value,updated_at) VALUES ('test_marker','original',?)").run(new Date().toISOString());
  state.pea = new Database(state.peaPath);
  state.pea.exec("CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES ('original')");
  const { compressedDatabase } = await import("../src/lib/db/snapshot-files");
  state.remote = {
    crypto: { revision: "1", updated_at: new Date(), sqlite_gzip: await compressedDatabase(state.crypto) },
    pea: { revision: "1", updated_at: new Date(), sqlite_gzip: await compressedDatabase(state.pea) },
  };
});

afterEach(() => {
  if (state.crypto?.open) state.crypto.close();
  if (state.pea?.open) state.pea.close();
  state.crypto = null; state.pea = null;
  if (state.directory && path.resolve(state.directory).startsWith(path.resolve(os.tmpdir()) + path.sep)) {
    fs.rmSync(state.directory, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
});

async function cryptoMarker() {
  const { getCryptoDb } = await import("../src/lib/crypto/db/client");
  return (getCryptoDb().prepare("SELECT value FROM crypto_config WHERE key='test_marker'").get() as any).value;
}
function remoteMarker(kind: "crypto" | "pea") {
  const file = path.join(state.directory, `${kind}-inspection.db`);
  fs.writeFileSync(file, zlib.gunzipSync(state.remote[kind].sqlite_gzip));
  const db = new Database(file, { readonly: true });
  try { return (db.prepare(kind === "crypto" ? "SELECT value FROM crypto_config WHERE key='test_marker'" : "SELECT value FROM marker").get() as any).value; }
  finally { db.close(); }
}
async function changeCrypto(value = "changed") {
  const { getCryptoDb } = await import("../src/lib/crypto/db/client");
  getCryptoDb().prepare("UPDATE crypto_config SET value=? WHERE key='test_marker'").run(value);
}
const request = () => new Request("https://example.test/api/state", { method: "POST" });

describe("Serialized SQLite/Postgres persistence without partial confirmations", () => {
  it("restores a failed committee cycle while another connection holds the PEA WAL open", async () => {
    state.cloud = false;
    state.pea.pragma("journal_mode = WAL");
    const reader = new Database(state.peaPath, { readonly: true });
    const readMarker = () => reader.prepare("SELECT value FROM marker").pluck().get();
    vi.doMock("../src/lib/ai/codex-runner", () => ({
      runHardenedCodexCommittee: async (db: Database.Database, _input: unknown, emit: (p: unknown) => void) => {
        emit({ step: "starting", detail: "Connexion au serveur Codex CLI local", percent: 5 });
        db.exec("UPDATE marker SET value = 'interrupted'");
        throw new Error("Échec Codex de test");
      },
    }));
    try {
      state.pea.exec(`CREATE TABLE protocol_config (key TEXT, value TEXT);
        CREATE TABLE news_items (id INTEGER, title TEXT, source TEXT, source_tier TEXT, published_at TEXT, summary TEXT);
        CREATE TABLE macro_series (series_id TEXT, value REAL, obs_date TEXT);
        CREATE TABLE emotional_checkins (id INTEGER, fear_score REAL, euphoria_score REAL, impulse_score REAL);
        CREATE TABLE decision_cycles (id INTEGER);
        CREATE TABLE macro_events (event_type TEXT, event_timestamp_utc TEXT, title TEXT);`);
      vi.doMock("../src/lib/data/market", () => ({ getLatestPrice: () => null, getPriceSeries: () => [] }));
      reader.exec("BEGIN");
      expect(readMarker()).toBe("original");
      const { POST } = await import("../src/app/api/committee/route");
      const response = await (await POST(request())).text();
      expect(response).toContain("Connexion au serveur Codex CLI local");
      expect(response).toContain("Échec Codex de test");
      expect(response).not.toContain("event: result");
      reader.exec("COMMIT");
      expect(readMarker()).toBe("original");
      expect(fs.readdirSync(state.directory).some((file) => file.endsWith(".before.gz"))).toBe(true);
    } finally {
      reader.close();
      vi.doUnmock("../src/lib/ai/codex-runner");
      vi.doUnmock("../src/lib/data/market");
    }
  });

  it("waits for a competing SQLite writer before confirming installation of a snapshot", async () => {
    const { installDatabaseSnapshot } = await import("../src/lib/db/snapshot-files");
    const { resetCachedDbConnection } = await import("../src/lib/db/client");
    state.pea.pragma("journal_mode = WAL");
    state.pea.exec("UPDATE marker SET value = 'local'");
    const writer = new Database(state.peaPath);
    try {
      writer.exec("BEGIN IMMEDIATE");
      const release = setTimeout(() => writer.exec("ROLLBACK"), 75);
      try {
        await installDatabaseSnapshot(state.peaPath, state.remote.pea.sqlite_gzip, resetCachedDbConnection);
        expect(writer.inTransaction).toBe(false);
        expect(writer.prepare("SELECT value FROM marker").pluck().get()).toBe("original");
      } finally { clearTimeout(release); }
    } finally { writer.close(); }
  });

  it("rolls back a handler's error Response and returns its original status/body", async () => {
    const { withCryptoRoute } = await import("../src/lib/crypto/db/state-session");
    const route = withCryptoRoute(async () => { await changeCrypto(); return Response.json({ error: "invalid order" }, { status: 400 }); }, true);
    const response = await route(request());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid order" });
    expect(await cryptoMarker()).toBe("original");
    expect(remoteMarker("crypto")).toBe("original");
    expect(state.sql).toContain("ROLLBACK");
    expect(state.sql.filter((sql) => sql.includes("INSERT INTO crypto_sim_snapshots"))).toHaveLength(0);
    expect(fs.readdirSync(state.directory).some((file) => file.endsWith(".before.gz"))).toBe(true);
  });

  it("restores local SQLite after a failed cloud COMMIT and invalidates the revision cache", async () => {
    const { withCryptoState } = await import("../src/lib/crypto/db/state-session");
    state.failCommit = true;
    await expect(withCryptoState(async () => { await changeCrypto(); return "ok"; }, true)).rejects.toThrow("COMMIT");
    expect(await cryptoMarker()).toBe("original");
    expect(remoteMarker("crypto")).toBe("original");
    expect(state.remote.crypto.revision).toBe("1");
    state.failCommit = false;
    await withCryptoState(async () => { await changeCrypto("retry"); }, true);
    expect(remoteMarker("crypto")).toBe("retry");
    expect(state.remote.crypto.revision).toBe("2");
  });

  it("upgrades a nested writer, captures once and saves once only after the whole action", async () => {
    const { withCryptoState } = await import("../src/lib/crypto/db/state-session");
    await withCryptoState(async () => {
      await withCryptoState(async () => changeCrypto("first"), true);
      await changeCrypto("last");
      expect(state.sql.some((sql) => sql.includes("INSERT INTO crypto_sim_snapshots"))).toBe(false);
    });
    expect(remoteMarker("crypto")).toBe("last");
    expect(state.sql.filter((sql) => sql.includes("INSERT INTO crypto_sim_snapshots"))).toHaveLength(1);
    expect(state.sql.filter((sql) => sql === "COMMIT")).toHaveLength(1);
    expect(fs.readdirSync(state.directory).some((file) => file.endsWith(".before.gz"))).toBe(false);
  });

  it("persists an autonomous cycle once and reports cloud success only after commit", async () => {
    vi.doMock("../src/lib/crypto/ai/autonomous-agent", async () => {
      const { getPaperPortfolioProjection } = await import("../src/lib/crypto/execution/paper-engine");
      return {
        runAutonomousAiTradingCycle: async (db: Database.Database) => ({
          portfolio: getPaperPortfolioProjection(db), signals: [],
        }),
      };
    });
    try {
      const { POST } = await import("../src/app/api/crypto/autonomous/route");
      const run = () => POST(new Request("https://example.test/api/crypto/autonomous", {
        method: "POST", body: JSON.stringify({ preferredBrain: "QUANT" }),
      }));
      const response = await (await run()).text();
      expect(response).toContain("event: result");
      expect(response).toContain('"step":"cloud_sync"');
      expect(state.remote.crypto.revision).toBe("2");
      expect(state.sql.filter((sql) => sql.includes("INSERT INTO crypto_sim_snapshots"))).toHaveLength(1);

      state.failCommit = true;
      const failed = await (await run()).text();
      expect(failed).toContain("event: error");
      expect(failed).not.toContain('"step":"cloud_sync"');
      expect(failed).not.toContain("event: result");
      expect(state.remote.crypto.revision).toBe("2");
    } finally {
      vi.doUnmock("../src/lib/crypto/ai/autonomous-agent");
    }
  });

  it("serves the last committed status while a cycle's newer snapshot is still uncommitted", async () => {
    const { GET } = await import("../src/app/api/crypto/autonomous/route");
    const { GET: getDashboard } = await import("../src/app/api/crypto/state/route");
    const { GET: getLive } = await import("../src/app/api/crypto/live/route");
    const { withCryptoState } = await import("../src/lib/crypto/db/state-session");
    const { getCryptoDb } = await import("../src/lib/crypto/db/client");
    const { persistCryptoDbToCloud } = await import("../src/lib/crypto/db/cloud-sync");
    const { setAutonomousControlState } = await import("../src/lib/crypto/ai/autonomous-state");
    let resume!: () => void;
    let persisted!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    const ready = new Promise<void>((resolve) => { persisted = resolve; });
    const cycle = withCryptoState(async () => {
      const db = getCryptoDb();
      setAutonomousControlState(db, { brain: "QUANT" });
      await persistCryptoDbToCloud(db);
      persisted();
      await paused;
    });
    const status = () => GET(new Request("https://example.test/api/crypto/autonomous"));
    const dashboard = () => getDashboard(new Request("https://example.test/api/crypto/state"));
    try {
      await Promise.race([ready, cycle]);
      const during = await status();
      expect(during.status).toBe(200);
      expect(await during.json()).toMatchObject({ controlState: { brain: "AUTO" } });
      const page = await dashboard();
      expect(page.status).toBe(200);
      expect((await page.json()).config.autonomous_brain).toBeUndefined();
      const live = await getLive(new Request("https://example.test/api/crypto/live?refresh=0"));
      expect(live.status).toBe(200);
      expect(await live.json()).toMatchObject({ quotesCount: 0, portfolio: expect.any(Object) });
      expect(state.remote.crypto.revision).toBe("1");
      expect(state.snapshotTransfers).toBe(1);
    } finally {
      resume();
      await cycle;
    }
    expect(await (await status()).json()).toMatchObject({ controlState: { brain: "QUANT" } });
    expect(await (await dashboard()).json()).toMatchObject({ config: { autonomous_brain: "QUANT" } });
    expect(state.snapshotTransfers).toBe(2);
  });

  it("reports quota suspension without falling back to a local balance", async () => {
    const { GET } = await import("../src/app/api/crypto/state/route");
    state.quota = true;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const result = await GET(new Request("https://example.test/api/crypto/state"));
      expect(result.status).toBe(503);
      expect(await result.json()).toEqual({ error: expect.stringContaining("quota"), code: "STORAGE_QUOTA" });
      expect(state.remote.crypto.revision).toBe("1");
    } finally { log.mockRestore(); }
  });

  it("keeps default and refresh=0 live polling strictly read-only, even with no recent equity mark", async () => {
    const { GET } = await import("../src/app/api/crypto/live/route");
    const poll = (query = "?refresh=0") => GET(new Request(`https://example.test/api/crypto/live${query}`));
    const initial = state.remote.crypto.sqlite_gzip;
    for (const query of ["?refresh=0", "", "?refresh=0"]) {
      const response = await poll(query);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ quotesCount: 0, portfolio: expect.any(Object) });
      expect(state.remote.crypto.revision).toBe("1");
      expect(state.remote.crypto.sqlite_gzip).toEqual(initial);
    }
    expect(state.snapshotTransfers).toBe(1);
    expect(state.sql).not.toContain("BEGIN");
  });

  it("rejects concurrent access and never hydrates a DB while its first writer runs", async () => {
    const { withCryptoRoute, withCryptoState } = await import("../src/lib/crypto/db/state-session");
    let enter!: () => void; let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const first = withCryptoState(async () => { enter(); await held; await changeCrypto(); }, true);
    await entered;
    const selectsBefore = state.sql.filter((sql) => sql.startsWith("SELECT revision")).length;
    await expect(withCryptoState(async () => "racing read")).rejects.toThrow("déjà en cours");
    const read = withCryptoRoute(async () => Response.json({ marker: await cryptoMarker() }));
    const pending = read(new Request("https://example.test/api/crypto/autonomous"));
    expect(state.sql.filter((sql) => sql.startsWith("SELECT revision"))).toHaveLength(selectsBefore);
    release(); await first;
    expect(remoteMarker("crypto")).toBe("changed");
    expect(await (await pending).json()).toEqual({ marker: "changed" });
  });

  it("does not run actions or create replacement state when cloud hydration fails", async () => {
    const { withCryptoState } = await import("../src/lib/crypto/db/state-session");
    state.failHydrate = true;
    const action = vi.fn();
    await expect(withCryptoState(action, true)).rejects.toThrow("opération annulée");
    expect(action).not.toHaveBeenCalled();
    expect(remoteMarker("crypto")).toBe("original");
  });

  it("restores local-only writes too when the handler returns a failure", async () => {
    const { withCryptoRoute } = await import("../src/lib/crypto/db/state-session");
    state.cloud = false;
    const route = withCryptoRoute(async () => { await changeCrypto(); return new Response("failed", { status: 422 }); }, true);
    expect((await route(request())).status).toBe(422);
    expect(await cryptoMarker()).toBe("original");
    expect(state.sql).toHaveLength(0);
  });

  it("restores PEA writes on HTTP error and on failed COMMIT", async () => {
    const { withPeaRoute, withPeaState } = await import("../src/lib/db/pea-state");
    const { getDb } = await import("../src/lib/db/client");
    const route = withPeaRoute(async () => {
      getDb().prepare("UPDATE marker SET value='bad deposit'").run();
      return Response.json({ error: "bad plan" }, { status: 400 });
    }, true);
    expect((await route(request())).status).toBe(400);
    expect((getDb().prepare("SELECT value FROM marker").get() as any).value).toBe("original");
    state.failCommit = true;
    await expect(withPeaState(async () => { getDb().prepare("UPDATE marker SET value='failed commit'").run(); }, true)).rejects.toThrow("COMMIT");
    expect((getDb().prepare("SELECT value FROM marker").get() as any).value).toBe("original");
    expect(remoteMarker("pea")).toBe("original");
  });

  it("never rewinds committed data because a post-commit cleanup failed", async () => {
    const { withStateLock, getStateContext } = await import("../src/lib/db/state-lock");
    const restored = vi.fn();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await withStateLock("crypto", async () => {
      getStateContext("crypto")!.commit.push(() => { throw new Error("cleanup failed"); });
      getStateContext("crypto")!.rollback.push(restored);
      return "committed";
    });
    expect(result).toBe("committed");
    expect(restored).not.toHaveBeenCalled();
    expect(state.sql).not.toContain("ROLLBACK");
    errorLog.mockRestore();
  });
});
