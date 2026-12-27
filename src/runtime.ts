import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import type pg from "pg";
import type { Ctx, MetricsAdapter, ModuleAdapter, ReadResult, Ref, SearchQuery } from "./adapter.js";
import { PostgresConnector } from "./connectors/postgres.js";
import type { Connector, RecordQuery } from "./connectors/types.js";
import { pool, withTenant } from "./db.js";
import { fileText, storeDocument } from "./documents.js";
import type { Embedder } from "./embed.js";
import { ONTOLOGY } from "./ontology.js";
import { PackError, type Pack, type SourceDef } from "./pack.js";
import { applySyncEvents, type SyncEvent } from "./sync.js";

export type ConnectorFactory = (o: { pack: Pack; source: string; def: SourceDef }) => Connector | Promise<Connector>;
const FACTORIES: Record<string, ConnectorFactory> = {
  postgres: ({ pack, source, def }) => {
    const url = process.env[def.url_env!];
    if (!url) throw new PackError([`source "${source}": set the environment variable ${def.url_env} to its connection string (a read-only login)`]);
    return new PostgresConnector(pool(url), pack, source);
  },
  // your own connector: a file whose default export is a ConnectorFactory
  module: async ({ pack, source, def }) => (await import(pathToFileURL(resolve(pack.dir, def.module!)).href)).default({ pack, source, def }),
};

/** All sources of a pack behind one adapter. Each record type is answered by the source it belongs to. */
export class Sources implements ModuleAdapter, MetricsAdapter {
  private constructor(public pack: Pack, private by: Map<string, Connector>) {}
  static async open(pack: Pack): Promise<Sources> {
    const by = new Map<string, Connector>();
    try {
      for (const [source, def] of Object.entries(pack.sources)) {
        const make = FACTORIES[def.kind];
        if (!make) throw new PackError([`source "${source}": unknown kind "${def.kind}" (known: ${Object.keys(FACTORIES).join(", ")})`]);
        by.set(source, await make({ pack, source, def }));
      }
    } catch (e) { for (const c of by.values()) await c.close(); throw e; }
    return new Sources(pack, by);
  }
  connector(source: string): Connector { return this.by.get(source)!; }
  private of(type: string): Connector {
    const t = Object.hasOwn(ONTOLOGY.types, type) ? this.pack.types[type] : undefined; // only types being served
    if (!t) throw new Error(`no source serves type ${type}`);
    return this.by.get(t.source)!;
  }
  async close() { for (const c of this.by.values()) await c.close(); }

  /** A closed type stays closed whatever its connector says. */
  private closed(type: string) { return this.pack.types[type]?.access === "nobody"; }
  async read(ctx: Ctx, ref: Ref) { return (await this.readMany(ctx, [ref], { properties: true })).get(ref.id)!; }
  async readMany(ctx: Ctx, refs: Ref[], o: { properties: boolean }): Promise<Map<string, ReadResult>> {
    const open = refs.filter((r) => !this.closed(r.type)), out = await this.fan(open, o, ctx, (c) => c);
    for (const r of refs) if (!out.has(r.id)) out.set(r.id, { ok: false, reason: "forbidden" });
    return out;
  }
  private async fan(refs: Ref[], o: { properties: boolean }, ctx: Ctx, pick: (c: Connector) => ModuleAdapter): Promise<Map<string, ReadResult>> {
    // a record whose type is no longer served reads as "not found", so one stale record cannot fail the whole request
    const served = refs.filter((r) => Object.hasOwn(ONTOLOGY.types, r.type) && this.pack.types[r.type]);
    const parts = await Promise.all([...Map.groupBy(served, (r) => this.of(r.type))].map(async ([c, list]) => {
      const a = pick(c);
      return a.readMany ? a.readMany(ctx, list, o) : new Map(await Promise.all(list.map(async (r) => [r.id, await a.read(ctx, r)] as const)));
    }));
    return new Map([...refs.map((r) => [r.id, { ok: false, reason: "not_found" } as ReadResult] as const), ...parts.flatMap((m) => [...m])]);
  }
  /** Access rules off: for building the meaning index only. */
  indexer(): ModuleAdapter {
    return { read: async (ctx, r) => (await this.fan([r], { properties: true }, ctx, (c) => c.asIndexer?.() ?? c)).get(r.id)!, readMany: (ctx, refs, o) => this.fan(refs, o, ctx, (c) => c.asIndexer?.() ?? c) };
  }
  async search(ctx: Ctx, q: SearchQuery) {
    const cs = q.type ? [this.of(q.type)] : [...this.by.values()];
    const hits = await Promise.all(cs.map((c) => c.search?.(ctx, q) ?? []));
    // take turns between sources, so one large source cannot crowd out the others
    const out: { type: string; sourceId: string }[] = [];
    for (let i = 0; i < Math.max(0, ...hits.map((h) => h.length)); i++) for (const h of hits) if (h[i] && Object.hasOwn(ONTOLOGY.types, h[i].type) && !this.closed(h[i].type)) out.push(h[i]);
    return out.slice(0, q.limit);
  }
  canQuery(type: string) { return !this.closed(type) && !!this.of(type).query; }
  query(ctx: Ctx, q: RecordQuery) { return this.of(q.type).query!(ctx, q); }
  async run(ctx: Ctx, id: string, _version: number, scope: Ref) {
    const c = this.of(this.pack.metrics[id].on);
    if (!c.metric) throw new Error("this source has no metrics");
    return c.metric(ctx, id, scope.sourceId);
  }
}

/** A steady tenant id for a pack, for single-organisation set-ups. Pass your own when you host several. */
export const tenantFor = (name: string) => {
  const h = createHash("sha1").update(`context-gateway:${name}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const slug = (v: unknown) => String(v ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
export type SyncReport = { records: Record<string, number>; links: Record<string, number>; removed: { records: number; links: number }; rejected: Record<string, number>; ms: number };

/**
 * Makes the graph of record match the sources: ids and links only, no properties. Re-running is safe. Records and links
 * that are gone from a source are removed, unless a source returned nothing at all for a type that had records
 * (more likely a broken filter than an emptied table); that needs `allowEmpty`.
 */
export async function syncPack(o: { app: pg.Pool; sources: Sources; tenantId: string; batch?: number; allowEmpty?: boolean; log?: (m: string) => void }): Promise<SyncReport> {
  const t0 = performance.now(), batch = o.batch ?? 5000, log = o.log ?? (() => {}), { pack } = o.sources, tenantId = o.tenantId;
  const report: SyncReport = { records: {}, links: {}, removed: { records: 0, links: 0 }, rejected: {}, ms: 0 };
  const apply = async (events: SyncEvent[]) => {
    const r = await applySyncEvents(o.app, events);
    for (const x of r.rejected) report.rejected[x.reason] = (report.rejected[x.reason] ?? 0) + 1;
    return r.applied;
  };
  const held = async (sql: string, args: unknown[]) => { const c = await o.app.connect(); try { return await withTenant(c, tenantId, async () => (await c.query(sql, args)).rows); } finally { c.release(); } };

  for (const type of Object.keys(ONTOLOGY.types)) {
    const con = o.sources.connector(pack.types[type].source), seen = new Set<string>();
    for (let after: string | null = null; ;) {
      const rows = await con.entities(type, after, batch);
      if (!rows.length) break;
      await apply(rows.map((r): SyncEvent => ({ kind: "identity.upsert", tenantId, type, sourceId: r.id, domain: slug(pack.types[type].source), cluster: slug(r.cluster) })));
      for (const r of rows) seen.add(r.id);
      after = rows.at(-1)!.id;
      if (rows.length < batch) break;
    }
    const gone = (await held("SELECT source_id FROM core.identity WHERE type = $1", [type])).filter((r) => !seen.has(r.source_id));
    if (gone.length && !seen.size && !o.allowEmpty) throw new Error(`${type}: the source returned no records but ${gone.length} are known. Nothing was removed. Check the table and "where", or pass --allow-empty.`);
    if (gone.length) report.removed.records += await apply(gone.map((r): SyncEvent => ({ kind: "identity.remove", tenantId, type, sourceId: r.source_id })));
    report.records[type] = seen.size;
    log(`  ${type}: ${seen.size}${gone.length ? ` (${gone.length} removed)` : ""}`);
  }
  for (const [link, def] of Object.entries(ONTOLOGY.links)) {
    const con = o.sources.connector(pack.links[link].via.source), seen = new Set<string>();
    let n = 0;
    for (let after: [string, string] | null = null; ;) {
      const rows = await con.links(link, after, batch);
      if (!rows.length) break;
      n += await apply(rows.map((r): SyncEvent => ({ kind: "link.add", tenantId, link, from: { type: def.from, sourceId: r.from }, to: { type: def.to, sourceId: r.to } })));
      for (const r of rows) seen.add(JSON.stringify([r.from, r.to]));
      const l = rows.at(-1)!;
      after = [l.from, l.to];
      if (rows.length < batch) break;
    }
    const gone = (await held(`SELECT f.source_id AS f, t.source_id AS t FROM core.link l JOIN core.identity f ON f.tenant_id = l.tenant_id AND f.id = l.from_id
      JOIN core.identity t ON t.tenant_id = l.tenant_id AND t.id = l.to_id WHERE l.type = $1`, [link])).filter((r) => !seen.has(JSON.stringify([r.f, r.t])));
    if (gone.length) report.removed.links += await apply(gone.map((r): SyncEvent => ({ kind: "link.remove", tenantId, link, from: { type: def.from, sourceId: r.f }, to: { type: def.to, sourceId: r.t } })));
    report.links[link] = n;
    log(`  ${link}: ${n}${gone.length ? ` (${gone.length} removed)` : ""}`);
  }
  // types and links that left the pack leave the graph too
  const oldTypes = await held("SELECT type, source_id FROM core.identity WHERE NOT (type = ANY($1))", [Object.keys(ONTOLOGY.types)]);
  if (oldTypes.length) { const c = await o.app.connect(); try { await withTenant(c, tenantId, async () => { report.removed.records += (await c.query("DELETE FROM core.identity WHERE NOT (type = ANY($1))", [Object.keys(ONTOLOGY.types)])).rowCount ?? 0; await c.query("UPDATE core.graph_state SET version = version + 1, updated_at = now()"); }); } finally { c.release(); } }
  const oldLinks = await held("SELECT 1 FROM core.link WHERE NOT (type = ANY($1)) LIMIT 1", [Object.keys(ONTOLOGY.links)]);
  if (oldLinks.length) { const c = await o.app.connect(); try { await withTenant(c, tenantId, async () => { report.removed.links += (await c.query("DELETE FROM core.link WHERE NOT (type = ANY($1))", [Object.keys(ONTOLOGY.links)])).rowCount ?? 0; await c.query("UPDATE core.graph_state SET version = version + 1, updated_at = now()"); }); } finally { c.release(); } }
  report.ms = Math.round(performance.now() - t0);
  return report;
}

const files = (dir: string): string[] => readdirSync(dir).sort().flatMap((f) => { const p = join(dir, f); return f.startsWith(".") ? [] : statSync(p).isDirectory() ? files(p) : [p]; });

/** Loads the pack's documents into the knowledge tree. Unchanged ones are skipped; ones that are gone are removed. */
export async function indexDocuments(o: { app: pg.Pool; sources: Sources; tenantId: string; embedder: Embedder | null; log?: (m: string) => void }) {
  const out = { stored: 0, unchanged: 0, empty: 0, unreadable: [] as string[], removed: 0 }, { pack } = o.sources, keep = new Set<string>();
  const c = await o.app.connect();
  try {
    await withTenant(c, o.tenantId, async () => {
      const save = async (d: Parameters<typeof storeDocument>[2]) => { keep.add(d.sourceId); out[await storeDocument(c, o.tenantId, d, o.embedder)]++; };
      for (const d of pack.documents) {
        const acl = d.access === "everyone" ? ["*"] : [];
        if (d.folder) {
          const root = resolve(pack.dir, d.folder);
          if (!existsSync(root)) throw new PackError([`documents "${d.name}": folder ${d.folder} does not exist`]);
          for (const f of files(root)) {
            const rel = relative(root, f), pages = await fileText(new Uint8Array(readFileSync(f)), f);
            if (!pages) { out.unreadable.push(rel); continue; }
            const title = /^#\s+(.+)$/m.exec(pages[0])?.[1].trim() ?? rel;
            await save({ sourceId: `${d.name}:${rel}`, title, kind: d.kind, origin: "file", pages, fileRef: rel, aclGroups: acl });
          }
        } else {
          for (const r of (await o.sources.connector(d.source!).documents?.(d.name)) ?? []) {
            const subject = d.subject && r.subject ? (await c.query("SELECT id FROM core.identity WHERE type = $1 AND source_id = $2", [d.subject.type, r.subject])).rows[0]?.id ?? null : null;
            // a document about a record the graph does not hold stays closed: its access cannot be decided
            await save({ sourceId: `${d.name}:${r.id}`, title: r.title, kind: d.kind, origin: "record_fields", pages: [r.text], subjectId: subject, aclGroups: d.subject && r.subject && !subject ? [] : acl });
          }
        }
        o.log?.(`  ${d.name}`);
      }
      out.removed = (await c.query("DELETE FROM core.document WHERE NOT (source_id = ANY($1))", [[...keep]])).rowCount ?? 0;
    });
  } finally { c.release(); }
  return out;
}
