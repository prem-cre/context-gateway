import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/migrate.js";
import { APP_URL, OWNER_URL, pool, withTenant } from "../src/db.js";
import { FakeSource } from "../src/adapter.js";
import { Gateway } from "../src/gateway.js";
import { applySyncEvents, type SyncEvent } from "../src/sync.js";
import { FakeEmbedder } from "../src/embed.js";
import { FakeSummarizer, refreshClusterSummaries, type ClusterDigest, type Summarizer } from "../src/summaries.js";
import { routeByAnchors, routeBySummary, scopeKey } from "../src/route.js";
import { A, B, SECRET, tok, wipe } from "./world.js";

const owner = pool(OWNER_URL), app = pool(APP_URL);
before(() => migrate());
after(async () => { await owner.end(); await app.end(); });

const ident = (type: string, sourceId: string, cluster: string, domain = "delivery", tenantId = A): SyncEvent =>
  ({ kind: "identity.upsert", tenantId, type, sourceId, domain, cluster });
const hasProject = (client: string, project: string): SyncEvent =>
  ({ kind: "link.add", tenantId: A, link: "has_project", from: { type: "crm.client", sourceId: client }, to: { type: "work.project", sourceId: project } });
const idOf = async (type: string, sourceId: string) =>
  (await owner.query("SELECT id FROM core.identity WHERE tenant_id=$1 AND type=$2 AND source_id=$3", [A, type, sourceId])).rows[0].id as string;
const partitionExists = async (cluster: string) =>
  (await owner.query("SELECT to_regclass('core.passage_c_' || substr(md5($1), 1, 12)) AS r", [cluster])).rows[0].r !== null;
const inTenant = async <T,>(tenant: string, fn: (c: import("pg").PoolClient) => Promise<T>) => {
  const c = await app.connect();
  try { return await withTenant(c, tenant, () => fn(c)); } finally { c.release(); }
};

// Acme's head office, and two plants.
const WORLD: SyncEvent[] = [
  ident("crm.client", "acme", "hq"), ident("work.project", "p1", "porto"), ident("work.project", "p2", "berlin"),
  hasProject("acme", "p1"), hasProject("acme", "p2"),
];
let gw: Gateway;
let source: FakeSource;
beforeEach(async () => {
  await wipe(owner);
  const r = await applySyncEvents(app, WORLD);
  assert.deepEqual(r.rejected, []);
  source = new FakeSource(WORLD.filter((e) => e.kind === "identity.upsert").map((e: any) =>
    ({ tenantId: A, type: e.type, sourceId: e.sourceId, properties: { name: e.sourceId }, readers: ["*"] })));
  gw = new Gateway(app, source, SECRET);
});

describe("sync registers the domains and clusters it sees", () => {
  it("registers each once, creates each cluster's passage partition, and ignores the default cluster", async () => {
    const rows = (await owner.query("SELECT domain, key FROM core.cluster WHERE tenant_id=$1 ORDER BY key", [A])).rows;
    assert.deepEqual(rows, [{ domain: "delivery", key: "berlin" }, { domain: "delivery", key: "hq" }, { domain: "delivery", key: "porto" }]);
    for (const c of ["hq", "porto", "berlin"]) assert.ok(await partitionExists(c), c);
    await applySyncEvents(app, [...WORLD, ident("work.task", "t1", "default", "default")]);
    assert.equal((await owner.query("SELECT count(*) FROM core.cluster WHERE tenant_id=$1", [A])).rows[0].count, "3");
    assert.equal((await owner.query("SELECT count(*) FROM core.domain WHERE tenant_id=$1", [A])).rows[0].count, "1");
  });
});

describe("route to clusters first, then walk inside them", () => {
  it("anchors route to their own cluster first, then to the clusters they are linked into", async () => {
    const acme = await idOf("crm.client", "acme"), p1 = await idOf("work.project", "p1");
    const fromAcme = await inTenant(A, (c) => routeByAnchors(c, [acme]));
    assert.deepEqual(fromAcme.map((r) => [scopeKey(r), r.score, r.why]), [["delivery/hq", 1, "anchor"], ["delivery/berlin", 0.5, "bridge"], ["delivery/porto", 0.5, "bridge"]]);
    const fromP1 = await inTenant(A, (c) => routeByAnchors(c, [p1]));
    assert.deepEqual(fromP1.map((r) => [scopeKey(r), r.why]), [["delivery/porto", "anchor"], ["delivery/hq", "bridge"]]);
  });
  it("a walk can be limited to chosen clusters", async () => {
    const acme = await idOf("crm.client", "acme"), steps = [{ link: "has_project" }];
    const ids = async (scope?: unknown) => { const r: any = await gw.traverse(tok(A, "x"), { start: acme, steps, scope: scope === undefined ? undefined : { clusters: scope } }); return r.results.map((n: any) => n.id).sort(); };
    const [p1, p2] = [await idOf("work.project", "p1"), await idOf("work.project", "p2")];
    assert.deepEqual(await ids(), [p1, p2].sort());
    assert.deepEqual(await ids(["delivery/porto"]), [p1]);
    assert.deepEqual(await ids(["delivery/porto", "delivery/berlin"]), [p1, p2].sort());
    assert.deepEqual(await ids(["delivery/hq"]), []);
  });
  it("rejects a malformed scope", async () => {
    const acme = await idOf("crm.client", "acme"), steps = [{ link: "has_project" }];
    for (const clusters of [["porto"], "delivery/porto", [1], Array.from({ length: 51 }, (_, i) => `d/c${i}`), []])
      await assert.rejects(gw.traverse(tok(A, "x"), { start: acme, steps, scope: { clusters } as any }), /bad_scope/);
  });
  it("scope narrows where to look; it never widens what the asker may see", async () => {
    source.get(A, "p1").readers = ["ravi"];
    const acme = await idOf("crm.client", "acme");
    const r: any = await gw.traverse(tok(A, "priya"), { start: acme, steps: [{ link: "has_project" }], scope: { clusters: ["delivery/porto"] } });
    assert.deepEqual([r.results.length, r.withheld, r.complete], [0, 1, false]);
  });
  it("the scope size is recorded in the ledger", async () => {
    const acme = await idOf("crm.client", "acme");
    await gw.traverse(tok(A, "x"), { start: acme, steps: [{ link: "has_project" }], scope: { clusters: ["delivery/porto"] } });
    const row = (await owner.query("SELECT reason FROM core.ledger WHERE tenant_id=$1 ORDER BY seq DESC LIMIT 1", [A])).rows[0];
    assert.equal(row.reason, "steps=1;nodes=1;withheld=0;truncated=false;scope=1");
  });
});

describe("cluster summaries", () => {
  const embedder = new FakeEmbedder();
  const versions = async () => Object.fromEntries((await owner.query("SELECT cluster, max(version) v FROM core.cluster_summary WHERE tenant_id=$1 GROUP BY cluster", [A])).rows.map((r) => [r.cluster, Number(r.v)]));

  it("writes a first version for every cluster, then only refreshes the clusters that changed", async () => {
    const s = new FakeSummarizer();
    const first = await refreshClusterSummaries(app, A, s, embedder);
    assert.deepEqual([first.refreshed.sort(), first.unchanged], [["delivery/berlin", "delivery/hq", "delivery/porto"], []]);
    assert.deepEqual(await versions(), { berlin: 1, hq: 1, porto: 1 });
    const again = await refreshClusterSummaries(app, A, s, embedder);
    assert.deepEqual([again.refreshed, again.unchanged.sort()], [[], ["delivery/berlin", "delivery/hq", "delivery/porto"]]);
    await applySyncEvents(app, [ident("work.project", "p3", "porto")]);
    const third = await refreshClusterSummaries(app, A, s, embedder);
    assert.deepEqual([third.refreshed, third.unchanged.sort()], [["delivery/porto"], ["delivery/berlin", "delivery/hq"]]);
    assert.deepEqual(await versions(), { berlin: 1, hq: 1, porto: 2 });
    const forced = await refreshClusterSummaries(app, A, s, embedder, { force: true });
    assert.equal(forced.refreshed.length, 3);
  });
  it("a link change counts as a change", async () => {
    const s = new FakeSummarizer();
    await refreshClusterSummaries(app, A, s, embedder);
    await applySyncEvents(app, [{ kind: "link.remove", tenantId: A, link: "has_project", from: { type: "crm.client", sourceId: "acme" }, to: { type: "work.project", sourceId: "p2" } }]);
    assert.ok((await refreshClusterSummaries(app, A, s, embedder)).refreshed.includes("delivery/hq"));
  });
  it("the summariser only ever sees metadata: types, counts and ids, never property values", async () => {
    const seen: ClusterDigest[] = [];
    const spy: Summarizer = { summarize: async (d) => { seen.push(d); return `cluster ${d.cluster}`; } };
    await refreshClusterSummaries(app, A, spy, embedder);
    const porto = seen.find((d) => d.cluster === "porto")!;
    assert.deepEqual(porto.identities, { "work.project": 1 });
    assert.deepEqual(Object.keys(porto).sort(), ["cluster", "domain", "identities", "links", "name", "samples"]);
    assert.ok(!JSON.stringify(seen).includes("properties"));
  });
  it("routes a question to the clusters whose summaries are closest", async () => {
    await refreshClusterSummaries(app, A, new FakeSummarizer(), embedder);
    const r = await inTenant(A, (c) => routeBySummary(c, embedder, "delivery porto", 2));
    assert.equal(scopeKey(r[0]), "delivery/porto");
    assert.equal(r[0].why, "summary");
    assert.equal(r.length, 2);
  });
  it("summaries are private to the tenant", async () => {
    await refreshClusterSummaries(app, A, new FakeSummarizer(), embedder);
    assert.equal((await inTenant(B, (c) => c.query("SELECT count(*) FROM core.cluster_summary"))).rows[0].count, "0");
    assert.deepEqual(await inTenant(B, (c) => routeBySummary(c, embedder, "delivery porto", 5)), []);
  });
});

describe("bulk sync", () => {
  it("applies thousands of identities and links in one call, de-duplicating and rejecting per event", async () => {
    const n = 5000;
    const events: SyncEvent[] = [ident("crm.client", "big", "hq")];
    for (let i = 0; i < n; i++) events.push(ident("work.project", `bp${i}`, i % 2 ? "porto" : "berlin"));
    events.push(ident("work.project", "bp0", "hq")); // same identity again: the later event wins
    for (let i = 0; i < n; i++) events.push(hasProject("big", `bp${i}`));
    events.push({ kind: "link.add", tenantId: A, link: "has_project", from: { type: "crm.client", sourceId: "big" }, to: { type: "crm.client", sourceId: "big" } });
    events.push(hasProject("big", "ghost"));
    const t0 = performance.now();
    const r = await applySyncEvents(app, events);
    const ms = performance.now() - t0;
    assert.deepEqual(r.rejected.map((x) => [x.index, x.reason]), [[events.length - 2, "endpoint_type_mismatch"], [events.length - 1, "unknown_endpoint"]]);
    assert.equal((await owner.query("SELECT count(*) FROM core.identity WHERE source_id LIKE 'bp%'")).rows[0].count, String(n));
    assert.equal((await owner.query("SELECT count(*) FROM core.link WHERE type='has_project'")).rows[0].count, String(n + 2)); // + acme's two from the fixture
    assert.equal((await owner.query("SELECT cluster FROM core.identity WHERE source_id='bp0'")).rows[0].cluster, "hq");
    assert.ok(ms < 20000, `bulk sync took ${Math.round(ms)} ms`);
  });
  it("rejects links the ontology does not allow, per event, without failing the batch", async () => {
    const r = await applySyncEvents(app, [
      { kind: "link.add", tenantId: A, link: "has_project", from: { type: "work.project", sourceId: "p1" }, to: { type: "work.project", sourceId: "p1" } },
      { kind: "link.add", tenantId: A, link: "governed_by", from: { type: "work.project", sourceId: "p1" }, to: { type: "work.project", sourceId: "p1" } },
    ]);
    assert.deepEqual(r.rejected.map((x) => x.reason), ["endpoint_type_mismatch", "endpoint_type_mismatch"]);
    const ok = await applySyncEvents(app, [ident("hr.person", "pp", "hq"),
      { kind: "link.add", tenantId: A, link: "owned_by", from: { type: "work.project", sourceId: "p1" }, to: { type: "hr.person", sourceId: "pp" } }]);
    assert.deepEqual([ok.rejected, ok.applied], [[], 2]);
  });
});
