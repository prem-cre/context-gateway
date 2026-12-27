import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { migrate } from "../src/migrate.js";
import { APP_URL, OWNER_URL, pool, withTenant } from "../src/db.js";
import { clusterTag, getEntry, invalidateTags, putEntry } from "../src/cache.js";
import { applySyncEvents, type SyncEvent } from "../src/sync.js";
import { A, B, wipe } from "./world.js";

const owner = pool(OWNER_URL), app = pool(APP_URL);
before(() => migrate());
after(async () => { await owner.end(); await app.end(); });
beforeEach(() => wipe(owner));

const t = async <T,>(tenant: string, fn: (c: pg.PoolClient) => Promise<T>) => {
  const c = await app.connect();
  try { return await withTenant(c, tenant, () => fn(c)); } finally { c.release(); }
};
const k = (n: string) => ({ layer: "C3" as const, keyHash: n, scopeHash: "scope-1" });
const events = async (tenant: string) => (await owner.query("SELECT event, reason FROM cache.event WHERE tenant_id=$1 ORDER BY at, id", [tenant])).rows;

describe("cache entries", () => {
  it("stores an entry and serves it back, fresh", async () => {
    await t(A, (c) => putEntry(c, { ...k("q1"), tags: [clusterTag("delivery", "porto")], payloadRef: "valkey:1" }));
    const e = await t(A, (c) => getEntry(c, k("q1")));
    assert.deepEqual([e?.state, e?.payloadRef, e?.tags], ["fresh", "valkey:1", ["cluster:delivery/porto"]]);
    assert.equal(await t(A, (c) => getEntry(c, k("nope"))), null);
  });
  it("serves a soft-expired entry as stale, and never a hard-expired one", async () => {
    await t(A, (c) => putEntry(c, { ...k("soft"), tags: [], softTtlSeconds: -1, hardTtlSeconds: 3600 }));
    await t(A, (c) => putEntry(c, { ...k("hard"), tags: [], softTtlSeconds: -2, hardTtlSeconds: -1 }));
    assert.equal((await t(A, (c) => getEntry(c, k("soft"))))?.state, "stale");
    assert.equal(await t(A, (c) => getEntry(c, k("hard"))), null);
    assert.ok((await events(A)).some((e) => e.event === "stale_served"));
  });
  it("invalidation by tag hits only the matching entries, is logged, and writing again revives the entry", async () => {
    await t(A, (c) => putEntry(c, { ...k("a"), tags: ["cluster:d/x", "cluster:d/y"] }));
    await t(A, (c) => putEntry(c, { ...k("b"), tags: ["cluster:d/z"] }));
    assert.equal(await t(A, (c) => invalidateTags(c, ["cluster:d/y"], "test")), 1);
    assert.equal(await t(A, (c) => getEntry(c, k("a"))), null);
    assert.equal((await t(A, (c) => getEntry(c, k("b"))))?.state, "fresh");
    assert.deepEqual((await events(A)).filter((e) => e.event === "invalidate"), [{ event: "invalidate", reason: "test" }]);
    assert.equal(await t(A, (c) => invalidateTags(c, ["cluster:d/y"], "test")), 0); // already invalid
    await t(A, (c) => putEntry(c, { ...k("a"), tags: ["cluster:d/x"] }));
    assert.equal((await t(A, (c) => getEntry(c, k("a"))))?.state, "fresh");
  });
  it("is private to the tenant", async () => {
    await t(A, (c) => putEntry(c, { ...k("a"), tags: ["cluster:d/x"] }));
    assert.equal(await t(B, (c) => getEntry(c, k("a"))), null);
    assert.equal(await t(B, (c) => invalidateTags(c, ["cluster:d/x"], "other tenant")), 0);
    assert.equal((await t(A, (c) => getEntry(c, k("a"))))?.state, "fresh");
  });
});

describe("a change in the source invalidates exactly the clusters it touched", () => {
  const ident = (type: string, sourceId: string, cluster: string): SyncEvent => ({ kind: "identity.upsert", tenantId: A, type, sourceId, domain: "delivery", cluster });
  const seed = async () => {
    await applySyncEvents(app, [ident("crm.client", "acme", "hq"), ident("work.project", "p1", "porto"), ident("work.project", "p2", "berlin")]);
    for (const c of ["hq", "porto", "berlin"]) await t(A, (cn) => putEntry(cn, { ...k(c), tags: [clusterTag("delivery", c)] }));
  };
  const state = async (n: string) => (await t(A, (c) => getEntry(c, k(n))))?.state ?? null;

  it("an identity change in one cluster leaves the others alone", async () => {
    await seed();
    const r = await applySyncEvents(app, [ident("work.project", "p9", "porto")]);
    assert.equal(r.invalidated, 1);
    assert.deepEqual([await state("porto"), await state("berlin"), await state("hq")], [null, "fresh", "fresh"]);
  });
  it("a link between two clusters invalidates both, and removing an identity invalidates its cluster", async () => {
    await seed();
    const link: SyncEvent = { kind: "link.add", tenantId: A, link: "has_project", from: { type: "crm.client", sourceId: "acme" }, to: { type: "work.project", sourceId: "p1" } };
    const r = await applySyncEvents(app, [link]);
    assert.equal(r.invalidated, 2);
    assert.deepEqual([await state("hq"), await state("porto"), await state("berlin")], [null, null, "fresh"]);
    const r2 = await applySyncEvents(app, [{ kind: "identity.remove", tenantId: A, type: "work.project", sourceId: "p2" }]);
    assert.equal(r2.invalidated, 1);
    assert.equal(await state("berlin"), null);
  });
  it("a rejected event invalidates nothing", async () => {
    await seed();
    const r = await applySyncEvents(app, [{ kind: "identity.upsert", tenantId: A, type: "made.up", sourceId: "x", domain: "delivery", cluster: "porto" }]);
    assert.deepEqual([r.applied, r.invalidated, await state("porto")], [0, 0, "fresh"]);
  });
  it("the invalidation happens in the same transaction as the change, so there is no stale window", async () => {
    await seed();
    await applySyncEvents(app, [ident("work.project", "p9", "porto")]);
    const row = (await owner.query("SELECT state, invalidation_reason FROM cache.entry WHERE tenant_id=$1 AND key_hash='porto'", [A])).rows[0];
    assert.deepEqual(row, { state: "invalidated", invalidation_reason: "sync" });
  });
});
