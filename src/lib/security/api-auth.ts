import { accessSecret, hasSession, isCloudProduction } from "./session";
import crypto from "crypto";

/**
 * Constant-time string comparison to prevent timing side-channel attacks on secrets.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Escapes XML-like fence tags inside untrusted external text (RSS headlines, user chat)
 * so untrusted strings can NEVER break out of `<UNTRUSTED_NEWS>` or `<USER_MESSAGE>` fences.
 */
export function sanitizeFenceText(input: string, tagName: string): string {
  if (!input) return "";
  const escapedTag = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`</?\\s*${escapedTag}\\b[^>]*>`, "gi");
  return input.replace(pattern, `[REDACTED_${tagName.toUpperCase()}_TAG]`);
}

/**
 * Verifies authentication on `/api/crypto/cron`:
 * - When `CRON_SECRET` is configured: strictly requires `Authorization: Bearer <CRON_SECRET>`
 *   using constant-time comparison (rejects query-string `?token=` to avoid URL/log leakage).
 * - When `CRON_SECRET` is unset on Vercel: disallows `?force=1` so unauthenticated callers
 *   cannot bypass pause/cadence safeguards.
 */
export function verifyCronRequest(req: Request): {
  ok: boolean;
  status?: number;
  error?: string;
  forceAllowed: boolean;
  authWarning?: string;
} {
  const cronSecret = process.env.CRON_SECRET?.trim();
  const url = new URL(req.url);
  const queryToken = url.searchParams.get("token");

  if (queryToken !== null) {
    return {
      ok: false,
      status: 400,
      error: "Query token (?token=) désactivé pour sécurité. Utilise le header Authorization: Bearer <CRON_SECRET>.",
      forceAllowed: false,
    };
  }

  if (cronSecret) {
    const auth = req.headers.get("authorization") ?? "";
    const prefix = "Bearer ";
    if (!auth.startsWith(prefix)) {
      return { ok: false, status: 401, error: "Unauthorized", forceAllowed: false };
    }
    const provided = auth.slice(prefix.length).trim();
    if (!timingSafeEqualStr(provided, cronSecret)) {
      return { ok: false, status: 401, error: "Unauthorized", forceAllowed: false };
    }
    return { ok: true, forceAllowed: true };
  }

  const isCloudProd = isCloudProduction();
  if (isCloudProd) return { ok: false, status: 503, error: "CRON_SECRET requis en production.", forceAllowed: false };
  return {
    ok: true,
    forceAllowed: !isCloudProd,
    authWarning: isCloudProd
      ? "CRON_SECRET non configuré : paramètre CRON_SECRET dans Vercel + GitHub Secrets pour verrouiller /api/crypto/cron."
      : undefined,
  };
}

/**
 * Protects mutating API routes (`POST` / `PATCH` / `DELETE`):
 * 1) If `APP_API_SECRET` is configured, requires constant-time Bearer or `x-api-secret` header
 *    (unless it is an authenticated same-origin browser request with matching secret).
 * 2) Enforces same-origin CSRF checks on browser requests (`Sec-Fetch-Site` and `Origin` vs `Host`).
 */
export function verifyMutationRequest(req: Request): { ok: boolean; status?: number; error?: string } {
  const appSecret = accessSecret();
  const cronSecret = process.env.CRON_SECRET?.trim();

  const authHeader = req.headers.get("authorization") ?? "";
  const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const apiKeyHeader = (req.headers.get("x-api-secret") ?? "").trim();
  const suppliedSecret = bearerToken || apiKeyHeader;

  if (appSecret) {
    const matchesApp = suppliedSecret ? timingSafeEqualStr(suppliedSecret, appSecret) : false;
    const matchesCron = Boolean(cronSecret && suppliedSecret && timingSafeEqualStr(suppliedSecret, cronSecret));
    if (!matchesApp && !matchesCron && !hasSession(req, appSecret)) {
      return { ok: false, status: 401, error: "Unauthorized: APP_API_SECRET requis." };
    }
    if (matchesApp || matchesCron) return { ok: true };
  } else if (isCloudProduction()) {
    return { ok: false, status: 503, error: "APP_API_SECRET requis en production (ou CRON_SECRET)." };
  }

  // CSRF / cross-site browser protection (zero friction for legitimate same-origin UI)
  const secFetchSite = req.headers.get("sec-fetch-site");
  if (secFetchSite === "cross-site") {
    return { ok: false, status: 403, error: "Forbidden: requête cross-site bloquée (CSRF)." };
  }

  const origin = req.headers.get("origin");
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const reqHost = (req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host).toLowerCase();
      if (reqHost && originHost !== reqHost) {
        return { ok: false, status: 403, error: "Forbidden: origine non autorisée (CSRF)." };
      }
    } catch {
      return { ok: false, status: 403, error: "Forbidden: header Origin invalide." };
    }
  }

  return { ok: true };
}

/** Read APIs contain balances and private history; protect them too. */
export function verifyReadRequest(req: Request): { ok: boolean; status?: number; error?: string } {
  const secret = accessSecret();
  if (!secret) return isCloudProduction()
    ? { ok: false, status: 503, error: "Configurer APP_API_SECRET pour ouvrir cette application privée." }
    : { ok: true };
  const bearer = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? req.headers.get("x-api-secret") ?? "";
  const cron = process.env.CRON_SECRET?.trim();
  if (timingSafeEqualStr(bearer, secret) || (cron && timingSafeEqualStr(bearer, cron)) || hasSession(req, secret)) return { ok: true };
  return { ok: false, status: 401, error: "Connexion requise." };
}
