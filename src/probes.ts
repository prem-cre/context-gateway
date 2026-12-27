import type pg from "pg";

export type Failure = { probe: string; detail: string };
export const TENANT_A = "00000000-0000-0000-0000-00000000000a";
export const TENANT_B = "00000000-0000-0000-0000-00000000000b";

/**
 * Permission probes. Run on a client that is already connected as (or has done SET ROLE to)
 * the app role. Expects one identity row per tenant in core.identity (see seed()).
 * Returns the list of violations; an empty list means the isolation holds.
 */
export async function runPermissionProbes(c: pg.PoolClient | pg.Client): Promise<Failure[]> {
  const fails: Failure[] = [];
  const setTenant = (t: string | null) =>
    c.query("SELECT set_config('app.tenant_id', $1, false)", [t ?? ""]);
  const count = async (where = "") =>
    Number((await c.query(`SELECT count(*) FROM core.identity ${where}`)).rows[0].count);

  // 1. Tenant A sees only tenant A.
  await setTenant(TENANT_A);
  if ((await count()) !== 1 || (await count(`WHERE tenant_id = '${TENANT_B}'`)) !== 0)
    fails.push({ probe: "read-own-only", detail: "tenant A can see rows that are not its own, or cannot see its own" });

  // 2. No tenant set: fail closed, zero rows.
  await setTenant(null);
  if ((await count()) !== 0) fails.push({ probe: "no-tenant-fails-closed", detail: "rows visible with no tenant set" });

  // 3. Tenant A cannot write a row for tenant B.
  await setTenant(TENANT_A);
  await c.query("SAVEPOINT w");
  try {
    await c.query("INSERT INTO core.identity (tenant_id, type) VALUES ($1, 'probe.cross')", [TENANT_B]);
    fails.push({ probe: "cross-tenant-write", detail: "tenant A inserted a row for tenant B" });
  } catch {
    /* expected: policy violation */
  }
  await c.query("ROLLBACK TO w");

  // 4. Tenant A cannot update or delete tenant B's row.
  await setTenant(TENANT_A);
  const u = await c.query("UPDATE core.identity SET type = 'probe.hijack' WHERE tenant_id = $1", [TENANT_B]);
  const d = await c.query("DELETE FROM core.identity WHERE tenant_id = $1", [TENANT_B]);
  if (u.rowCount || d.rowCount) fails.push({ probe: "cross-tenant-modify", detail: "tenant A changed tenant B rows" });

  await setTenant(null);
  return fails;
}

const TENANT_SCHEMAS = "('core','cg','mem','cache')";

/**
 * Owner-side check over every tenant schema, partitions included: RLS enabled AND forced, at least one
 * policy, and every policy actually tied to app.tenant_id (so `USING (true)` is caught).
 */
export async function rlsCatalogFailures(c: pg.PoolClient | pg.Client): Promise<Failure[]> {
  const r = await c.query(
    `SELECT n.nspname, c.relname, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
            (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
            (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid AND NOT (
               (p.polqual IS NULL OR pg_get_expr(p.polqual, p.polrelid) LIKE '%app.tenant_id%')
               AND (p.polwithcheck IS NULL OR pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app.tenant_id%')
               AND (p.polqual IS NOT NULL OR p.polwithcheck IS NOT NULL))) AS unscoped
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ${TENANT_SCHEMAS} AND c.relkind IN ('r','p')`,
  );
  return r.rows
    .filter((t) => !t.enabled || !t.forced || Number(t.policies) === 0 || Number(t.unscoped) > 0)
    .map((t) => ({
      probe: "rls-catalog",
      detail: `${t.nspname}.${t.relname}: enabled=${t.enabled} forced=${t.forced} policies=${t.policies} unscoped=${t.unscoped}`,
    }));
}

// History the app role may add to but never rewrite.
export const APPEND_ONLY = [
  "core.ledger", "cg.episode", "cg.participant", "cg.moment", "cg.decision", "cg.commitment",
  "cg.question", "cg.question_answer", "cg.anchor", "cg.thread", "cg.agent_run", "cg.run_grade",
];

/** Owner-side check of what gateway_app may do: no rewriting history, and no rights on any partition directly. */
export async function grantFailures(c: pg.PoolClient | pg.Client): Promise<Failure[]> {
  const fails: Failure[] = [];
  const can = async (rel: string, priv: string) =>
    (await c.query("SELECT has_table_privilege('gateway_app', $1, $2) AS ok", [rel, priv])).rows[0].ok as boolean;
  for (const t of APPEND_ONLY)
    for (const priv of ["UPDATE", "DELETE"])
      if (await can(t, priv)) fails.push({ probe: "append-only", detail: `gateway_app can ${priv} ${t}` });
  const parts = await c.query(
    `SELECT n.nspname || '.' || c.relname AS rel FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relispartition AND n.nspname IN ${TENANT_SCHEMAS}`);
  for (const { rel } of parts.rows)
    for (const priv of ["SELECT", "INSERT", "UPDATE", "DELETE"])
      if (await can(rel, priv)) fails.push({ probe: "partition-direct", detail: `gateway_app can ${priv} partition ${rel}` });
  return fails;
}

/** Owner-side seed: one identity per tenant. Idempotent. */
export async function seed(c: pg.PoolClient | pg.Client) {
  await c.query("DELETE FROM core.identity");
  await c.query(
    "INSERT INTO core.identity (tenant_id, type) VALUES ($1, 'work.project'), ($2, 'work.project')",
    [TENANT_A, TENANT_B],
  );
}
