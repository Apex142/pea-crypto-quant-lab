import crypto from "node:crypto";

export const SESSION_COOKIE = "quant_session";
export const SESSION_SECONDS = 12 * 60 * 60;
export function isCloudProduction(): boolean {
  return process.env.VERCEL === "1" || process.env.NODE_ENV === "production";
}
export function accessSecret(): string {
  return process.env.APP_API_SECRET?.trim() || (isCloudProduction() ? process.env.CRON_SECRET?.trim() : "") || "";
}
export function createSession(secret: string, now = Date.now()): string {
  if (!secret) throw new Error("Secret d'accès manquant.");
  const payload = `v1.${Math.floor(now / 1000) + SESSION_SECONDS}.${crypto.randomBytes(16).toString("base64url")}`;
  return `${payload}.${crypto.createHmac("sha256", secret).update(payload).digest("base64url")}`;
}
export function hasSession(req: Request, secret: string, now = Date.now()): boolean {
  if (!secret) return false;
  const token = (req.headers.get("cookie") ?? "").split(";").map(v => v.trim()).find(v => v.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (!token || token.length > 200) return false;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1" || !/^\d+$/.test(parts[1])) return false;
  const expiry = Number(parts[1]);
  if (expiry <= now / 1000 || expiry > now / 1000 + SESSION_SECONDS + 1) return false;
  const expected = crypto.createHmac("sha256", secret).update(parts.slice(0, 3).join(".")).digest("base64url");
  const supplied = Buffer.from(parts[3]);
  const comparison = Buffer.from(expected);
  return supplied.length === comparison.length && crypto.timingSafeEqual(supplied, comparison);
}
