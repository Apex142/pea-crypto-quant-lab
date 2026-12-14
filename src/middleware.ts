import { NextRequest, NextResponse } from "next/server";
import { verifyReadRequest, verifyMutationRequest } from "./lib/security/api-auth";

export function middleware(req: NextRequest) {
  if (req.nextUrl.pathname === "/api/session" || req.nextUrl.pathname === "/api/crypto/cron") return NextResponse.next();
  const size = Number(req.headers.get("content-length") ?? 0);
  if (size > 1_048_576) return NextResponse.json({ error: "Requête trop volumineuse." }, { status: 413 });
  const auth = ["GET", "HEAD"].includes(req.method) ? verifyReadRequest(req) : verifyMutationRequest(req);
  return auth.ok ? NextResponse.next() : NextResponse.json({ error: auth.error }, { status: auth.status ?? 401 });
}
export const config = { matcher: "/api/:path*", runtime: "nodejs" };
