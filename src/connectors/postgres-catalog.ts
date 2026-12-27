import { singular, snake } from "../words.js";
import type { Catalog, CatalogColumn, CatalogFk, CatalogTable } from "./types.js";

type Run = (sql: string, args?: unknown[]) => Promise<any[]>;
const q = (n: string) => `"${n.replace(/"/g, '""')}"`;
const kind = (t: string): CatalogColumn["type"] =>
  /^(int2|int4|int8|numeric|float4|float8|money|oid)$/.test(t) ? "number" : t === "bool" ? "boolean" : t === "date" ? "date" : /^timestamp/.test(t) ? "timestamp"
  : /^(text|varchar|bpchar|citext|uuid|name)$/.test(t) ? "text" : "other";
export const CATEGORY = /(^|_)(status|state|stage|type|kind|priority|severity|category|level|tier|plan|channel|role|region|segment|source|mode|phase|class|grade|gender|currency|country|specialty|department)$/;
const FEW = 12, SAMPLE = 5000;

/**
 * Reads a Postgres schema: tables, columns, comments, keys, declared foreign keys, and category values from a sample.
 * Then looks for foreign keys nobody declared: `customer_id` pointing at `customers` is only a guess from the name, so
 * it is kept only when the values in the data are really found in that table. Reads only; calls no model.
 */
export async function introspect(run: Run, o: { schemas?: string[] } = {}): Promise<Catalog> {
  const cols = await run(
    `SELECT n.nspname AS schema, c.relname AS tbl, a.attname AS col, a.attnum, ty.typname AS t, ty.typtype AS tt, ty.oid AS toid, NOT a.attnotnull AS nullable,
            obj_description(c.oid, 'pg_class') AS tc, col_description(c.oid, a.attnum) AS cc, GREATEST(c.reltuples, 0)::float8 AS est
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped JOIN pg_type ty ON ty.oid = a.atttypid
      WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' AND ($1::text[] IS NULL OR n.nspname = ANY($1))
      ORDER BY 1, 2, 4`, [o.schemas ?? null]);
  const keys = await run(
    `SELECT n.nspname AS schema, c.relname AS tbl, k.contype AS kind, fn.nspname AS rschema, fc.relname AS rtbl,
            (SELECT array_agg(a.attname::text ORDER BY x.o) FROM unnest(k.conkey) WITH ORDINALITY x(n, o) JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = x.n) AS cols,
            (SELECT array_agg(a.attname::text ORDER BY x.o) FROM unnest(k.confkey) WITH ORDINALITY x(n, o) JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = x.n) AS rcols
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_class fc ON fc.oid = k.confrelid LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace WHERE k.contype IN ('p', 'f') AND k.conparentid = 0`);
  const enums = Map.groupBy(await run("SELECT enumtypid AS id, enumlabel AS v FROM pg_enum ORDER BY enumtypid, enumsortorder"), (r) => String(r.id));

  const tables = new Map<string, CatalogTable>();
  for (const r of cols) {
    const name = `${r.schema}.${r.tbl}`;
    const t = tables.get(name) ?? tables.set(name, { name, schema: r.schema, table: r.tbl, comment: r.tc ?? undefined, key: [], columns: [], rows: Math.round(r.est) }).get(name)!;
    const e = r.tt === "e" ? enums.get(String(r.toid))?.map((x) => x.v as string) : undefined;
    t.columns.push({ name: r.col, type: e ? "text" : kind(r.t), dbType: r.t, nullable: r.nullable, comment: r.cc ?? undefined, values: e });
  }
  const fks: CatalogFk[] = [];
  for (const k of keys) {
    const name = `${k.schema}.${k.tbl}`, t = tables.get(name);
    if (!t) continue;
    if (k.kind === "p") t.key = k.cols;
    else if (k.cols.length === 1 && tables.has(`${k.rschema}.${k.rtbl}`)) fks.push({ table: name, column: k.cols[0], refTable: `${k.rschema}.${k.rtbl}`, refColumn: k.rcols[0], declared: true, evidence: "declared foreign key" });
  }

  // one sampling statement per table: category values and text lengths
  for (const t of tables.values()) {
    const text = t.columns.filter((c) => c.type === "text" && !c.values && c.dbType !== "uuid");
    if (!text.length) continue;
    const [r] = await run(`SELECT count(*)::int AS n, ${text.map((c, i) => `count(DISTINCT ${q(c.name)})::int AS d${i}, avg(length(${q(c.name)}::text))::float8 AS l${i}`).join(", ")} FROM (SELECT ${text.map((c) => q(c.name)).join(", ")} FROM ${q(t.schema)}.${q(t.table)} LIMIT ${SAMPLE}) s`);
    for (const [i, c] of text.entries()) {
      c.avgLength = Math.round(r[`l${i}`] ?? 0);
      const d = r[`d${i}`];
      if (CATEGORY.test(snake(c.name)) && d > 0 && d <= FEW && r.n > d && c.avgLength <= 24)
        c.values = (await run(`SELECT DISTINCT ${q(c.name)}::text AS v FROM (SELECT ${q(c.name)} FROM ${q(t.schema)}.${q(t.table)} LIMIT ${SAMPLE}) s WHERE ${q(c.name)} IS NOT NULL ORDER BY 1`)).map((x) => x.v);
    }
  }

  const unlinked: Catalog["unlinked"] = [], have = new Set(fks.map((f) => `${f.table}.${f.column}`));
  for (const t of tables.values()) for (const c of t.columns) {
    const m = /^(.+)_(id|uuid|key)$/.exec(snake(c.name));
    if (!m || have.has(`${t.name}.${c.name}`) || (t.key.length === 1 && t.key[0] === c.name)) continue;
    // same schema first; the referenced table must have a one-column key of the same type
    const cands = [...tables.values()].filter((r) => r.key.length === 1 && singular(snake(r.table)) === singular(m[1])
      && r.columns.find((x) => x.name === r.key[0])!.type === c.type).sort((a, b) => Number(b.schema === t.schema) - Number(a.schema === t.schema));
    const ref = cands[0];
    if (!ref) { unlinked.push({ table: t.name, column: c.name, why: "no table with a matching name" }); continue; }
    const [r] = await run(`SELECT count(*)::int AS n, count(*) FILTER (WHERE EXISTS (SELECT 1 FROM ${q(ref.schema)}.${q(ref.table)} r WHERE r.${q(ref.key[0])} = s.v))::int AS hit
      FROM (SELECT DISTINCT v FROM (SELECT ${q(c.name)} AS v FROM ${q(t.schema)}.${q(t.table)} WHERE ${q(c.name)} IS NOT NULL LIMIT ${SAMPLE}) x) s`);
    if (r.n && r.hit / r.n >= 0.99) fks.push({ table: t.name, column: c.name, refTable: ref.name, refColumn: ref.key[0], declared: false, evidence: `guessed from the name, confirmed in the data (${r.hit} of ${r.n} sampled values found)` });
    else unlinked.push({ table: t.name, column: c.name, why: r.n ? `looks like ${ref.name}, but only ${r.hit} of ${r.n} sampled values are found there` : `looks like ${ref.name}, but the column is empty` });
  }
  return { tables: [...tables.values()], fks, unlinked };
}
