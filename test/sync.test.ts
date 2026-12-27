import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/migrate.js";
import { APP_URL, OWNER_URL, pool } from "../src/db.js";
import { applySyncEvents } from "../src/sync.js";
import { A, B, buildWorld } from "./world.js";

const owner = pool(OWNER_URL), app = pool(APP_URL);
let w: Awaited<ReturnType<typeof buildWorld>>;
const count = async (t: string) => Number((await owner.query(`SELECT count(*) FROM core.${t}`)).rows[0].count);

before(() => migrate());
after(async () => { await owner.end(); await app.end(); });
beforeEach(async () => { w = await buildWorld(owner, app); });

describe("outbox sync", () => {
  it("applies the same events twice without duplicating anything", async () => {
    const [i, l] = [await count("identity"), await count("link")];
    const r = await applySyncEvents(app, w.events);
    assert.deepEqual(r.rejected, []);
    assert.deepEqual([await count("identity"), await count("link")], [i, l]);
  });
  it("rejects events the ontology does not allow, and applies the rest", async () => {
    const r = await applySyncEvents(app, [
      { kind: "identity.upsert", tenantId: A, type: "made.up", sourceId: "x" },
      { kind: "link.add", tenantId: A, link: "nope", from: { type: "crm.client", sourceId: "acme" }, to: { type: "work.project", sourceId: "atlas" } },
      { kind: "link.add", tenantId: A, link: "has_project", from: { type: "work.project", sourceId: "atlas" }, to: { type: "crm.client", sourceId: "acme" } },
      { kind: "link.add", tenantId: A, link: "has_project", from: { type: "crm.client", sourceId: "acme" }, to: { type: "work.project", sourceId: "ghost" } },
      { kind: "identity.upsert", tenantId: "not-a-uuid", type: "crm.client", sourceId: "x" },
      { kind: "identity.upsert", tenantId: A, type: "crm.client", sourceId: "fresh" },
    ]);
    assert.deepEqual(r.rejected.map((x) => x.reason), ["unknown_type", "unknown_link", "endpoint_type_mismatch", "unknown_endpoint", "invalid_tenant"]);
    assert.equal(r.applied, 1);
  });
  it("removing an identity removes its links (as the app role, under RLS)", async () => {
    const before = await count("link");
    await applySyncEvents(app, [{ kind: "identity.remove", tenantId: A, type: "work.project", sourceId: "atlas" }]);
    assert.equal(await count("identity"), 15); // 16 in the fixture, minus Atlas
    // acme>atlas, atlas>ap1, atlas>ap2, atlas>msa, atlas>ravi, atlas>t1, atlas>t2
    assert.equal(before - (await count("link")), 7);
  });
  it("link.remove deletes the link and is a no-op when it is already gone", async () => {
    const ev = { kind: "link.remove" as const, tenantId: A, link: "has_project", from: { type: "crm.client", sourceId: "acme" }, to: { type: "work.project", sourceId: "cobalt" } };
    const before = await count("link");
    await applySyncEvents(app, [ev]);
    await applySyncEvents(app, [ev]);
    assert.equal(before - (await count("link")), 1);
  });
});

describe("links cannot cross tenants", () => {
  it("the database refuses a link whose ends belong to different tenants, even for the owner", async () => {
    for (const [from, to] of [[w.ids.acme, w.ids.zeta], [w.ids.zeta, w.ids.acme]]) // each end has its own constraint
      await assert.rejects(owner.query(
        "INSERT INTO core.link (tenant_id, type, from_id, to_id) VALUES ($1,'has_project',$2,$3)", [A, from, to]), /foreign key/i);
  });
  it("the app role cannot insert one either, nor read or delete another tenant's links", async () => {
    const c = await app.connect();
    try {
      await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [B]);
      assert.equal(Number((await c.query("SELECT count(*) FROM core.link")).rows[0].count), 1); // only B's own link
      assert.equal((await c.query("DELETE FROM core.link WHERE tenant_id = $1", [A])).rowCount, 0);
      await c.query("SAVEPOINT s");
      await assert.rejects(c.query("INSERT INTO core.link (tenant_id, type, from_id, to_id) VALUES ($1,'has_project',$2,$3)", [B, w.ids.acme_b, w.ids.atlas]));
      await c.query("ROLLBACK TO s");
      await assert.rejects(c.query("UPDATE core.link SET type = 'x'"), /permission denied/);
    } finally { await c.query("ROLLBACK"); c.release(); }
  });
  it("with no tenant set the app role sees no links and no identities", async () => {
    const c = await app.connect();
    try {
      assert.equal(Number((await c.query("SELECT count(*) FROM core.link")).rows[0].count), 0);
      assert.equal(Number((await c.query("SELECT count(*) FROM core.identity")).rows[0].count), 0);
    } finally { c.release(); }
  });
});
