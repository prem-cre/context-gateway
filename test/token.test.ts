import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { AuthError, signToken, verifyToken } from "../src/token.js";

const SECRET = "unit-test-secret";
const T = "00000000-0000-0000-0000-00000000000a";
const base = { tenantId: T, subject: "ravi", actor: "agent.weekly_summary", purpose: "general_lookup" };
const forge = (header: object, payload: object, secret = SECRET) => {
  const b = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${b(header)}.${b(payload)}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
};
const now = Math.floor(Date.now() / 1000);

describe("run token", () => {
  it("round-trips subject, actor, purpose and tenant", () => {
    const c = verifyToken(signToken(base, SECRET), SECRET);
    assert.deepEqual([c.tenantId, c.subject, c.actor, c.purpose], [T, "ravi", "agent.weekly_summary", "general_lookup"]);
  });
  it("rejects a wrong secret and a tampered payload", () => {
    assert.throws(() => verifyToken(signToken(base, SECRET), "other"), AuthError);
    const [h, , s] = signToken(base, SECRET).split(".");
    const evil = Buffer.from(JSON.stringify({ tid: "x", sub: "ceo", act: "a", purpose: "general_lookup", iat: now, exp: now + 99, jti: "j" })).toString("base64url");
    assert.throws(() => verifyToken(`${h}.${evil}.${s}`, SECRET), AuthError);
  });
  it("rejects expired tokens", () => {
    assert.throws(() => verifyToken(signToken({ ...base, ttlSeconds: -5 }, SECRET), SECRET), AuthError);
  });
  it("rejects alg none and any alg other than HS256", () => {
    const p = { tid: T, sub: "a", act: "b", purpose: "general_lookup", iat: now, exp: now + 60, jti: "j" };
    assert.throws(() => verifyToken(forge({ alg: "none", typ: "JWT" }, p), SECRET), AuthError);
    assert.throws(() => verifyToken(forge({ alg: "HS512", typ: "JWT" }, p), SECRET), AuthError);
    assert.throws(() => verifyToken(`${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(p)).toString("base64url")}.`, SECRET), AuthError);
  });
  it("rejects a purpose that is not in the registry", () => {
    assert.throws(() => verifyToken(signToken({ ...base, purpose: "free text" }, SECRET), SECRET), AuthError);
  });
  it("rejects missing or malformed tenant, subject or actor", () => {
    const ok = { tid: T, sub: "a", act: "b", purpose: "general_lookup", iat: now, exp: now + 60, jti: "j" };
    for (const bad of [{ tid: "" }, { tid: "not-a-uuid" }, { sub: "" }, { act: "" }])
      assert.throws(() => verifyToken(forge({ alg: "HS256", typ: "JWT" }, { ...ok, ...bad }), SECRET), AuthError);
  });
  it("rejects garbage", () => {
    for (const g of ["", "a.b", "a.b.c.d", "....", "not a token"]) assert.throws(() => verifyToken(g, SECRET), AuthError);
  });
});
