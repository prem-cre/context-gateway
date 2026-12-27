import type pg from "pg";
import { clusterTag, registerCluster } from "./cluster.js";
import { invalidateTags } from "./cache.js";
import { ONTOLOGY } from "./ontology.js";

// Events as they will arrive from the domain-event outbox. Every id is the module's own (sourceId).
export type SRef = { type: string; sourceId: string };
export type SyncEvent =
  | { kind: "identity.upsert"; tenantId: string; type: string; sourceId: string; domain?: string; cluster?: string }
  | { kind: "identity.remove"; tenantId: string; type: string; sourceId: string }
  | { kind: "link.add" | "link.remove"; tenantId: string; link: string; from: SRef; to: SRef };
export type SyncResult = { applied: number; rejected: { index: number; reason: string }[]; invalidated: number };
/** What a sync changed, in order, for the graph projection. Ids are Postgres identity ids. */
export type GraphOp =
  | { op: "node"; id: string; type: string; sourceId: string; domain: string; cluster: string }
  | { op: "rel"; link: string; from: string; to: string }
  | { op: "relDel"; link: string; from: string; to: string }
  | { op: "nodeDel"; id: string };
export type GraphChanges = Map<string, { version: number; ops: GraphOp[] }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BULK = 5000;
type Item = { e: SyncEvent; index: number };
type Ctx = { c: pg.PoolClient; known: Set<string>; tags: Set<string>; rejected: SyncResult["rejected"]; ops: GraphOp[] };

/**
 * Applies events as the app role, one transaction per tenant, so row-level security scopes every write.
 * Runs of identity upserts and link adds go in bulk. Invalid events are rejected individually (with a reason)
 * and never abort the rest. Idempotent. New clusters are registered (with their partition) before use, and
 * every cluster a change touched has its cache entries invalidated in the same transaction: no stale window.
 */
export async function applySyncEvents(app: pg.Pool, events: SyncEvent[]): Promise<SyncResult> {
  return (await applySyncEventsWithChanges(app, events)).result;
}

/** Same as applySyncEvents, plus the ordered changes per tenant and the new graph version, for the graph projection. */
export async function applySyncEventsWithChanges(app: pg.Pool, events: SyncEvent[]): Promise<{ result: SyncResult; changes: GraphChanges }> {
  const changes: GraphChanges = new Map();
  const rejected: SyncResult["rejected"] = [];
  let applied = 0, invalidated = 0;
  const byTenant = new Map<string, Item[]>();
  events.forEach((e, index) => {
    if (!UUID.test(e.tenantId)) return void rejected.push({ index, reason: "invalid_tenant" });
    (byTenant.get(e.tenantId) ?? byTenant.set(e.tenantId, []).get(e.tenantId)!).push({ e, index });
  });

  for (const [tenant, list] of byTenant) {
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
      const ctx: Ctx = { c, known: new Set(), tags: new Set(), rejected, ops: [] };
      for (let i = 0; i < list.length; ) {
        const kind = list[i].e.kind;
        let j = i;
        while (j < list.length && list[j].e.kind === kind && j - i < BULK) j++;
        const run = list.slice(i, j);
        if (kind === "identity.upsert") applied += await bulkUpsert(ctx, run);
        else if (kind === "link.add") applied += await bulkLinkAdd(ctx, run);
        else for (const item of run) {
          const reason = await applyOne(ctx, item.e);
          if (reason) rejected.push({ index: item.index, reason }); else applied++;
        }
        i = j;
      }
      invalidated += await invalidateTags(c, [...ctx.tags], "sync");
      if (ctx.ops.length) {
        const v = await c.query(
          `INSERT INTO core.graph_state (tenant_id, version) VALUES (current_setting('app.tenant_id')::uuid, 1)
           ON CONFLICT (tenant_id) DO UPDATE SET version = core.graph_state.version + 1, updated_at = now() RETURNING version`);
        changes.set(tenant, { version: Number(v.rows[0].version), ops: ctx.ops });
      }
      await c.query("COMMIT");
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }
  return { result: { applied, rejected: rejected.sort((a, b) => a.index - b.index), invalidated }, changes };
}

const touch = (ctx: Ctx, domain: string, cluster: string) => void ctx.tags.add(clusterTag(domain, cluster));

async function ensureCluster(ctx: Ctx, domain: string, cluster: string) {
  if (domain === "default" && cluster === "default") return;
  const k = `${domain}/${cluster}`;
  if (ctx.known.has(k)) return;
  await registerCluster(ctx.c, domain, cluster);
  ctx.known.add(k);
}

async function bulkUpsert(ctx: Ctx, run: Item[]): Promise<number> {
  const last = new Map<string, { type: string; sourceId: string; domain: string; cluster: string }>();
  let n = 0;
  for (const { e, index } of run) {
    if (e.kind !== "identity.upsert") continue;
    if (!ONTOLOGY.types[e.type]) { ctx.rejected.push({ index, reason: "unknown_type" }); continue; }
    n++;
    last.set(`${e.type}|${e.sourceId}`, { type: e.type, sourceId: e.sourceId, domain: e.domain ?? "default", cluster: e.cluster ?? "default" });
  }
  const rows = [...last.values()]; // the later event for an identity wins; ON CONFLICT cannot see the same key twice in one statement
  if (!rows.length) return 0;
  for (const d of new Set(rows.map((r) => `${r.domain}\u0000${r.cluster}`))) {
    const [domain, cluster] = d.split("\u0000");
    await ensureCluster(ctx, domain, cluster);
  }
  const up = await ctx.c.query(
    `INSERT INTO core.identity (tenant_id, type, source_id, domain, cluster)
     SELECT current_setting('app.tenant_id')::uuid, t, s, d, k FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS x(t, s, d, k)
     ON CONFLICT (tenant_id, type, source_id) DO UPDATE SET domain = EXCLUDED.domain, cluster = EXCLUDED.cluster
     RETURNING id, type, source_id, domain, cluster`,
    [rows.map((r) => r.type), rows.map((r) => r.sourceId), rows.map((r) => r.domain), rows.map((r) => r.cluster)]);
  for (const r of up.rows) ctx.ops.push({ op: "node", id: r.id, type: r.type, sourceId: r.source_id, domain: r.domain, cluster: r.cluster });
  for (const r of rows) touch(ctx, r.domain, r.cluster);
  return n;
}

type Ident = { id: string; domain: string; cluster: string };
async function lookupMany(c: pg.PoolClient, refs: SRef[]): Promise<Map<string, Ident>> {
  const out = new Map<string, Ident>();
  if (!refs.length) return out;
  // During a large load the table statistics lag behind, and the planner can pick a hash join that scans every
  // identity on every batch: quadratic. A nested loop of index probes is what this lookup always wants.
  await c.query("SELECT set_config('enable_hashjoin', 'off', true), set_config('enable_mergejoin', 'off', true)");
  const r = await c.query(
    `SELECT i.type, i.source_id, i.id, i.domain, i.cluster FROM core.identity i
       JOIN unnest($1::text[], $2::text[]) AS k(t, s) ON i.type = k.t AND i.source_id = k.s`,
    [refs.map((x) => x.type), refs.map((x) => x.sourceId)]);
  await c.query("SELECT set_config('enable_hashjoin', 'on', true), set_config('enable_mergejoin', 'on', true)");
  for (const row of r.rows) out.set(`${row.type}|${row.source_id}`, row);
  return out;
}
const refKey = (r: SRef) => `${r.type}|${r.sourceId}`;

async function bulkLinkAdd(ctx: Ctx, run: Item[]): Promise<number> {
  const ok: { link: string; from: SRef; to: SRef }[] = [];
  for (const { e, index } of run) {
    if (e.kind !== "link.add") continue;
    const def = ONTOLOGY.links[e.link];
    const reason = !def ? "unknown_link"
      : e.from.type !== def.from || e.to.type !== def.to ? "endpoint_type_mismatch"
      : refKey(e.from) === refKey(e.to) ? "self_link" : null;
    if (reason) ctx.rejected.push({ index, reason }); else ok.push({ link: e.link, from: e.from, to: e.to });
  }
  const found = await lookupMany(ctx.c, [...new Map(ok.flatMap((x) => [x.from, x.to]).map((r) => [refKey(r), r])).values()]);
  // Second pass over the same events, to attach the right event index to each unknown endpoint.
  const rows: { link: string; f: Ident; t: Ident }[] = [];
  for (const { e, index } of run) {
    if (e.kind !== "link.add" || !ONTOLOGY.links[e.link]) continue;
    const def = ONTOLOGY.links[e.link];
    if (e.from.type !== def.from || e.to.type !== def.to || refKey(e.from) === refKey(e.to)) continue;
    const [f, t] = [found.get(refKey(e.from)), found.get(refKey(e.to))];
    if (!f || !t) { ctx.rejected.push({ index, reason: "unknown_endpoint" }); continue; }
    rows.push({ link: e.link, f, t });
  }
  if (!rows.length) return 0;
  await ctx.c.query(
    `INSERT INTO core.link (tenant_id, type, from_id, to_id, domain, cluster)
     SELECT current_setting('app.tenant_id')::uuid, t, f, o, d, k FROM unnest($1::text[], $2::uuid[], $3::uuid[], $4::text[], $5::text[]) AS x(t, f, o, d, k)
     ON CONFLICT DO NOTHING`,
    [rows.map((r) => r.link), rows.map((r) => r.f.id), rows.map((r) => r.t.id), rows.map((r) => r.f.domain), rows.map((r) => r.f.cluster)]);
  for (const r of rows) { touch(ctx, r.f.domain, r.f.cluster); touch(ctx, r.t.domain, r.t.cluster); ctx.ops.push({ op: "rel", link: r.link, from: r.f.id, to: r.t.id }); }
  return rows.length;
}

/** Removals, one at a time. Returns a rejection reason, or null when applied. */
async function applyOne(ctx: Ctx, e: SyncEvent): Promise<string | null> {
  const c = ctx.c;
  if (e.kind === "identity.remove") {
    if (!ONTOLOGY.types[e.type]) return "unknown_type";
    const r = await c.query("DELETE FROM core.identity WHERE type = $1 AND source_id = $2 RETURNING id, domain, cluster", [e.type, e.sourceId]); // links cascade
    for (const row of r.rows) { touch(ctx, row.domain, row.cluster); ctx.ops.push({ op: "nodeDel", id: row.id }); }
    return null;
  }
  if (e.kind !== "link.remove") return "unsupported_event";
  const def = ONTOLOGY.links[e.link];
  if (!def) return "unknown_link";
  if (e.from.type !== def.from || e.to.type !== def.to) return "endpoint_type_mismatch";
  const found = await lookupMany(c, [e.from, e.to]);
  const [f, t] = [found.get(refKey(e.from)), found.get(refKey(e.to))];
  if (f && t) {
    await c.query("DELETE FROM core.link WHERE type = $1 AND from_id = $2 AND to_id = $3", [e.link, f.id, t.id]);
    touch(ctx, f.domain, f.cluster); touch(ctx, t.domain, t.cluster);
    ctx.ops.push({ op: "relDel", link: e.link, from: f.id, to: t.id });
  }
  return null;
}
