import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/migrate.js";
import { OWNER_URL, pool } from "../src/db.js";
import { grantFailures, rlsCatalogFailures, runPermissionProbes, seed } from "../src/probes.js";

const owner = pool(OWNER_URL);

before(async () => {
  await migrate();
  const c = await owner.connect();
  try { await seed(c); } finally { c.release(); }
});
after(() => owner.end());

/** Run fn as the app role, inside a transaction that is always rolled back. */
async function asApp<T>(setup: (c: import("pg").PoolClient) => Promise<void>, fn: (c: import("pg").PoolClient) => Promise<T>) {
  const c = await owner.connect();
  try {
    await c.query("BEGIN");
    await setup(c); // owner-level changes (used to inject a broken policy)
    await c.query("SET LOCAL ROLE gateway_app");
    return await fn(c);
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
}
const noSetup = async () => {};

describe("tenant isolation (real schema)", () => {
  it("passes every permission probe", async () => {
    assert.deepEqual(await asApp(noSetup, runPermissionProbes), []);
  });
  it("has RLS enabled, forced and with a policy on every core table", async () => {
    const c = await owner.connect();
    try { assert.deepEqual(await rlsCatalogFailures(c), []); } finally { c.release(); }
  });
});

describe("the probes catch a broken policy (this is what fails CI)", () => {
  it("fails when the policy lets everyone read everything", async () => {
    const fails = await asApp(
      (c) => c.query("DROP POLICY tenant_isolation ON core.identity; CREATE POLICY tenant_isolation ON core.identity USING (true) WITH CHECK (true)").then(() => {}),
      runPermissionProbes,
    );
    assert.ok(fails.length > 0, "a USING (true) policy must be detected");
    assert.ok(fails.some((f) => f.probe === "no-tenant-fails-closed"));
  });
  it("fails when the policy has no WITH CHECK (cross-tenant writes allowed)", async () => {
    const fails = await asApp(
      (c) => c.query("DROP POLICY tenant_isolation ON core.identity; CREATE POLICY tenant_isolation ON core.identity USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (true)").then(() => {}),
      runPermissionProbes,
    );
    assert.ok(fails.some((f) => f.probe === "cross-tenant-write"));
  });
  it("fails the catalog check when FORCE ROW LEVEL SECURITY is removed", async () => {
    const c = await owner.connect();
    try {
      await c.query("BEGIN");
      await c.query("ALTER TABLE core.identity NO FORCE ROW LEVEL SECURITY");
      const fails = await rlsCatalogFailures(c);
      await c.query("ROLLBACK");
      assert.ok(fails.length > 0);
    } finally { c.release(); }
  });
  it("fails the catalog check when RLS is disabled on a new table", async () => {
    const c = await owner.connect();
    try {
      await c.query("BEGIN");
      await c.query("CREATE TABLE core.forgotten (id int, tenant_id uuid)");
      const fails = await rlsCatalogFailures(c);
      await c.query("ROLLBACK");
      assert.ok(fails.some((f) => f.detail.includes("core.forgotten")));
    } finally { c.release(); }
  });
});
