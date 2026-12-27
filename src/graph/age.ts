import pg from "pg";
import { ONTOLOGY } from "../ontology.js";
import type { GraphOp } from "../sync.js";
import type { Neighbours } from "../walk.js";

/**
 * The graph projection on Apache AGE (a graph extension for PostgreSQL). Same contract as graph/neo4j.ts, so the
 * gateway cannot tell them apart. Postgres (core.identity, core.link) stays the record; this is a copy that can be
 * thrown away and rebuilt. It holds ids, types, clusters and links, never record properties.
 *
 * Isolation: one AGE graph per tenant (t_<uuid hex>), not a property filter. A tenant's query can only see its own
 * graph, so asking tenant A for tenant B's ids returns nothing. Link names come from the ontology allow-list and
 * are the only identifiers ever put into query text; all values go in as one agtype parameter.
 *
 * Where it runs: most managed Postgres services do not offer AGE, so GRAPH_URL
 * points at a separate Postgres that has AGE. Record data never goes there.
 */
export const GRAPH_URL = process.env.GRAPH_URL ?? "postgres://age_owner:age_dev_pw@localhost:5441/graph";
const isLink = (l: string) => Object.hasOwn(ONTOLOGY.links, l);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const needTenant = (t: string) => { if (!UUID.test(t)) throw new Error("graph: bad tenant id"); };
const gname = (t: string) => `t_${t.replace(/-/g, "")}`;
const needLink = (l: string) => { if (!isLink(l)) throw new Error("graph: unknown link"); };
const ZERO = "00000000-0000-0000-0000-000000000000";

export function ageStore(pool: pg.Pool = new pg.Pool({ connectionString: GRAPH_URL, max: 8 })) {
  // An idle connection that drops emits 'error' on the pool; without a listener Node exits. The next query reconnects.
  if (pool.listenerCount("error") === 0) pool.on("error", (e) => console.error("[age] idle connection error:", e.message));
  // Cypher needs AGE loaded and its catalog on the search path: conn() sets that up before use. The plain-SQL
  // neighbour lookup qualifies everything it uses, so it needs no setup.
  const ready = new Set<string>();
  const cy = async (c: pg.PoolClient, g: string, body: string, params: unknown, cols: string[]) => {
    // The Cypher text is built only from constants and allow-listed link names; values travel in $1.
    const as = cols.map((x) => `${x} agtype`).join(", ");
    const r = await c.query(`SELECT * FROM cypher('${g}', $$ ${body} $$, $1) AS (${as})`, [JSON.stringify(params ?? {})]);
    return r.rows.map((row) => Object.fromEntries(cols.map((k) => [k, parse(row[k])])));
  };
  const parse = (v: unknown) => { if (v == null) return null; try { return JSON.parse(String(v)); } catch { return String(v); } };
  const conn = async () => {
    const c = await pool.connect();
    await c.query(`LOAD 'age'; SET search_path = ag_catalog, "$user", public;`);
    return c;
  };

  async function ensureTenant(tenant: string) {
    needTenant(tenant);
    if (ready.has(tenant)) return;
    const c = await conn(), g = gname(tenant);
    try {
      await c.query("CREATE EXTENSION IF NOT EXISTS age");
      await c.query("CREATE TABLE IF NOT EXISTS public.graph_meta (tenant text PRIMARY KEY, version bigint NOT NULL)");
      await build(c, g);
      ready.add(tenant);
    } finally { c.release(); }
  }
  /** Creates the tenant's graph with its vertex label, one edge label per ontology link, and the id index. */
  async function build(c: pg.PoolClient, g: string) {
    const have = (await c.query("SELECT 1 FROM ag_catalog.ag_graph WHERE name = $1", [g])).rowCount;
    if (have) return;
    await c.query("SELECT ag_catalog.create_graph($1)", [g]);
    await c.query("SELECT ag_catalog.create_vlabel($1, 'Ident')", [g]);
    for (const l of Object.keys(ONTOLOGY.links)) await c.query("SELECT ag_catalog.create_elabel($1, $2)", [g, l]);
    await c.query(`CREATE INDEX ON ${g}."Ident" USING gin (properties)`); // used by Cypher {id: ...} lookups
  }
  async function clear(c: pg.PoolClient, g: string) {
    const have = (await c.query("SELECT 1 FROM ag_catalog.ag_graph WHERE name = $1", [g])).rowCount;
    if (have) await c.query("SELECT ag_catalog.drop_graph($1, true)", [g]);
    await build(c, g);
  }
  const setVersion = (c: pg.PoolClient, tenant: string, v: number) =>
    c.query("INSERT INTO public.graph_meta (tenant, version) VALUES ($1, $2) ON CONFLICT (tenant) DO UPDATE SET version = $2", [tenant, v]);

  return {
    pool,
    async close() { await pool.end(); },
    async ensureSchema(tenant: string) { await ensureTenant(tenant); },

    /** Replaces one tenant's projection with what Postgres holds now. `c` must already be scoped to that tenant. */
    async project(c: pg.PoolClient, tenant: string, batch = 5000) {
      await ensureTenant(tenant);
      const g = gname(tenant);
      const ver = Number((await c.query("SELECT version FROM core.graph_state")).rows[0]?.version ?? 0);
      const a = await conn();
      let nodes = 0, rels = 0;
      try {
        await setVersion(a, tenant, -1); // not trusted while rebuilding: reads fall back to Postgres
        await clear(a, g);
        for (let after = ZERO; ;) {
          const rows = (await c.query("SELECT id, type, source_id, domain, cluster FROM core.identity WHERE id > $1 ORDER BY id LIMIT $2", [after, batch])).rows;
          if (!rows.length) break;
          await a.query(
            `INSERT INTO ${g}."Ident"(properties)
             SELECT jsonb_build_object('id', r.id, 'type', r.type, 'source_id', r.source_id, 'cluster_key', r.domain || '/' || r.cluster)::text::ag_catalog.agtype
             FROM jsonb_to_recordset($1::jsonb) AS r(id text, type text, source_id text, domain text, cluster text)`, [JSON.stringify(rows)]);
          nodes += rows.length; after = rows[rows.length - 1].id;
        }
        await a.query(`ANALYZE ${g}."Ident"`);
        // Only while edges load: this btree makes the id join fast, but left in place the planner would use it to walk
        // every node in id order for "ORDER BY n.id LIMIT" and make neighbour lookups slow.
        await a.query(`CREATE INDEX load_id ON ${g}."Ident" USING btree (ag_catalog.agtype_access_operator(properties, '"id"'::ag_catalog.agtype))`);
        for (const link of Object.keys(ONTOLOGY.links)) {
          for (let after = ZERO; ;) {
            const rows = (await c.query("SELECT from_id, to_id FROM core.link WHERE type = $1 AND from_id > $2 ORDER BY from_id, to_id LIMIT $3", [link, after, batch])).rows;
            if (!rows.length) break;
            // Link name is from the allow-list, so it is safe in the identifier position.
            await a.query(
              `INSERT INTO ${g}."${link}"(start_id, end_id, properties)
               SELECT x.id, y.id, '{}'::ag_catalog.agtype
               FROM jsonb_to_recordset($1::jsonb) AS r(from_id text, to_id text)
               JOIN ${g}."Ident" x ON ag_catalog.agtype_access_operator(x.properties, '"id"'::ag_catalog.agtype) = ('"' || r.from_id || '"')::ag_catalog.agtype
               JOIN ${g}."Ident" y ON ag_catalog.agtype_access_operator(y.properties, '"id"'::ag_catalog.agtype) = ('"' || r.to_id || '"')::ag_catalog.agtype`, [JSON.stringify(rows)]);
            rels += rows.length;
            const last = rows[rows.length - 1].from_id;
            if (last === after) { // a page made only of one from_id: step past it
              const nxt = (await c.query("SELECT min(from_id) AS m FROM core.link WHERE type = $1 AND from_id > $2", [link, after])).rows[0].m;
              if (!nxt) break; after = nxt;
            } else after = last;
          }
          await a.query(`ANALYZE ${g}."${link}"`);
        }
        await a.query(`DROP INDEX IF EXISTS ${g}.load_id`);
        await a.query(`ANALYZE ${g}."Ident"`);
        await setVersion(a, tenant, ver);
      } finally { a.release(); }
      return { nodes, rels };
    },

    /** The Postgres version this tenant's projection has applied, or null if it has never been built. */
    async version(tenant: string): Promise<number | null> {
      needTenant(tenant);
      try {
        const r = await pool.query("SELECT version FROM public.graph_meta WHERE tenant = $1", [tenant]);
        return r.rows.length ? Number(r.rows[0].version) : null;
      } catch (e: any) { if (e?.code === "42P01") return null; throw e; } // table not created yet
    },

    /** Applies the ordered changes from one sync, then records the version. Idempotent. */
    async apply(tenant: string, ops: GraphOp[], version: number) {
      await ensureTenant(tenant);
      const g = gname(tenant), c = await conn();
      try {
        for (let i = 0; i < ops.length; ) {
          const kind = ops[i].op;
          const link = kind === "rel" || kind === "relDel" ? (ops[i] as { link: string }).link : "";
          let j = i;
          while (j < ops.length && ops[j].op === kind && (kind === "node" || kind === "nodeDel" || (ops[j] as { link: string }).link === link) && j - i < 2000) j++;
          const run = ops.slice(i, j) as any[];
          if (kind === "node")
            await cy(c, g, `UNWIND $rows AS r MERGE (n:Ident {id: r.id}) SET n.type = r.type, n.source_id = r.sourceId, n.cluster_key = r.domain + '/' + r.cluster RETURN count(n)`, { rows: run }, ["n"]);
          else if (kind === "nodeDel")
            await cy(c, g, `UNWIND $rows AS r MATCH (n:Ident {id: r.id}) DETACH DELETE n RETURN count(*)`, { rows: run }, ["n"]);
          else {
            needLink(link);
            const q = kind === "rel"
              ? `UNWIND $rows AS r MATCH (a:Ident {id: r.from}), (b:Ident {id: r.to}) MERGE (a)-[:${link}]->(b) RETURN count(*)`
              : `UNWIND $rows AS r MATCH (a:Ident {id: r.from})-[x:${link}]->(b:Ident {id: r.to}) DELETE x RETURN count(*)`;
            await cy(c, g, q, { rows: run }, ["n"]);
          }
          i = j;
        }
        await setVersion(c, tenant, version);
      } finally { c.release(); }
    },

    async counts(tenant: string) {
      await ensureTenant(tenant);
      const g = gname(tenant), c = await conn();
      try {
        const n = await cy(c, g, "MATCH (n:Ident) RETURN count(n)", {}, ["n"]);
        const r = await cy(c, g, "MATCH (:Ident)-[r]->(:Ident) RETURN count(r)", {}, ["n"]);
        return { nodes: Number(n[0].n), rels: Number(r[0].n) };
      } finally { c.release(); }
    },

    /**
     * Read-only Cypher for the explorer views. `body` must be written by the caller as a constant (never built from
     * user text); values go in `params`. Runs inside this tenant's graph only.
     */
    async query(tenant: string, body: string, params: Record<string, unknown>, cols: string[]) {
      await ensureTenant(tenant);
      const c = await conn();
      try { return await cy(c, gname(tenant), body, params, cols); } finally { c.release(); }
    },

    /**
     * Same contract as the SQL lookup, so the walk cannot tell which one it is using.
     * Reads AGE's own tables with plain SQL, not Cypher: at 1.2 million rows the equivalent Cypher
     * (UNWIND $ids ... MATCH) was planned as a full scan of the edge table and took 51 s against 122 ms here.
     * The graph is still AGE's: same vertex and edge tables Cypher reads and writes.
     */
    neighbours(tenant: string): Neighbours {
      needTenant(tenant);
      const g = gname(tenant);
      return async (link, direction, parentIds, limit, scope) => {
        needLink(link);
        const lim = Math.floor(Number(limit));
        if (!Number.isFinite(lim) || lim < 0) throw new Error("graph: bad limit");
        const [from, to] = direction === "out" ? ["start_id", "end_id"] : ["end_id", "start_id"];
        const r = await pool.query(
          `WITH ps AS (
             SELECT x.id AS gid, i.pid FROM unnest($1::text[]) AS i(pid)
             JOIN LATERAL (SELECT id FROM ${g}."Ident" WHERE properties OPERATOR(ag_catalog.@>) ag_catalog.agtype_build_map('id', i.pid)) x ON true)
           SELECT ps.pid AS parent, v->>'id' AS id, v->>'type' AS type, v->>'source_id' AS source_id
           FROM ps
           JOIN ${g}."${link}" e ON e.${from} OPERATOR(ag_catalog.=) ps.gid
           JOIN ${g}."Ident" n ON n.id OPERATOR(ag_catalog.=) e.${to}
           CROSS JOIN LATERAL (SELECT n.properties::text::jsonb AS v) j
           WHERE $2::text[] IS NULL OR v->>'cluster_key' = ANY($2::text[])
           ORDER BY v->>'id' LIMIT ${lim}`,
          [parentIds, scope ?? null]);
        return r.rows as { parent: string; id: string; type: string; source_id: string }[];
      };
    },
  };
}
