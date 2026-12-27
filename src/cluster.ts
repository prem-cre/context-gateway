import type pg from "pg";

/** Anything read from a cluster is tagged with this, so a change in the cluster can invalidate it. */
export const clusterTag = (domain: string, cluster: string) => `cluster:${domain}/${cluster}`;

/**
 * Makes sure a domain and cluster exist in the registry and that the cluster's passage partition exists.
 * Run BEFORE loading that cluster's documents (otherwise they sit in the default partition).
 * Returns true if the cluster was new.
 */
export async function registerCluster(
  c: pg.PoolClient, domain: string, key: string,
  opts: { name?: string; kind?: "business" | "algorithm"; criteria?: object } = {},
): Promise<boolean> {
  await c.query(
    "INSERT INTO core.domain (tenant_id, key, name) VALUES (current_setting('app.tenant_id')::uuid, $1, $1) ON CONFLICT DO NOTHING", [domain]);
  const r = await c.query(
    `INSERT INTO core.cluster (tenant_id, domain, key, name, kind, criteria)
     VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [domain, key, opts.name ?? key, opts.kind ?? "business", JSON.stringify(opts.criteria ?? {})]);
  await c.query("SELECT core.ensure_cluster_partition($1)", [key]);
  return (r.rowCount ?? 0) > 0;
}
