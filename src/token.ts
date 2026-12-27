import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

// Purposes come from a registry, never free text. Extend as use cases are added.
export const PURPOSES = new Set(["general_lookup", "weekly_exec_insights", "meeting_to_tasks"]);

export type Claims = { tenantId: string; subject: string; actor: string; purpose: string; iat: number; exp: number; jti: string };
export class AuthError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64url");
const mac = (body: string, secret: string) => createHmac("sha256", secret).update(body).digest();

/**
 * Dev signer. Production tokens come from the platform's identity system and are verified
 * against its public key; this HS256 pair stands in until that exists (see ROADMAP dependencies).
 */
export function signToken(
  c: { tenantId: string; subject: string; actor: string; purpose: string; ttlSeconds?: number },
  secret: string,
): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = { tid: c.tenantId, sub: c.subject, act: c.actor, purpose: c.purpose, iat: now, exp: now + (c.ttlSeconds ?? 300), jti: randomUUID() };
  const body = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64(JSON.stringify(payload))}`;
  return `${body}.${b64(mac(body, secret))}`;
}

export function verifyToken(token: string, secret: string): Claims {
  const fail = (why: string): never => { throw new AuthError(`invalid token: ${why}`); };
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3 || !parts[2]) return fail("malformed");
  const [h, p, s] = parts;
  let header: any, payload: any;
  try { header = JSON.parse(Buffer.from(h, "base64url").toString()); payload = JSON.parse(Buffer.from(p, "base64url").toString()); }
  catch { return fail("malformed"); }
  if (header?.alg !== "HS256") return fail("unsupported algorithm"); // pins the algorithm: no alg=none
  const given = Buffer.from(s, "base64url"), want = mac(`${h}.${p}`, secret);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return fail("bad signature");
  if (typeof payload?.exp !== "number" || payload.exp <= Date.now() / 1000) return fail("expired");
  if (typeof payload.tid !== "string" || !UUID.test(payload.tid)) return fail("tenant");
  for (const k of ["sub", "act"]) if (typeof payload[k] !== "string" || !payload[k]) return fail(k === "sub" ? "subject" : "actor");
  if (!PURPOSES.has(payload.purpose)) return fail("purpose");
  return { tenantId: payload.tid, subject: payload.sub, actor: payload.act, purpose: payload.purpose, iat: payload.iat, exp: payload.exp, jti: payload.jti };
}
