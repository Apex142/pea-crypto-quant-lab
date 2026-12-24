import { afterEach, describe, expect, it, vi } from "vitest";
import { reserveGeminiBudget, persistGeminiReservation, GEMINI_LANE_LIMITS, GEMINI_MODEL_LIMITS, type BudgetState, type GeminiLane } from "../src/lib/crypto/ai/brains/gemini-budget";
import { generateWithActiveGemini } from "../src/lib/crypto/ai/brains/gemini-discovery";
import { readExactGeminiChat, saveExactGeminiChat } from "../src/lib/crypto/ai/brains/gemini-chat-cache";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { nextPacificMidnight, readGeminiPause } from "../src/lib/crypto/ai/brains/gemini-quota";
const start = Date.parse("2026-12-24T08:00:00Z");
const lite = "gemini-3.5-flash-lite", other = "gemini-3.1-flash-lite", premium = "gemini-4-hydrogen";
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("Free-tier hard budget", () => {
  it("simulates 31 days of 15-minute routine + priority cycles and chat, retaining margin on every model", () => {
    let state: BudgetState | undefined;
    for (let d=0; d<31; d++) {
      for (let i=0; i<96; i++) {
        const now = start + (d*96+i)*15*60_000;
        for (const lane of ["routine", "priority", "emergency", "chat"] as GeminiLane[]) {
          const candidates = lane === "priority" || lane === "emergency" ? [premium, "gemini-3.8-flash", lite, other] : [lite, other];
          for (const model of candidates) {
            const result = reserveGeminiBudget(state, { lane, model, now, requestId:`${d}/${i}/${lane}` });
            if (result.ok) { state=result.state; break; }
            if (!result.modelOnly) break;
          }
        }
      }
      expect(state!.total).toBe(144);
      for (const [lane, limit] of Object.entries(GEMINI_LANE_LIMITS)) expect(state!.lanes[lane as GeminiLane]?.count).toBe(limit);
      for (const [model, count] of Object.entries(state!.models)) expect(count).toBeLessThanOrEqual(GEMINI_MODEL_LIMITS[model]);
    }
  });
  it("counts attempts before dispatch and allows only one logical routine request per quarter hour", async () => {
    const db = openCryptoDatabase(":memory:");
    try {
      const req = { now:start, lane:"routine" as const, model:lite, requestId:"first" };
      expect(await persistGeminiReservation(req, db)).toMatchObject({ ok:true });
      expect(await persistGeminiReservation({ ...req, model:other }, db)).toMatchObject({ ok:true, state:{ total:2 } });
      expect(await persistGeminiReservation({ ...req, requestId:"second", now:start+60_000 }, db)).toMatchObject({ ok:false, modelOnly:false });
      expect(await persistGeminiReservation({ ...req, requestId:"third", now:start+15*60_000 }, db)).toMatchObject({ ok:true, state:{ total:3 } });
    } finally { db.close(); }
  });
  it("blocks zero/unknown quota models, resets at Pacific midnight including DST, and keeps ambiguity conservative", () => {
    expect(reserveGeminiBudget(undefined,{ lane:"priority",model:"gemini-4-neon",now:start,requestId:"1" })).toMatchObject({ ok:false, modelOnly:true });
    expect(nextPacificMidnight(start+23*3600_000)).toBe(start+86400_000);
    expect(nextPacificMidnight(Date.parse("2027-07-12T10:00:00Z"))).toBe(Date.parse("2027-07-13T07:00:00Z"));
    expect(readGeminiPause(429,null,"",start)).toMatchObject({ projectWide:true });
  });
  it("only reuses chat responses for identical context and expires them", () => {
    const db = openCryptoDatabase(":memory:");
    try {
      saveExactGeminiChat(db, "prompt A", "reply A", start);
      expect(readExactGeminiChat(db,"prompt A",start+1000)).toBe("reply A");
      expect(readExactGeminiChat(db,"prompt B",start+1000)).toBeNull();
      expect(readExactGeminiChat(db,"prompt A",start+5*60_000)).toBeNull();
    } finally { db.close(); }
  });
  it("does not fan out on 503 or recontact Gemini before the cadence allows it", async () => {
    vi.useFakeTimers(); vi.setSystemTime(start);
    const db=openCryptoDatabase(":memory:");
    const fetch=vi.spyOn(globalThis,"fetch").mockResolvedValue(new Response("unavailable",{status:503}));
    try {
      const req={ apiKey:"fake",prompt:"example",quotaDb:db,budgetLane:"routine" as const };
      await expect(generateWithActiveGemini(req)).rejects.toThrow();
      await expect(generateWithActiveGemini(req)).rejects.toThrow("Cadence");
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  });
});
