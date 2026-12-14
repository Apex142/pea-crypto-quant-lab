import { NextResponse } from "next/server";
import { accessSecret, createSession, hasSession, isCloudProduction, SESSION_COOKIE, SESSION_SECONDS } from "@/lib/security/session";
import { timingSafeEqualStr } from "@/lib/security/api-auth";

export const dynamic = "force-dynamic";
const attempts = new Map<string, { started: number; count: number }>();
export async function GET(req: Request) {
  const secret = accessSecret();
  return NextResponse.json({ configured: Boolean(secret), required: Boolean(secret) || isCloudProduction(), authenticated: secret ? hasSession(req, secret) : !isCloudProduction() });
}
export async function POST(req: Request) {
  if (req.headers.get("sec-fetch-site") === "cross-site" || (req.headers.get("origin") && req.headers.get("origin") !== new URL(req.url).origin)) {
    return NextResponse.json({ error: "Origine non autorisée." }, { status: 403 });
  }
  const secret = accessSecret();
  if (!secret) return NextResponse.json({ error: "Configurer APP_API_SECRET côté serveur." }, { status: 503 });
  const key = req.headers.get("x-forwarded-for")?.split(",")[0] ?? "local";
  const now = Date.now();
  if (attempts.size > 1000) for (const [k,v] of attempts) if (now - v.started > 60_000) attempts.delete(k);
  const entry = attempts.get(key);
  const current = entry && now - entry.started < 60_000 ? entry : { started: now, count: 0 };
  current.count++; attempts.set(key, current);
  if (current.count > 8) return NextResponse.json({ error: "Trop de tentatives. Réessaie dans une minute." }, { status: 429 });
  const body = await req.json().catch(() => null);
  if (typeof body?.secret !== "string" || body.secret.length > 512 || !timingSafeEqualStr(body.secret, secret)) return NextResponse.json({ error: "Secret incorrect." }, { status: 401 });
  const response = NextResponse.json({ ok: true });
  response.cookies.set(SESSION_COOKIE, createSession(secret), { httpOnly: true, secure: new URL(req.url).protocol === "https:", sameSite: "strict", path: "/", maxAge: SESSION_SECONDS });
  return response;
}
