import pg from "pg";

// Owner connection: migrations and test seeding only. Superuser, bypasses RLS.
export const OWNER_URL =
  process.env.OWNER_DATABASE_URL ?? "postgres://gateway_owner:owner_dev_pw@localhost:5440/gateway";
// App connection: what the gateway uses at runtime. RLS always applies.
export const APP_URL =
  process.env.APP_DATABASE_URL ?? "postgres://gateway_app:app_dev_pw@localhost:5440/gateway";

export function pool(url: string) {
  const p = new pg.Pool({ connectionString: url, max: 4 });
  // An idle connection that drops emits 'error' on the pool; without a listener Node exits. The next query reconnects.
  p.on("error", (e) => console.error("[db] idle connection error:", e.message));
  return p;
}

/** Run fn in a transaction with the tenant set for that transaction only. */
export async function withTenant<T>(
  client: pg.PoolClient,
  tenantId: string | null,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    if (tenantId) await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const out = await fn();
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  }
}
