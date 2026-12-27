import pg from "pg";
import type { Ctx, ReadResult, Ref, SearchQuery } from "../adapter.js";
import { InvalidRequest } from "../errors.js";
import { inheritedVia, type Access, type Pack, type PackType } from "../pack.js";
import type { Cond, Where } from "../walk.js";
import { introspect } from "./postgres-catalog.js";
import type { Connector, EntityRow, RecordQuery, RecordQueryResult, SourceDocument } from "./types.js";

const q = (name: string) => name.split(".").map((x) => `"${x.replace(/"/g, '""')}"`).join(".");
// dates as YYYY-MM-DD, timestamps as ISO 8601 in UTC, numerics as numbers: one form everywhere, so filters compare correctly
const iso = (v: string) => new Date(/[+-]\d\d(:?\d\d)?$/.test(v) ? v.replace(/([+-]\d\d)$/, "$1:00").replace(" ", "T") : `${v.replace(" ", "T")}Z`).toISOString();
const safe = (f: (v: string) => unknown) => (v: string) => { try { return f(v); } catch { return v; } };
const PARSERS: Record<number, (v: string) => unknown> = { 1082: (v) => v, 1114: safe(iso), 1184: safe(iso), 20: Number, 1700: Number };
const types = { getTypeParser: (oid: number, fmt?: any) => PARSERS[oid] ?? pg.types.getTypeParser(oid, fmt) } as pg.CustomTypesConfig;

/** Collects values for one statement. Values are always parameters; only names checked by the pack reach the SQL text. */
class Params {
  values: unknown[] = [];
  add(v: unknown) { this.values.push(v); return `$${this.values.length}`; }
}

/**
 * A Postgres database described by a pack. Every statement runs in a read-only transaction with a time limit.
 * The access rule of a type is part of the statement, so the database decides who may open a row.
 */
export class PostgresConnector implements Connector {
  constructor(private pool: pg.Pool, private pack: Pack, private source: string, private indexer = false, private timeoutMs = 15_000) {}

  asIndexer() { return new PostgresConnector(this.pool, this.pack, this.source, true, 120_000); }
  async close() { await this.pool.end(); }
  introspect(o: { schemas?: string[] } = {}) { return introspect((sql, args) => this.run(sql, args ?? [], 60_000), o); }

  private async run(sql: string, values: unknown[], timeoutMs = this.timeoutMs): Promise<any[]> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN READ ONLY");
      await c.query(`SET LOCAL statement_timeout = ${Math.round(timeoutMs)}; SET LOCAL timezone = 'UTC'`);
      const r = await c.query({ text: sql, values, types });
      await c.query("COMMIT");
      return r.rows;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally { c.release(); }
  }
  private type(name: string): PackType {
    const t = Object.hasOwn(this.pack.types, name) ? this.pack.types[name] : undefined;
    if (!t || t.source !== this.source) throw new Error(`source ${this.source} has no type ${name}`);
    return t;
  }

  /** The access rule as a condition on the row `t`. Anything unclear is "false": closed. */
  private access(type: string, ctx: Ctx, p: Params, a: Access = this.type(type).access): string {
    if (this.indexer || a === "everyone") return "true";
    if (a === "nobody" || a === "connector") return "false";
    if ("sql" in a) return `COALESCE((${a.sql.replace(/(?<!:):(subject|tenant)\b/g, (_, k) => p.add(k === "subject" ? ctx.subject : ctx.tenantId))}), false)`;
    const via = inheritedVia(this.pack, type, a.inherit);
    if (!via) return "false";
    const parent = this.type(via.parent);
    // the inner t shadows the outer one, so the parent's own rule can be used as it is written
    return `COALESCE(t.${q(via.column)} IN (SELECT t.${q(parent.key)} FROM ${q(parent.table)} t WHERE ${this.rows(parent)} AND ${this.access(via.parent, ctx, p)}), false)`;
  }
  private rows(t: PackType) { return t.where ? `(${t.where})` : "true"; }
  private expr(t: PackType, prop: string): string {
    const d = Object.hasOwn(t.properties, prop) ? t.properties[prop] : undefined;
    if (!d) throw new InvalidRequest(`unknown_property:${prop.slice(0, 40)}`);
    return d.sql ? `(${d.sql})` : `t.${q(d.column!)}`;
  }
  private select(t: PackType) { return Object.keys(t.properties).map((k) => `${this.expr(t, k)} AS ${q(k)}`).join(", "); }

  private condition(t: PackType, where: Where, p: Params): string {
    const parts = Object.entries(where).map(([k, c]) => {
      const x = this.expr(t, k);
      const one = (v: unknown) => (v === null ? `${x} IS NULL` : `${x} = ${p.add(v)}`);
      if (c === null || typeof c !== "object") return one(c as Cond);
      const out: string[] = [];
      if (c.eq !== undefined) out.push(one(c.eq));
      if (c.ne !== undefined) out.push(c.ne === null ? `${x} IS NOT NULL` : `(${x} IS NULL OR ${x} <> ${p.add(c.ne)})`);
      for (const [op, s] of [["gt", ">"], ["gte", ">="], ["lt", "<"], ["lte", "<="]] as const) if (c[op] !== undefined) out.push(`${x} ${s} ${p.add(c[op])}`);
      if (c.in !== undefined) out.push(`${x} = ANY(${p.add(c.in)})`);
      return out.length ? `(${out.join(" AND ")})` : "true";
    });
    return parts.length ? parts.join(" AND ") : "true";
  }

  async read(ctx: Ctx, ref: Ref): Promise<ReadResult> { return (await this.readMany(ctx, [ref], { properties: true })).get(ref.id)!; }

  async readMany(ctx: Ctx, refs: Ref[], opts: { properties: boolean }): Promise<Map<string, ReadResult>> {
    const out = new Map<string, ReadResult>(refs.map((r) => [r.id, { ok: false, reason: "not_found" }]));
    const byType = Map.groupBy(refs, (r) => r.type);
    for (const [name, list] of byType) {
      const t = this.type(name), p = new Params(), ids = p.add(list.map((r) => r.sourceId));
      const ok = this.access(name, ctx, p);
      const rows = await this.run(`SELECT t.${q(t.key)}::text AS "#id", ${ok} AS "#ok"${opts.properties ? `, ${this.select(t)}` : ""} FROM ${q(t.table)} t WHERE t.${q(t.key)} = ANY(${ids}) AND ${this.rows(t)}`, p.values);
      const found = new Map(rows.map((r) => [r["#id"], r]));
      for (const ref of list) {
        const r = found.get(ref.sourceId);
        if (!r) continue;
        if (!r["#ok"]) { out.set(ref.id, { ok: false, reason: "forbidden" }); continue; }
        const { "#id": _i, "#ok": _o, ...properties } = r;
        out.set(ref.id, { ok: true, properties });
      }
    }
    return out;
  }

  /** Name and code search: every word must appear in the type's search properties; "auto" falls back to any word. */
  async search(ctx: Ctx, s: SearchQuery): Promise<{ type: string; sourceId: string }[]> {
    const words = [...new Set(s.text.toLowerCase().split(/[\s,;:"“”()]+/).filter(Boolean))].slice(0, 12);
    if (!words.length) return [];
    const names = s.type ? (this.pack.types[s.type]?.source === this.source ? [s.type] : []) : Object.keys(this.pack.types).filter((n) => this.pack.types[n].source === this.source);
    const pass = async (join: "AND" | "OR") => {
      const hits = await Promise.all(names.filter((n) => this.type(n).search.length).map(async (n) => {
        const t = this.type(n), p = new Params(), hay = `concat_ws(' ', ${t.search.map((x) => `${this.expr(t, x)}::text`).join(", ")})`;
        const match = words.map((w) => `${hay} ILIKE ${p.add(`%${w.replace(/[\\%_]/g, "\\$&")}%`)}`);
        const cond = `(${match.join(` ${join} `)})`, ok = this.access(n, ctx, p), exact = p.add(s.text.trim().toLowerCase());
        const rows = await this.run(
          `SELECT t.${q(t.key)}::text AS id, ${match.map((m) => `(${m})::int`).join(" + ")} AS n, (${t.search.map((x) => `lower(${this.expr(t, x)}::text) = ${exact}`).join(" OR ")}) IS TRUE AS same, length(${hay}) AS len
             FROM ${q(t.table)} t WHERE ${this.rows(t)} AND ${ok} AND ${cond} ORDER BY same DESC, n DESC, len, id LIMIT ${Math.max(1, Math.floor(s.limit))}`, p.values);
        return rows.map((r) => ({ type: n, sourceId: String(r.id), n: Number(r.n), same: !!r.same, len: Number(r.len) }));
      }));
      return hits.flat().sort((a, b) => Number(b.same) - Number(a.same) || b.n - a.n || a.len - b.len).slice(0, s.limit).map(({ type, sourceId }) => ({ type, sourceId }));
    };
    const all = await pass("AND");
    return all.length || s.mode === "all" || words.length === 1 ? all : pass("OR");
  }

  async query(ctx: Ctx, s: RecordQuery): Promise<RecordQueryResult> {
    const t = this.type(s.type);
    const base = () => { const p = new Params(); const cond = this.condition(t, s.where ?? {}, p); return { p, from: `FROM ${q(t.table)} t WHERE ${this.rows(t)} AND ${cond}`, ok: this.access(s.type, ctx, p) }; };
    try {
      const c = base();
      const [n] = await this.run(`SELECT count(*) FILTER (WHERE ok)::int AS total, count(*) FILTER (WHERE NOT ok)::int AS withheld FROM (SELECT ${c.ok} AS ok ${c.from}) x`, c.p.values);
      let groups: Record<string, number> | undefined;
      if (s.groupBy) {
        const g = base();
        const rows = await this.run(`SELECT ${this.expr(t, s.groupBy)} AS k, count(*)::int AS n ${g.from} AND ${g.ok} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 200`, g.p.values);
        groups = Object.fromEntries(rows.map((r) => [String(r.k ?? "none"), r.n]));
      }
      const l = base(), order = s.orderBy ? `${this.expr(t, s.orderBy.prop)} ${s.orderBy.dir === "asc" ? "ASC" : "DESC"} NULLS LAST, ` : "";
      const rows = s.limit > 0 ? await this.run(`SELECT t.${q(t.key)}::text AS "#id", ${this.select(t)} ${l.from} AND ${l.ok} ORDER BY ${order}t.${q(t.key)} LIMIT ${Math.floor(s.limit)}`, l.p.values) : [];
      return { total: n.total, withheld: n.withheld, groups, rows: rows.map(({ "#id": sourceId, ...properties }) => ({ sourceId, properties })) };
    } catch (e) {
      // a value the column cannot hold ("due_on": "soon") is the caller's mistake, not an outage
      if (/^(22|42883|42804)/.test(String((e as any).code ?? ""))) throw new InvalidRequest("bad_filter_value");
      throw e;
    }
  }

  async metric(_ctx: Ctx, id: string, recordId: string) {
    const m = this.pack.metrics[id];
    if (!m) throw new Error(`no metric ${id}`);
    const p = new Params();
    const [r] = await this.run(`SELECT (${m.sql.replace(/(?<!:):id\b/g, () => p.add(recordId))})::float8 AS value, now() AS as_of`, p.values);
    return { value: Number(r.value ?? 0), asOf: String(r.as_of) };
  }

  async entities(type: string, after: string | null, limit: number): Promise<EntityRow[]> {
    const t = this.type(type), p = new Params(), id = `t.${q(t.key)}::text COLLATE "C"`;
    return this.run(`SELECT ${id} AS id, ${t.cluster ? `t.${q(t.cluster)}::text` : "NULL"} AS cluster FROM ${q(t.table)} t
      WHERE ${this.rows(t)} ${after === null ? "" : `AND ${id} > ${p.add(after)}`} ORDER BY 1 LIMIT ${limit}`, p.values, 120_000);
  }
  async links(link: string, after: [string, string] | null, limit: number) {
    const v = this.pack.links[link].via, p = new Params(), f = `t.${q(v.from)}::text COLLATE "C"`, o = `t.${q(v.to)}::text COLLATE "C"`;
    return (await this.run(`SELECT DISTINCT ${f} AS "from", ${o} AS "to" FROM ${q(v.table)} t WHERE t.${q(v.from)} IS NOT NULL AND t.${q(v.to)} IS NOT NULL ${v.where ? `AND (${v.where})` : ""}
      ${after ? `AND (${f}, ${o}) > (${p.add(after[0])}, ${p.add(after[1])})` : ""} ORDER BY 1, 2 LIMIT ${limit}`, p.values, 120_000)) as { from: string; to: string }[];
  }
  async documents(name: string): Promise<SourceDocument[]> {
    const d = this.pack.documents.find((x) => x.name === name)!;
    return (await this.run(`SELECT t.${q(d.id!)}::text AS id, t.${q(d.title!)}::text AS title, t.${q(d.text!)}::text AS text, ${d.subject ? `t.${q(d.subject.column)}::text` : "NULL"} AS subject
      FROM ${q(d.table!)} t WHERE t.${q(d.text!)} IS NOT NULL ORDER BY 1`, [], 120_000)) as SourceDocument[];
  }
}
