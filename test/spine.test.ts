import "./work-ontology.js";
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { migrate } from "../src/migrate.js";
import { APP_URL, OWNER_URL, pool } from "../src/db.js";
import { signToken } from "../src/token.js";
import { FakeSource } from "../src/adapter.js";
import { Gateway } from "../src/gateway.js";
import { createServer } from "../src/server.js";

const SECRET = "spine-test-secret";
const A = "00000000-0000-0000-0000-00000000000a";
const B = "00000000-0000-0000-0000-00000000000b";
const owner = pool(OWNER_URL);
const app = pool(APP_URL);
let atlas = "", zeta = "";
let gw: Gateway;

const tok = (tenantId: string, subject: string) =>
  signToken({ tenantId, subject, actor: "agent.test", purpose: "general_lookup" }, SECRET);
const strip = <T extends { ledgerSeq?: number }>(r: T) => { const { ledgerSeq, ...rest } = r; return rest; };

async function ledgerRows(tenant: string) {
  return (await owner.query("SELECT seq, subject, outcome, reason, target FROM core.ledger WHERE tenant_id = $1 ORDER BY seq", [tenant])).rows;
}
async function verify(tenant: string) {
  const c = await owner.connect();
  try {
    await c.query("SELECT set_config('app.tenant_id', $1, false)", [tenant]);
    return (await c.query("SELECT core.ledger_verify() AS bad")).rows[0].bad as string | null;
  } finally { c.release(); }
}

before(() => migrate());
after(async () => { await owner.end(); await app.end(); });
beforeEach(async () => {
  await owner.query("DELETE FROM core.ledger");
  await owner.query("DELETE FROM core.identity");
  await owner.query("DELETE FROM core.link");
  atlas = (await owner.query("INSERT INTO core.identity (tenant_id, type, domain, cluster, source_id) VALUES ($1,'work.project','delivery','south','atlas') RETURNING id", [A])).rows[0].id;
  zeta = (await owner.query("INSERT INTO core.identity (tenant_id, type, source_id) VALUES ($1,'work.project','zeta') RETURNING id", [B])).rows[0].id;
  gw = new Gateway(app, new FakeSource([
    { tenantId: A, type: "work.project", sourceId: "atlas", properties: { name: "Atlas", status: "blocked" }, readers: ["ravi"] },
    { tenantId: B, type: "work.project", sourceId: "zeta", properties: { name: "Zeta", status: "green" }, readers: ["zed"] },
  ]), SECRET);
});

describe("Read a record", () => {
  it("a person the module allows gets the record, live from the module", async () => {
    const r = await gw.readRecord(tok(A, "ravi"), atlas);
    assert.equal(r.status, "ok");
    if (r.status === "ok") assert.deepEqual(r.record, { id: atlas, type: "work.project", properties: { name: "Atlas", status: "blocked" } });
  });

  it("a person the module does not allow is refused and sees nothing", async () => {
    const r = await gw.readRecord(tok(A, "priya"), atlas);
    assert.deepEqual(strip(r), { status: "denied", reason: "not_permitted" });
  });

  it("both requests are in the ledger, in order, with the true reasons, and the chain verifies", async () => {
    await gw.readRecord(tok(A, "ravi"), atlas);
    await gw.readRecord(tok(A, "priya"), atlas);
    const rows = await ledgerRows(A);
    assert.deepEqual(rows.map((r) => [r.seq, r.subject, r.outcome, r.reason]),
      [["1", "ravi", "allowed", null], ["2", "priya", "denied", "module_forbidden"]]);
    assert.equal(await verify(A), null);
  });

  it("copies domain and cluster from the identity into the ledger row", async () => {
    await gw.readRecord(tok(A, "ravi"), atlas);
    const r = (await owner.query("SELECT domain, cluster FROM core.ledger WHERE tenant_id=$1", [A])).rows[0];
    assert.deepEqual(r, { domain: "delivery", cluster: "south" });
  });

  it("another tenant asking for this record gets exactly the same answer as a refused person or an unknown id", async () => {
    const forbidden = strip(await gw.readRecord(tok(A, "priya"), atlas));
    const crossTenant = strip(await gw.readRecord(tok(B, "zed"), atlas));
    const unknown = strip(await gw.readRecord(tok(A, "ravi"), "00000000-0000-0000-0000-0000000000ff"));
    const garbage = strip(await gw.readRecord(tok(A, "ravi"), "not-a-uuid"));
    assert.deepEqual(crossTenant, forbidden);
    assert.deepEqual(unknown, forbidden);
    assert.deepEqual(garbage, forbidden);
  });

  it("a cross-tenant attempt is logged in the asker's chain and never touches the owner's chain", async () => {
    await gw.readRecord(tok(B, "zed"), atlas);
    assert.equal((await ledgerRows(A)).length, 0);
    const b = await ledgerRows(B);
    assert.deepEqual(b.map((r) => [r.outcome, r.reason]), [["denied", "not_found"]]);
  });

  it("when the module is down the request is logged as an error and returns unavailable", async () => {
    const down = new Gateway(app, { read: async () => { throw new Error("source down"); } }, SECRET);
    const r = strip(await down.readRecord(tok(A, "ravi"), atlas));
    assert.deepEqual(r, { status: "unavailable" });
    assert.deepEqual((await ledgerRows(A)).map((x) => [x.outcome, x.reason]), [["error", "module_error"]]);
  });

  it("rejects a bad token before touching anything: no data, no ledger row", async () => {
    await assert.rejects(gw.readRecord("garbage", atlas), /token/i);
    await assert.rejects(gw.readRecord(signToken({ tenantId: A, subject: "ravi", actor: "a", purpose: "general_lookup" }, "wrong"), atlas));
    assert.equal((await ledgerRows(A)).length, 0);
  });
});

describe("the ledger", () => {
  it("fails the request, and returns no data, if the ledger write fails", async () => {
    await owner.query("CREATE FUNCTION core.boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'ledger down'; END $$");
    await owner.query("CREATE TRIGGER boom BEFORE INSERT ON core.ledger FOR EACH ROW EXECUTE FUNCTION core.boom()");
    try {
      await assert.rejects(gw.readRecord(tok(A, "ravi"), atlas), /ledger down/);
    } finally {
      await owner.query("DROP TRIGGER boom ON core.ledger");
      await owner.query("DROP FUNCTION core.boom()");
    }
    assert.equal((await ledgerRows(A)).length, 0);
  });

  it("cannot be updated or deleted by the app role", async () => {
    await gw.readRecord(tok(A, "ravi"), atlas);
    const c = await app.connect();
    try {
      await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      await assert.rejects(c.query("UPDATE core.ledger SET outcome = 'allowed'"), /permission denied/);
      await c.query("ROLLBACK"); await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      await assert.rejects(c.query("DELETE FROM core.ledger"), /permission denied/);
    } finally { await c.query("ROLLBACK"); c.release(); }
  });

  it("is invisible to other tenants, and a tenant cannot write into another tenant's chain", async () => {
    await gw.readRecord(tok(A, "ravi"), atlas);
    const c = await app.connect();
    try {
      await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [B]);
      assert.equal(Number((await c.query("SELECT count(*) FROM core.ledger")).rows[0].count), 0);
      await assert.rejects(c.query(
        "INSERT INTO core.ledger (tenant_id, seq, at, subject, actor, purpose, operation, outcome, prev_hash, hash) VALUES ($1,99,now(),'x','x','x','x','allowed','x','x')", [A]));
    } finally { await c.query("ROLLBACK"); c.release(); }
  });

  it("detects a rewritten row", async () => {
    for (const s of ["ravi", "priya", "ravi"]) await gw.readRecord(tok(A, s), atlas);
    assert.equal(await verify(A), null);
    await owner.query("UPDATE core.ledger SET outcome = 'allowed' WHERE tenant_id = $1 AND seq = 2", [A]);
    assert.equal(await verify(A), "2");
  });

  it("detects a deleted row in the middle", async () => {
    for (const s of ["ravi", "priya", "ravi"]) await gw.readRecord(tok(A, s), atlas);
    await owner.query("DELETE FROM core.ledger WHERE tenant_id = $1 AND seq = 2", [A]);
    assert.equal(await verify(A), "3");
  });

  it("keeps one unbroken chain under concurrent requests", async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => gw.readRecord(tok(A, i % 2 ? "ravi" : "priya"), atlas)));
    assert.equal((await ledgerRows(A)).length, 20);
    assert.equal(await verify(A), null);
  });
});

describe("HTTP", () => {
  let base = ""; let server: ReturnType<typeof createServer>;
  before(async () => { server = createServer(() => gw); await new Promise<void>((r) => server.listen(0, r)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
  after(() => new Promise((r) => server.close(r)));
  const get = (path: string, token?: string) => fetch(base + path, { headers: token ? { authorization: `Bearer ${token}` } : {} });

  it("200 for a permitted read, 403 for a refused one, 401 without a valid token", async () => {
    const ok = await get(`/records/${atlas}`, tok(A, "ravi"));
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as any).record.properties.name, "Atlas");
    const no = await get(`/records/${atlas}`, tok(A, "priya"));
    assert.equal(no.status, 403);
    assert.equal(((await no.json()) as any).reason, "not_permitted");
    assert.equal((await get(`/records/${atlas}`)).status, 401);
    assert.equal((await get(`/records/${atlas}`, "junk")).status, 401);
  });
  it("500 with a generic body when the ledger write fails (no internals leaked)", async () => {
    await owner.query("CREATE FUNCTION core.boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'secret ledger detail'; END $$");
    await owner.query("CREATE TRIGGER boom BEFORE INSERT ON core.ledger FOR EACH ROW EXECUTE FUNCTION core.boom()");
    try {
      const r = await get(`/records/${atlas}`, tok(A, "ravi"));
      assert.equal(r.status, 500);
      assert.ok(!(await r.text()).includes("secret"));
    } finally {
      await owner.query("DROP TRIGGER boom ON core.ledger");
      await owner.query("DROP FUNCTION core.boom()");
    }
  });
});
