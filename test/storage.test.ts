import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type pg from "pg";
import { migrate } from "../src/migrate.js";
import { APP_URL, OWNER_URL, pool } from "../src/db.js";
import { grantFailures, rlsCatalogFailures } from "../src/probes.js";
import { A, B, wipe } from "./world.js";

const owner = pool(OWNER_URL), app = pool(APP_URL);
before(() => migrate());
after(async () => { await owner.end(); await app.end(); });
beforeEach(() => wipe(owner));

/** One transaction as the app role for a tenant, always rolled back. */
async function as<T>(tenant: string | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await app.connect();
  try {
    await c.query("BEGIN");
    if (tenant) await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
    return await fn(c);
  } finally { await c.query("ROLLBACK"); c.release(); }
}
const one = async (c: pg.PoolClient, sql: string, args: unknown[] = []) => (await c.query(sql, args)).rows[0];
const part = (cluster: string) => `passage_c_${createHash("md5").update(cluster).digest("hex").slice(0, 12)}`;

describe("passages are divided by cluster", () => {
  const addDoc = (c: pg.PoolClient, cluster: string) =>
    one(c, "INSERT INTO core.document (tenant_id, source_id, title, content_hash, cluster) VALUES (current_setting('app.tenant_id')::uuid, $1, 'Policy', 'h', $2) RETURNING id", [`d-${cluster}`, cluster]);
  const addPassage = (c: pg.PoolClient, docId: string, cluster: string, text: string) =>
    c.query("INSERT INTO core.passage (tenant_id, document_id, ordinal, text, cluster) VALUES (current_setting('app.tenant_id')::uuid, $1, 1, $2, $3)", [docId, text, cluster]);

  it("a registered cluster gets its own partition; an unregistered one goes to the default partition", async () => {
    await as(A, async (c) => {
      assert.equal((await one(c, "SELECT core.ensure_cluster_partition('porto') AS p")).p, part("porto"));
      for (const cl of ["porto", "unregistered"]) { const d = await addDoc(c, cl); await addPassage(c, d.id, cl, `text for ${cl}`); }
      const rows = (await c.query("SELECT cluster, tableoid::regclass::text AS part FROM core.passage ORDER BY cluster")).rows;
      assert.deepEqual(rows, [{ cluster: "porto", part: `core.${part("porto")}` }, { cluster: "unregistered", part: "core.passage_default" }]);
    });
  });
  it("registering a cluster twice is harmless and the new partition passes every guard", async () => {
    const c = await owner.connect();
    try {
      await c.query("SELECT core.ensure_cluster_partition('berlin')");
      await c.query("SELECT core.ensure_cluster_partition('berlin')");
      assert.deepEqual(await rlsCatalogFailures(c), []);
      assert.deepEqual(await grantFailures(c), []);
    } finally { c.release(); }
  });
  it("a query scoped to one cluster reads only that cluster's partition", async () => {
    await as(A, async (c) => {
      await c.query("SELECT core.ensure_cluster_partition('porto')");
      await c.query("SELECT core.ensure_cluster_partition('berlin')");
      const plan = (await c.query("EXPLAIN (COSTS OFF) SELECT id FROM core.passage WHERE cluster = 'porto'")).rows.map((r) => r["QUERY PLAN"]).join("\n");
      assert.ok(plan.includes(part("porto")), plan);
      assert.ok(!plan.includes(part("berlin")) && !plan.includes("passage_default"), plan);
    });
  });
  it("another tenant sees none of it, and nobody can touch a partition directly", async () => {
    await owner.query("SELECT core.ensure_cluster_partition('porto')");
    const docId = await as(A, async (c) => { const d = await addDoc(c, "porto"); await addPassage(c, d.id, "porto", "x"); await c.query("COMMIT"); return d.id; });
    try {
      assert.equal(Number((await as(B, (c) => one(c, "SELECT count(*) FROM core.passage"))).count), 0);
      assert.equal(Number((await as(A, (c) => one(c, "SELECT count(*) FROM core.passage"))).count), 1);
      await as(A, async (c) => { await assert.rejects(c.query(`SELECT * FROM core.${part("porto")}`), /permission denied/); });
    } finally { await owner.query("DELETE FROM core.document WHERE id = $1", [docId]); }
  });
  it("deleting a document removes its passages from whichever partition they are in", async () => {
    await owner.query("SELECT core.ensure_cluster_partition('porto')");
    await as(A, async (c) => {
      const d = await addDoc(c, "porto"); await addPassage(c, d.id, "porto", "x");
      await c.query("DELETE FROM core.document WHERE id = $1", [d.id]);
      assert.equal(Number((await one(c, "SELECT count(*) FROM core.passage")).count), 0);
    });
  });
});

describe("the context graph is append-only and divided by month", () => {
  const episode = (c: pg.PoolClient) => one(c, "INSERT INTO cg.episode (tenant_id, kind, occurred_at) VALUES (current_setting('app.tenant_id')::uuid, 'meeting', '2026-11-12T10:00:00Z') RETURNING id");
  const moment = (c: pg.PoolClient, ep: string, at: string) =>
    c.query("INSERT INTO cg.moment (tenant_id, episode_id, occurred_at) VALUES (current_setting('app.tenant_id')::uuid, $1, $2)", [ep, at]);

  it("a moment lands in its month's partition, and a month with no partition lands in the default one", async () => {
    await as(A, async (c) => {
      const ep = await episode(c);
      await moment(c, ep.id, "2026-11-12T10:00:00Z"); await moment(c, ep.id, "2030-01-05T10:00:00Z");
      const rows = (await c.query("SELECT occurred_at::date::text AS d, tableoid::regclass::text AS part FROM cg.moment ORDER BY occurred_at")).rows;
      assert.deepEqual(rows, [{ d: "2026-11-12", part: "cg.moment_2026_11" }, { d: "2030-01-05", part: "cg.moment_default" }]);
    });
  });
  it("a month partition can be added later, and is safe", async () => {
    const c = await owner.connect();
    try {
      await c.query("BEGIN");
      assert.equal((await c.query("SELECT cg.ensure_month_partition('2030-01-15') AS p")).rows[0].p, "moment_2030_01");
      assert.deepEqual(await rlsCatalogFailures(c), []);
      assert.deepEqual(await grantFailures(c), []);
    } finally { await c.query("ROLLBACK"); c.release(); }
  });
  it("history cannot be rewritten by the app role", async () => {
    await as(A, async (c) => {
      const ep = await episode(c);
      await c.query("INSERT INTO cg.decision (tenant_id, episode_id, statement) VALUES (current_setting('app.tenant_id')::uuid, $1, 'Offer 14%')", [ep.id]);
      await c.query("SAVEPOINT s");
      await assert.rejects(c.query("UPDATE cg.decision SET statement = 'Offer 40%'"), /permission denied/);
      await c.query("ROLLBACK TO s");
      await assert.rejects(c.query("DELETE FROM cg.episode"), /permission denied/);
    });
  });
  it("an episode is invisible to other tenants, and a child row cannot point at another tenant's episode", async () => {
    const epId = await as(A, async (c) => { const e = await episode(c); await c.query("COMMIT"); return e.id; });
    try {
      assert.equal(Number((await as(B, (c) => one(c, "SELECT count(*) FROM cg.episode"))).count), 0);
      await as(B, async (c) => {
        await assert.rejects(c.query("INSERT INTO cg.decision (tenant_id, episode_id, statement) VALUES (current_setting('app.tenant_id')::uuid, $1, 'x')", [epId]), /foreign key|row-level security/);
      });
    } finally { await owner.query("DELETE FROM cg.episode WHERE id = $1", [epId]); }
  });
});

describe("memory: models propose, rules promote", () => {
  const add = (c: pg.PoolClient, status?: string) =>
    one(c, `INSERT INTO mem.record (tenant_id, kind, scope_kind, scope_id, statement${status ? ", status" : ""})
            VALUES (current_setting('app.tenant_id')::uuid, 'pitfall', 'team', 'delivery-south', 'Tool B needs a session in CI'${status ? ", '" + status + "'" : ""}) RETURNING id, status`);
  const move = async (c: pg.PoolClient, id: string, to: string) => c.query("UPDATE mem.record SET status = $2 WHERE id = $1", [id, to]);

  it("can only enter as a candidate", async () => {
    await as(A, async (c) => {
      assert.equal((await add(c)).status, "candidate");
      await c.query("SAVEPOINT s");
      await assert.rejects(add(c, "active"), /must enter as a candidate/);
    });
  });
  it("moves only along legal edges", async () => {
    await as(A, async (c) => {
      const { id } = await add(c);
      await c.query("SAVEPOINT s");
      await assert.rejects(move(c, id, "active"), /illegal memory status change candidate -> active/); // cannot skip verification
      await c.query("ROLLBACK TO s");
      for (const to of ["verified", "active", "stale", "active", "superseded", "archived"]) await move(c, id, to);
      await c.query("SAVEPOINT t");
      await assert.rejects(move(c, id, "active"), /illegal memory status change archived -> active/);
    });
  });
  it("is archived, never deleted, and is private to the tenant", async () => {
    await as(A, async (c) => { await add(c); await c.query("SAVEPOINT s"); await assert.rejects(c.query("DELETE FROM mem.record"), /permission denied/); });
    await as(A, async (c) => { await add(c); await c.query("COMMIT"); });
    try { assert.equal(Number((await as(B, (c) => one(c, "SELECT count(*) FROM mem.record"))).count), 0); }
    finally { await owner.query("DELETE FROM mem.record"); }
  });
});
