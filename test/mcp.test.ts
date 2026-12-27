import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { Gateway } from "../src/gateway.js";
import { mcpServer, TOOL_NAMES } from "../src/mcp.js";
import { migrate } from "../src/migrate.js";
import { APP_URL, OWNER_URL, pool } from "../src/db.js";
import { A, B, SECRET, buildWorld, wipe } from "./world.js";

const owner = pool(OWNER_URL), app = pool(APP_URL);
let url = "", server: ReturnType<typeof mcpServer>, w: Awaited<ReturnType<typeof buildWorld>>;
const BEARER = "mcp-test-bearer";

const rpc = async (method: string, params?: unknown, bearer = BEARER) => {
  const r = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return { status: r.status, body: r.status === 200 ? await r.json() as any : null, headers: r.headers };
};
const call = async (name: string, args: Record<string, unknown>) => {
  const r = await rpc("tools/call", { name, arguments: args });
  assert.equal(r.status, 200);
  return r.body.result as { isError: boolean; structuredContent: any; content: { text: string }[] };
};

before(async () => {
  await migrate();
  w = await buildWorld(owner, app);
  const gateway = new Gateway(app, w.source, SECRET);
  server = mcpServer({ gateway, secret: SECRET, dev: { bearer: BEARER, identity: { tenantId: A, subject: "ceo" } } });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
after(async () => { server.close(); await wipe(owner); await owner.end(); await app.end(); });

describe("MCP surface", () => {
  it("speaks the MCP handshake and sets a session id", async () => {
    const r = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "an-agent-runtime", version: "1.0" } });
    assert.equal(r.body.result.protocolVersion, "2025-06-18");
    assert.ok(r.headers.get("mcp-session-id"));
  });
  it("refuses a wrong or missing bearer", async () => {
    assert.equal((await rpc("tools/list", {}, "nope")).status, 401);
  });
  it("lists tools with plain schemas (no additionalProperties anywhere)", async () => {
    const r = await rpc("tools/list");
    assert.deepEqual(r.body.result.tools.map((t: any) => t.name), TOOL_NAMES);
    assert.ok(!JSON.stringify(r.body.result.tools).includes("additionalProperties"));
  });
  it("find_records then traverse answers the headline question end to end", async () => {
    const found = await call("find_records", { text: "acme", type: "crm.client" });
    assert.equal(found.isError, false);
    assert.deepEqual(found.structuredContent.matches.map((m: any) => m.id), [w.ids.acme], "tenant A's Acme only, not tenant B's");
    const t = await call("traverse", { start: w.ids.acme, steps: [
      { link: "has_project", where: { status: "active" } },
      { link: "has_approval", where: { kind: "discount", state: "pending", pending_days: { gt: 7 } } }] });
    assert.deepEqual(t.structuredContent.results.map((n: any) => n.properties.pending_days).sort((x: number, y: number) => x - y), [9, 12]);
    assert.equal(t.structuredContent.complete, true);
  });
  it("aggregate and orient work, and orient without an id returns the ontology", async () => {
    const a = await call("aggregate", { start: w.ids.acme, steps: [{ link: "has_project" }, { link: "has_approval" }], fn: "sum", field: "amount" });
    assert.equal(a.structuredContent.total, 14000 + 5000 + 8000 + 2000 + 100);
    const o = await call("orient", {});
    assert.ok(o.structuredContent.ontology.types);
    const o2 = await call("orient", { id: w.ids.atlas });
    assert.ok(o2.structuredContent.links.length > 0);
  });
  it("bad arguments come back as a readable error result, not a crash", async () => {
    const bad = await call("traverse", { start: w.ids.acme, steps: [{ link: "no_such_link" }] });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /unknown_link/);
    const none = await call("find_records", { text: "" });
    assert.equal(none.isError, true);
  });
  it("is fixed to its one tenant: another tenant's record is not reachable", async () => {
    const r = await call("read_record", { id: w.ids.zeta });
    assert.equal(r.structuredContent.status, "denied");
  });
  it("an unknown tool is a protocol error", async () => {
    const r = await rpc("tools/call", { name: "drop_everything", arguments: {} });
    assert.equal(r.body.error.code, -32602);
  });
  it("tenant B's data stays out of tenant A's find", async () => {
    const found = await call("find_records", { text: "zeta" });
    assert.deepEqual(found.structuredContent.matches, []);
    void B;
  });
});
