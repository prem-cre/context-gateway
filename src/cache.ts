import type pg from "pg";

export { clusterTag } from "./cluster.js";

export type Layer = "C2" | "C3" | "C4" | "C5";
export type CacheKey = { layer: Layer; keyHash: string; scopeHash: string };
export type PutEntry = CacheKey & {
  tags: string[]; freshnessClass?: "live" | "operational" | "daily" | "snapshot" | "immutable";
  softTtlSeconds?: number; hardTtlSeconds?: number; payloadRef?: string;
  purpose?: string; snapshotHash?: string; policyVersion?: string; dataWatermark?: string; domain?: string; cluster?: string;
};
export type Served = { id: string; state: "fresh" | "stale"; payloadRef: string | null; tags: string[] };

// Hits and misses are not logged by default: a row per cache hit would cost more than it explains.
const event = (c: pg.PoolClient, id: string | null, e: string, reason: string | null = null) =>
  c.query("INSERT INTO cache.event (tenant_id, entry_id, event, reason) VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3)", [id, e, reason]);

/** The entry records everything it was built from and what invalidates it. The payload itself lives outside the table. */
export async function putEntry(c: pg.PoolClient, e: PutEntry): Promise<string> {
  const soft = e.softTtlSeconds === undefined ? null : `${e.softTtlSeconds} seconds`;
  const hard = e.hardTtlSeconds === undefined ? null : `${e.hardTtlSeconds} seconds`;
  const r = await c.query(
    `INSERT INTO cache.entry (tenant_id, layer, key_hash, scope_hash, purpose, snapshot_hash, policy_version, data_watermark,
        tags, freshness_class, soft_expires_at, hard_expires_at, payload_ref, domain, cluster, last_validated_at)
     VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3, $4, $5, $6, $7, $8, $9,
        now() + $10::interval, now() + $11::interval, $12, $13, $14, now())
     ON CONFLICT (tenant_id, layer, key_hash, scope_hash) DO UPDATE SET
        purpose = EXCLUDED.purpose, snapshot_hash = EXCLUDED.snapshot_hash, policy_version = EXCLUDED.policy_version,
        data_watermark = EXCLUDED.data_watermark, tags = EXCLUDED.tags, freshness_class = EXCLUDED.freshness_class,
        soft_expires_at = EXCLUDED.soft_expires_at, hard_expires_at = EXCLUDED.hard_expires_at, payload_ref = EXCLUDED.payload_ref,
        state = 'fresh', invalidated_at = NULL, invalidation_reason = NULL, last_validated_at = now()
     RETURNING id`,
    [e.layer, e.keyHash, e.scopeHash, e.purpose ?? null, e.snapshotHash ?? null, e.policyVersion ?? null, e.dataWatermark ?? null,
     e.tags, e.freshnessClass ?? "daily", soft, hard, e.payloadRef ?? null, e.domain ?? "default", e.cluster ?? "default"]);
  const id = r.rows[0].id as string;
  await event(c, id, "write");
  return id;
}

/** A fresh entry, a stale one (soft limit passed; the caller decides whether that is acceptable), or null. */
export async function getEntry(c: pg.PoolClient, k: CacheKey): Promise<Served | null> {
  const r = await c.query(
    `UPDATE cache.entry SET hits = hits + 1
      WHERE layer = $1 AND key_hash = $2 AND scope_hash = $3
        AND state IN ('fresh', 'stale', 'revalidating') AND (hard_expires_at IS NULL OR hard_expires_at > now())
      RETURNING id, payload_ref, tags, (soft_expires_at IS NOT NULL AND soft_expires_at <= now()) AS stale`,
    [k.layer, k.keyHash, k.scopeHash]);
  const row = r.rows[0];
  if (!row) return null;
  if (row.stale) await event(c, row.id, "stale_served");
  return { id: row.id, state: row.stale ? "stale" : "fresh", payloadRef: row.payload_ref, tags: row.tags };
}

/** Marks every live entry carrying any of these tags as invalidated, and logs it. Returns how many. */
export async function invalidateTags(c: pg.PoolClient, tags: string[], reason: string): Promise<number> {
  if (!tags.length) return 0;
  const r = await c.query(
    `WITH hit AS (
       UPDATE cache.entry SET state = 'invalidated', invalidated_at = now(), invalidation_reason = $2
        WHERE tags && $1::text[] AND state NOT IN ('invalidated', 'evicted') RETURNING id)
     INSERT INTO cache.event (tenant_id, entry_id, event, reason)
     SELECT current_setting('app.tenant_id')::uuid, id, 'invalidate', $2 FROM hit`,
    [tags, reason]);
  return r.rowCount ?? 0;
}
