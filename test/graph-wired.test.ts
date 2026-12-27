import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type pg from "pg";
import neo4j from "neo4j-driver";
import { Gateway } from "../src/gateway.js";
import { graphStore } from "../src/graph/neo4j.js";
import { migrate } from "../src/migrate.js";
import { APP_URL, OWNER_URL, pool, withTenant } from "../src/db.js";
import { applySyncEventsWithChanges, type SyncEvent } from "../src/sync.js";
import { A, B, SECRET, buildWorld, tok, wipe } from "./world.js";

const owner = pool(OWNER_URL), app = pool(APP_URL);
const g = graphStore();
let w: Awaited<ReturnType<typeof buildWorld>>;
async function T<R>(tenant: string, fn: (c: pg.PoolClient) => Promise<R>): Promise<R> {
  const c = await app.connect();
  try { return await withTenant(c, tenant, () => fn(c)); } finally { c.release(); }
}
const lastReason = async () => (await owner.query("SELECT reason FROM core.ledger WHERE tenant_id=$1 ORDER BY seq DESC LIMIT 1", [A])).rows[0].reason as string;
const STEPS = [{ link: "has_project" }, { link: "has_approval" }];
const ids = async (gw: Gateway, who = "ravi") => {
  const r: any = await gw.traverse(tok(A, who), { start: w.ids.acme, steps: STEPS });
  assert.equal(r.status, "ok"); return r.results.map((n: any) => n.id).sort() as string[];
};
const sync = async (events: SyncEvent[], push = true) => {
  const { result, changes } = await applySyncEventsWithChanges(app, events);
  assert.deepEqual(result.rejected, []);
  if (push) for (const [t, ch] of changes) await g.apply(t, ch.ops, ch.version);
  return changes;
};
const ref = (type: string, sourceId: string) => ({ type, sourceId });

before(() => migrate());
after(async () => { await wipe(owner); await g.close(); await owner.end(); await app.end(); });
beforeEach(async () => {
  w = await buildWorld(owner, app);
  await owner.query("DELETE FROM core.graph_state");
  // build the world's graph at the Postgres version (0), as a first projection would
  for (const t of [A, B]) await T(t, (c) => g.project(c, t));
});
// Every record is readable, so these tests isolate where neighbours come from (permission is covered elsewhere).
const openPms = { read: async () => ({ ok: true, properties: {} }), readMany: async (_c: unknown, refs: { id: string }[]) => new Map(refs.map((x) => [x.id, { ok: true, properties: {} }])) } as never;
const mk = (graph = g) => new Gateway(app, openPms, SECRET, { graph });
const plain = () => new Gateway(app, openPms, SECRET);

describe("Gateway reads neighbours from Neo4j when it is current", () => {
  it("answers the same as Postgres, and the ledger says which engine answered", async () => {
    const viaPg = await ids(plain());
    const viaGraph = await ids(mk());
    assert.deepEqual(viaGraph, viaPg);
    assert.ok(viaGraph.length > 0);
    assert.match(await lastReason(), /engine=graph$/);
  });

  it("incremental sync keeps Neo4j equal to Postgres (add, remove link, remove identity)", async () => {
    const gw = mk(); const before = await ids(gw);
    await sync([
      { kind: "identity.upsert", tenantId: A, type: "work.approval", sourceId: "ap9" },
      { kind: "link.add", tenantId: A, link: "has_approval", from: ref("work.project", "borealis"), to: ref("work.approval", "ap9") },
    ]);
    const added = await ids(gw);
    assert.equal(added.length, before.length + 1);
    assert.match(await lastReason(), /engine=graph$/);
    assert.deepEqual(added, await ids(plain()));

    await sync([{ kind: "link.remove", tenantId: A, link: "has_approval", from: ref("work.project", "borealis"), to: ref("work.approval", "ap9") }]);
    assert.deepEqual(await ids(gw), before);

    await sync([{ kind: "identity.remove", tenantId: A, type: "work.project", sourceId: "borealis" }]);
    const gone = await ids(gw);
    assert.match(await lastReason(), /engine=graph$/);
    assert.deepEqual(gone, await ids(plain()));
    assert.ok(gone.length < before.length);
  });

  it("never serves a stale graph: if Neo4j missed a change, Postgres answers, and the answer is current", async () => {
    const gw = mk(); const before = await ids(gw);
    await sync([
      { kind: "identity.upsert", tenantId: A, type: "work.approval", sourceId: "ap9" },
      { kind: "link.add", tenantId: A, link: "has_approval", from: ref("work.project", "borealis"), to: ref("work.approval", "ap9") },
    ], false); // Postgres committed; the graph was never told
    const after = await ids(gw);
    assert.equal(after.length, before.length + 1, "the new link must be visible");
    assert.match(await lastReason(), /engine=postgres:graph_stale$/);
    await T(A, (c) => g.project(c, A)); // repair by rebuild
    assert.deepEqual(await ids(gw), after);
    assert.match(await lastReason(), /engine=graph$/);
  });

  it("falls back to Postgres when the graph database is unreachable", async () => {
    const dead = graphStore(neo4j.driver("bolt://localhost:1", neo4j.auth.basic("x", "y"), { disableLosslessIntegers: true, maxTransactionRetryTime: 200, connectionAcquisitionTimeout: 500 }));
    const out = await ids(mk(dead));
    assert.match(await lastReason(), /engine=postgres:graph_error$/);
    assert.deepEqual(out, await ids(plain()));
    await dead.close();
  });

  it("an empty projection (never built for the tenant) falls back", async () => {
    const s = g.driver.session(); try { await s.run("MATCH (m:GraphMeta {tenant: $t}) DELETE m", { t: A }); } finally { await s.close(); }
    await ids(mk());
    assert.match(await lastReason(), /engine=postgres:graph_empty$/);
  });

  it("permission still applies to what the graph returns", async () => {
    const strict = new Gateway(app, w.source, SECRET, { graph: g });
    const r: any = await strict.traverse(tok(A, "ravi"), { start: w.ids.acme, steps: STEPS });
    assert.equal(r.status, "ok");
    // the fake source lets everyone read; unknown tenant gets nothing
    const other: any = await strict.traverse(tok(B, "ravi"), { start: w.ids.acme, steps: STEPS });
    assert.equal(other.status, "denied");
  });
});
