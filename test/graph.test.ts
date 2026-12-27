import "./work-ontology.js";
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { migrate } from "../src/migrate.js";
import { APP_URL, OWNER_URL, pool } from "../src/db.js";
import { FakeMetrics } from "../src/adapter.js";
import { Gateway } from "../src/gateway.js";
import { InvalidRequest } from "../src/errors.js";
import { createServer } from "../src/server.js";
import { ONTOLOGY } from "../src/ontology.js";
import { A, B, SECRET, buildWorld, tok } from "./world.js";

const owner = pool(OWNER_URL), app = pool(APP_URL);
let w: Awaited<ReturnType<typeof buildWorld>>;
let gw: Gateway;

const ok = <T extends { status: string }>(r: T) => { assert.equal(r.status, "ok", JSON.stringify(r)); return r as Extract<T, { status: "ok" }>; };
const strip = <T extends { ledgerSeq?: number }>(r: T) => { const { ledgerSeq, ...rest } = r; return rest; };
const sorted = (xs: string[]) => [...xs].sort();
const DEMO = [
  { link: "has_project", where: { status: "active" } },
  { link: "has_approval", where: { kind: "discount", state: "pending", pending_days: { gt: 7 } } },
];
const mk = () => new Gateway(app, w.source, SECRET, { metrics: new FakeMetrics({ "delivery.on_time@2": { value: 0.87, asOf: "2026-11-15T23:59:00+05:30" } }) });

before(() => migrate());
after(async () => { await owner.end(); await app.end(); });
beforeEach(async () => { w = await buildWorld(owner, app); gw = mk(); });

describe("Traverse: the headline question", () => {
  it("active Acme projects with a discount approval pending more than 7 days", async () => {
    const r = ok(await gw.traverse(tok(A, "priya"), { start: w.ids.acme, steps: DEMO }));
    assert.deepEqual(sorted(r.results.map((n) => n.id)), sorted([w.ids.ap1, w.ids.ap3]));
    assert.deepEqual(sorted([...new Set(r.results.map((n) => n.path[1]))]), sorted([w.ids.atlas, w.ids.borealis]));
    assert.deepEqual(r.results.find((n) => n.id === w.ids.ap1)!.path, [w.ids.acme, w.ids.atlas, w.ids.ap1]);
    assert.equal(r.results.find((n) => n.id === w.ids.ap1)!.properties.amount, 14000); // live properties on the result
    assert.deepEqual([r.withheld, r.truncated, r.complete], [0, false, true]);
    assert.deepEqual(r.hops, [{ link: "has_project", kept: 2 }, { link: "has_approval", kept: 2 }]);
  });
});

describe("Traverse: permission at every hop", () => {
  it("an approval the asker can open is NOT reachable through a project they cannot open", async () => {
    w.source.get(A, "atlas").readers = ["ravi"]; // Priya cannot open Atlas; she can still open ap1 directly
    const r = ok(await gw.traverse(tok(A, "priya"), { start: w.ids.acme, steps: DEMO }));
    assert.deepEqual(r.results.map((n) => n.id), [w.ids.ap3]);
    assert.equal(r.withheld, 1);
    assert.equal(r.complete, false);
    const text = JSON.stringify(r);
    assert.ok(!text.includes(w.ids.atlas) && !text.includes(w.ids.ap1) && !text.includes("Atlas"), "nothing about the withheld record may leak");
  });
  it("an end record the asker cannot open is withheld and counted", async () => {
    w.source.get(A, "ap3").readers = ["ravi"];
    const r = ok(await gw.traverse(tok(A, "priya"), { start: w.ids.acme, steps: DEMO }));
    assert.deepEqual(r.results.map((n) => n.id), [w.ids.ap1]);
    assert.equal(r.withheld, 1);
  });
  it("a start record the asker cannot open is refused exactly like an unknown one", async () => {
    w.source.get(A, "acme").readers = ["ravi"];
    const refused = strip(await gw.traverse(tok(A, "priya"), { start: w.ids.acme, steps: DEMO }));
    const unknown = strip(await gw.traverse(tok(A, "priya"), { start: "00000000-0000-0000-0000-0000000000ff", steps: DEMO }));
    assert.deepEqual(refused, { status: "denied", reason: "not_permitted" });
    assert.deepEqual(unknown, refused);
  });
  it("another tenant gets the same refusal and only ever sees its own graph", async () => {
    const cross = strip(await gw.traverse(tok(B, "zed"), { start: w.ids.acme, steps: DEMO }));
    assert.deepEqual(cross, { status: "denied", reason: "not_permitted" });
    const own = ok(await gw.traverse(tok(B, "zed"), { start: w.ids.acme_b, steps: [{ link: "has_project" }] }));
    assert.deepEqual(own.results.map((n) => n.id), [w.ids.zeta]);
  });
  it("properties are only requested from the module where they are needed", async () => {
    const seen: boolean[] = [];
    const spy = new Gateway(app, { read: (c, r) => w.source.read(c, r), readMany: async (c, refs, o) => { seen.push(o.properties); return w.source.readMany(c, refs, o); } }, SECRET);
    ok(await spy.traverse(tok(A, "priya"), { start: w.ids.acme, steps: [{ link: "has_project" }, { link: "has_approval" }] }));
    assert.deepEqual(seen, [false, true]); // hop 1 needs permission only; the last hop returns live properties
  });
});

describe("Traverse: shape of the walk", () => {
  it("returns a node once even when several branches reach it, and does not walk back into visited nodes", async () => {
    const shared = ok(await gw.traverse(tok(A, "priya"), { start: w.ids.acme, steps: [{ link: "has_project" }, { link: "governed_by" }] }));
    assert.deepEqual(shared.results.map((n) => n.id), [w.ids.msa]);
    const loop = ok(await gw.traverse(tok(A, "priya"), { start: w.ids.acme, steps: [{ link: "has_project" }, { link: "governed_by" }, { link: "contract_of" }] }));
    assert.deepEqual(loop.results, []); // contract_of leads back to Acme, which is already visited
  });
  it("follows links backwards by their inverse name", async () => {
    const r = ok(await gw.traverse(tok(A, "priya"), { start: w.ids.msa, steps: [{ link: "governs" }] }));
    assert.deepEqual(sorted(r.results.map((n) => n.id)), sorted([w.ids.atlas, w.ids.borealis, w.ids.cobalt]));
  });
  it("caps the number of nodes per hop and says so", async () => {
    const small = new Gateway(app, w.source, SECRET, { maxFanout: 2 });
    const r = ok(await small.traverse(tok(A, "priya"), { start: w.ids.acme, steps: [{ link: "has_project" }] }));
    assert.equal(r.results.length, 2);
    assert.deepEqual([r.truncated, r.complete], [true, false]);
  });
});

describe("invalid requests", () => {
  it("rejects more than 4 steps, unknown links, bad filters and unknown properties", async () => {
    const t = tok(A, "priya"), start = w.ids.acme;
    const five = Array.from({ length: 5 }, () => ({ link: "has_project" }));
    await assert.rejects(gw.traverse(t, { start, steps: five }), /too_many_steps/);
    await assert.rejects(gw.traverse(t, { start, steps: [{ link: "nope" }] }), /unknown_link/);
    await assert.rejects(gw.traverse(t, { start, steps: [{ link: "has_project", where: { status: { like: "a%" } } as any }] }), /bad_filter/);
    await assert.rejects(gw.traverse(t, { start, steps: [{ link: "has_project", where: { colour: "red" } }] }), /unknown_property/);
    await assert.rejects(gw.traverse(t, { start, steps: [] }), /no_steps/);
  });
  it("rejects a step that does not follow from the start type, and logs it", async () => {
    await assert.rejects(gw.traverse(tok(A, "priya"), { start: w.ids.acme, steps: [{ link: "has_task" }] }), InvalidRequest);
    const row = (await owner.query("SELECT outcome, reason FROM core.ledger WHERE tenant_id=$1 ORDER BY seq DESC LIMIT 1", [A])).rows[0];
    assert.equal(row.outcome, "denied");
    assert.match(row.reason, /^invalid_request:step_mismatch/);
  });
  it("does not reveal anything about another tenant's record when the steps are invalid", async () => {
    const r = strip(await gw.traverse(tok(B, "zed"), { start: w.ids.acme, steps: [{ link: "has_task" }] }));
    assert.deepEqual(r, { status: "denied", reason: "not_permitted" });
  });
});

describe("Orient and Aggregate", () => {
  it("orient lists the links a record has, with counts of what the asker can open", async () => {
    const r = ok(await gw.orient(tok(A, "priya"), w.ids.acme));
    assert.deepEqual(r.links.map((l) => [l.link, l.direction, l.type, l.count]).sort(),
      [["has_contract", "out", "legal.contract", 1], ["has_project", "out", "work.project", 3]]);
    assert.equal(r.withheld, 0);
    w.source.get(A, "cobalt").readers = ["ravi"];
    const r2 = ok(await gw.orient(tok(A, "priya"), w.ids.acme));
    assert.equal(r2.links.find((l) => l.link === "has_project")!.count, 2);
    assert.equal(r2.withheld, 1);
  });
  it("orient without an id returns the ontology and its snapshot, and touches no data", async () => {
    const r = ok(await gw.orient(tok(A, "priya")));
    assert.equal(r.ontology.version, ONTOLOGY.version);
    assert.match(r.ontology.snapshot, /^[0-9a-f]{64}$/);
    assert.ok(r.ontology.types["work.project"]);
  });
  it("aggregate counts and sums over what the asker can open, grouped by a live property", async () => {
    const steps = [{ link: "has_project", where: { status: "active" } }, { link: "has_approval" }];
    const sum = ok(await gw.aggregate(tok(A, "priya"), { start: w.ids.acme, steps, fn: "sum", field: "amount", groupBy: "kind" }));
    assert.equal(sum.total, 27100);
    assert.deepEqual(sum.groups, { discount: 27000, travel: 100 });
    const cnt = ok(await gw.aggregate(tok(A, "priya"), { start: w.ids.acme, steps, fn: "count" }));
    assert.deepEqual([cnt.total, cnt.nodes, cnt.complete], [4, 4, true]);
  });
  it("aggregate says when it is partial because records were withheld", async () => {
    w.source.get(A, "ap1").readers = ["ravi"];
    const r = ok(await gw.aggregate(tok(A, "priya"), { start: w.ids.acme, steps: [{ link: "has_project", where: { status: "active" } }, { link: "has_approval" }], fn: "sum", field: "amount" }));
    assert.equal(r.total, 8100 + 5000 + 0);
    assert.deepEqual([r.withheld, r.complete], [1, false]);
  });
  it("aggregate rejects a sum over a field that is not in the ontology", async () => {
    await assert.rejects(gw.aggregate(tok(A, "priya"), { start: w.ids.acme, steps: [{ link: "has_project" }], fn: "sum", field: "nope" }), /unknown_property/);
    await assert.rejects(gw.aggregate(tok(A, "priya"), { start: w.ids.acme, steps: [{ link: "has_project" }], fn: "sum" }), /field_required/);
  });
});

describe("Metric", () => {
  it("returns a governed metric for a scope the asker can open", async () => {
    const r = ok(await gw.metric(tok(A, "priya"), { id: "delivery.on_time", scope: w.ids.atlas }));
    assert.deepEqual(r.metric, { id: "delivery.on_time", version: 2, value: 0.87, asOf: "2026-11-15T23:59:00+05:30" });
  });
  it("refuses a scope the asker cannot open, rejects unknown metrics, and reports when no metrics service is wired", async () => {
    w.source.get(A, "atlas").readers = ["ravi"];
    assert.deepEqual(strip(await gw.metric(tok(A, "priya"), { id: "delivery.on_time", scope: w.ids.atlas })), { status: "denied", reason: "not_permitted" });
    await assert.rejects(gw.metric(tok(A, "ravi"), { id: "made.up", scope: w.ids.atlas }), /unknown_metric/);
    const bare = new Gateway(app, w.source, SECRET);
    assert.equal((await bare.metric(tok(A, "ravi"), { id: "delivery.on_time", scope: w.ids.atlas })).status, "unavailable");
  });
});

describe("the ledger covers every operation", () => {
  it("writes one row per request with the operation, target and a summary, and the chain verifies", async () => {
    await gw.traverse(tok(A, "priya"), { start: w.ids.acme, steps: DEMO });
    await gw.orient(tok(A, "priya"), w.ids.acme);
    await gw.aggregate(tok(A, "priya"), { start: w.ids.acme, steps: [{ link: "has_project" }], fn: "count" });
    await gw.metric(tok(A, "priya"), { id: "delivery.on_time", scope: w.ids.atlas });
    const rows = (await owner.query("SELECT operation, target, outcome, reason FROM core.ledger WHERE tenant_id=$1 ORDER BY seq", [A])).rows;
    assert.deepEqual(rows.map((r) => r.operation), ["traverse", "orient", "aggregate", "metric"]);
    assert.equal(rows[0].target, w.ids.acme);
    assert.equal(rows[0].reason, "steps=2;nodes=2;withheld=0;truncated=false");
    const c = await owner.connect();
    try {
      await c.query("SELECT set_config('app.tenant_id', $1, false)", [A]);
      assert.equal((await c.query("SELECT core.ledger_verify() AS bad")).rows[0].bad, null);
    } finally { c.release(); }
  });
  it("a module outage during a walk is logged as an error and returns unavailable", async () => {
    const down = new Gateway(app, { read: (c, r) => w.source.read(c, r), readMany: async () => { throw new Error("source down"); } }, SECRET);
    assert.deepEqual(strip(await down.traverse(tok(A, "priya"), { start: w.ids.acme, steps: DEMO })), { status: "unavailable" });
    const row = (await owner.query("SELECT outcome, reason FROM core.ledger WHERE tenant_id=$1", [A])).rows[0];
    assert.deepEqual(row, { outcome: "error", reason: "module_error" });
  });
  it("fails the whole request if the ledger write fails", async () => {
    await owner.query("CREATE FUNCTION core.boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'ledger down'; END $$");
    await owner.query("CREATE TRIGGER boom BEFORE INSERT ON core.ledger FOR EACH ROW EXECUTE FUNCTION core.boom()");
    try { await assert.rejects(gw.traverse(tok(A, "priya"), { start: w.ids.acme, steps: DEMO }), /ledger down/); }
    finally { await owner.query("DROP TRIGGER boom ON core.ledger"); await owner.query("DROP FUNCTION core.boom()"); }
  });
});

describe("HTTP", () => {
  let base = ""; let server: ReturnType<typeof createServer>;
  before(async () => { server = createServer(() => gw); await new Promise<void>((r) => server.listen(0, r)); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
  after(() => new Promise((r) => server.close(r)));
  const post = (path: string, body: unknown, token?: string) =>
    fetch(base + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } });

  it("POST /traverse: 200 with results, 400 for an invalid request, 401 without a token, 403 when refused", async () => {
    const good = await post("/traverse", { start: w.ids.acme, steps: DEMO }, tok(A, "priya"));
    assert.equal(good.status, 200);
    assert.equal(((await good.json()) as any).results.length, 2);
    const bad = await post("/traverse", { start: w.ids.acme, steps: [{ link: "nope" }] }, tok(A, "priya"));
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as any).message, /unknown_link/);
    assert.equal((await post("/traverse", { start: w.ids.acme, steps: DEMO })).status, 401);
    assert.equal((await post("/traverse", { start: w.ids.acme, steps: DEMO }, tok(B, "zed"))).status, 403);
    assert.equal((await fetch(base + "/traverse", { method: "POST", body: "{not json", headers: { authorization: `Bearer ${tok(A, "priya")}` } })).status, 400);
  });
  it("GET /orient/:id, POST /aggregate, GET /metrics/:id", async () => {
    const h = { authorization: `Bearer ${tok(A, "priya")}` };
    assert.equal((await fetch(`${base}/orient/${w.ids.acme}`, { headers: h })).status, 200);
    const o = (await (await fetch(`${base}/orient`, { headers: h })).json()) as any;
    assert.ok(o.ontology.snapshot);
    assert.equal((await post("/aggregate", { start: w.ids.acme, steps: [{ link: "has_project" }], fn: "count" }, tok(A, "priya"))).status, 200);
    const m = await fetch(`${base}/metrics/delivery.on_time?scope=${w.ids.atlas}`, { headers: h });
    assert.equal(((await m.json()) as any).metric.value, 0.87);
  });
});
