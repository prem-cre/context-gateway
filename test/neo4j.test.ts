import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type pg from "pg";
import { migrate } from "../src/migrate.js";
import { APP_URL, OWNER_URL, pool, withTenant } from "../src/db.js";
import { graphStore } from "../src/graph/neo4j.js";
import { sqlNeighbours, walk, type Step } from "../src/walk.js";
import { A, B, buildWorld, wipe } from "./world.js";

const owner = pool(OWNER_URL), app = pool(APP_URL);
const g = graphStore();
/** Runs fn on a connection scoped to one tenant, as the app role (RLS applies). */
async function T<R>(tenant: string, fn: (c: pg.PoolClient) => Promise<R>): Promise<R> {
  const c = await app.connect();
  try { return await withTenant(c, tenant, () => fn(c)); } finally { c.release(); }
}
let w: Awaited<ReturnType<typeof buildWorld>>;
const readMany = async (refs: any[], props: boolean) => {
  // everything readable, so the test isolates the neighbour lookup
  const out = new Map();
  for (const r of refs) out.set(r.id, { ok: true, properties: {} });
  void props; return out;
};

describe("graph projection (Neo4j)", () => {
  before(async () => {
    await migrate();
    w = await buildWorld(owner, app);
    for (const t of [A, B]) await T(t, (c) => g.project(c, t));
  });
  after(async () => { await wipe(owner); await g.close(); await owner.end(); await app.end(); });

  it("holds exactly what Postgres holds, per tenant", async () => {
    for (const t of [A, B]) {
      const pgc = await T(t, async (c) => ({
        n: Number((await c.query("SELECT count(*) FROM core.identity")).rows[0].count),
        l: Number((await c.query("SELECT count(*) FROM core.link")).rows[0].count) }));
      assert.deepEqual(await g.counts(t), { nodes: pgc.n, rels: pgc.l });
    }
  });

  it("is idempotent: projecting again changes nothing", async () => {
    const before = await g.counts(A);
    await T(A, (c) => g.project(c, A));
    assert.deepEqual(await g.counts(A), before);
  });

  const CHAINS: Step[][] = [
    [{ link: "has_project" }],
    [{ link: "has_project" }, { link: "has_approval" }],
    [{ link: "has_project" }, { link: "governed_by" }],
    [{ link: "has_project" }, { link: "has_task" }],
    [{ link: "has_project" }, { link: "owned_by" }],
  ];
  it("gives the same walk results as the SQL walk, for every chain", async () => {
    for (const steps of CHAINS) {
      const start = { id: w.ids.acme, type: "crm.client", source_id: "acme" };
      const viaSql = await T(A, (c) => walk(c, readMany, start, steps, 100, undefined, sqlNeighbours(c)));
      const viaGraph = await T(A, (c) => walk(c, readMany, start, steps, 100, undefined, g.neighbours(A)));
      assert.deepEqual(viaGraph.nodes.map((n) => n.id).sort(), viaSql.nodes.map((n) => n.id).sort(), JSON.stringify(steps));
      assert.deepEqual(viaGraph.hops, viaSql.hops);
      assert.ok(viaSql.nodes.length > 0);
    }
  });

  it("respects scope the same way", async () => {
    const start = { id: w.ids.acme, type: "crm.client", source_id: "acme" };
    const scope = ["default/south"];
    const s = await T(A, (c) => walk(c, readMany, start, [{ link: "has_project" }], 100, scope, sqlNeighbours(c)));
    const n = await T(A, (c) => walk(c, readMany, start, [{ link: "has_project" }], 100, scope, g.neighbours(A)));
    assert.deepEqual(n.nodes.map((x) => x.id), s.nodes.map((x) => x.id));
    assert.equal(n.nodes.length, 1);
  });

  it("never returns another tenant's nodes, even when asked for their ids", async () => {
    // tenant B's client id, asked as tenant A
    const out = await g.neighbours(A)("has_project", "out", [w.ids.acme_b], 100);
    assert.deepEqual(out, []);
    // and a tenant A query over tenant A ids never surfaces tenant B ids
    const all = await g.neighbours(A)("has_project", "out", [w.ids.acme], 100);
    assert.ok(all.every((r) => r.id !== w.ids.zeta));
  });

  it("refuses a link name that is not in the ontology (no query text from callers)", async () => {
    await assert.rejects(g.neighbours(A)("x]->(n) DETACH DELETE n //", "out", [w.ids.acme], 10), /unknown link/);
  });

  it("refuses a malformed tenant id", () => {
    assert.throws(() => g.neighbours("a' OR 1=1 //"), /bad tenant/);
  });
});
