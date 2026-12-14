import { afterEach, describe, expect, it, vi } from "vitest";
import { accessSecret, createSession, hasSession, SESSION_COOKIE, SESSION_SECONDS } from "../src/lib/security/session";
import { verifyCronRequest, verifyMutationRequest, verifyReadRequest } from "../src/lib/security/api-auth";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { executePaperOrder, resetPaperPortfolio } from "../src/lib/crypto/execution/paper-engine";

afterEach(() => vi.unstubAllEnvs());
describe("Private access and data preservation", () => {
  it("fails closed in cloud without secrets, including read and cron endpoints", () => {
    vi.stubEnv("VERCEL", "1"); vi.stubEnv("APP_API_SECRET", ""); vi.stubEnv("CRON_SECRET", "");
    const req = new Request("https://app.test/api/crypto/state");
    expect(verifyReadRequest(req)).toMatchObject({ ok: false, status: 503 });
    expect(verifyMutationRequest(req)).toMatchObject({ ok: false, status: 503 });
    expect(verifyCronRequest(req)).toMatchObject({ ok: false, status: 503 });
  });
  it("accepts signed sessions without exposing the secret to browser JavaScript", () => {
    vi.stubEnv("APP_API_SECRET", "strong-test-secret");
    const now = Date.now();
    const token = createSession(accessSecret(), now);
    const req = new Request("https://app.test/api/settings", { method: "POST", headers: { cookie: `${SESSION_COOKIE}=${token}`, origin: "https://app.test" } });
    expect(token).not.toContain(accessSecret());
    expect(verifyReadRequest(req).ok).toBe(true);
    expect(verifyMutationRequest(req).ok).toBe(true);
    expect(hasSession(req, accessSecret(), now + SESSION_SECONDS * 1000 + 1)).toBe(false);
    expect(hasSession(req, "rotated-secret", now)).toBe(false);
    expect(hasSession(new Request(req, { headers: { cookie: `${SESSION_COOKIE}=${token.slice(0, -2)}xx` } }), accessSecret())).toBe(false);
  });
  it("does not let authenticated cookies bypass browser origin checks", () => {
    vi.stubEnv("APP_API_SECRET", "test-secret");
    const req = new Request("https://app.test/api/crypto/paper", { method: "POST", headers: { cookie: `${SESSION_COOKIE}=${createSession(accessSecret())}`, origin: "https://evil.test" } });
    expect(verifyMutationRequest(req)).toMatchObject({ ok: false, status: 403 });
  });
  it("archives every deleted paper table before an explicit reset", () => {
    const db = openCryptoDatabase(":memory:");
    try {
      const asset = db.prepare("SELECT asset_key,symbol FROM crypto_assets WHERE symbol='BTC'").get() as { asset_key: string; symbol: string };
      executePaperOrder(db, { clientRequestId: "ARCHIVE_BUY", assetKey: asset.asset_key, symbol: asset.symbol, side: "BUY", orderType: "MARKET", notionalUsd: 20, currentPriceUsd: 100, stopLossUsd: 95, riskProfile: "CONVEXITY" });
      const originalOrders = db.prepare("SELECT * FROM paper_orders").all();
      const originalPostings = db.prepare("SELECT * FROM paper_postings").all();
      resetPaperPortfolio(db, 100);
      const row = db.prepare("SELECT payload_json FROM paper_session_archives ORDER BY id DESC LIMIT 1").get() as { payload_json: string };
      const archived = JSON.parse(row.payload_json);
      expect(archived.paper_orders).toEqual(originalOrders);
      expect(archived.paper_postings).toEqual(originalPostings);
      expect(db.prepare("SELECT COUNT(*) AS n FROM paper_orders").get()).toEqual({ n: 0 });
      expect(db.pragma("quick_check", { simple: true })).toBe("ok");
    } finally { db.close(); }
  });
});
