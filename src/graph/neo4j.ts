import neo4j, { type Driver } from "neo4j-driver";
import type pg from "pg";
import { ONTOLOGY } from "../ontology.js";
import type { GraphOp } from "../sync.js";
import type { Neighbours } from "../walk.js";

/**
 * The graph projection. Postgres (core.identity, core.link) stays the record; this is a copy that can be
 * thrown away and rebuilt. It holds ids, types, clusters and links, never record properties.
 *
 * Community edition has one database, so tenant separation here is a property filter. That is only safe if
 * no query can be written without it: this file is the only place that talks to Neo4j, every method takes
 * the tenant, and relationship names come from the ontology allow-list, never from the caller.
 */
export const GRAPH_URL = process.env.GRAPH_URL ?? "bolt://localhost:5442";
const AUTH = neo4j.auth.basic(process.env.GRAPH_USER ?? "neo4j", process.env.GRAPH_PASSWORD ?? "graph_dev_pw");
const isLink = (l: string) => Object.hasOwn(ONTOLOGY.links, l);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TENANT = UUID;

export type GraphStore = ReturnType<typeof graphStore>;

export function graphStore(driver: Driver = neo4j.driver(GRAPH_URL, AUTH, { disableLosslessIntegers: true })) {
  const session = () => driver.session({ defaultAccessMode: neo4j.session.WRITE });
  const read = () => driver.session({ defaultAccessMode: neo4j.session.READ });
  const needTenant = (t: string) => { if (!TENANT.test(t)) throw new Error("graph: bad tenant id"); };

  return {
    driver,
    async close() { await driver.close(); },

    /**
     * Idempotent. Community edition has no composite node key (Enterprise only), so uniqueness is on id alone.
     * That holds because identity ids are uuidv7, unique across tenants; every query still filters on tenant.
     */
    async ensureSchema() {
      const s = session();
      try {
        await s.run("CREATE CONSTRAINT ident_id IF NOT EXISTS FOR (n:Ident) REQUIRE n.id IS UNIQUE");
        await s.run("CREATE CONSTRAINT meta_tenant IF NOT EXISTS FOR (m:GraphMeta) REQUIRE m.tenant IS UNIQUE");
        await s.run("CREATE INDEX ident_cluster IF NOT EXISTS FOR (n:Ident) ON (n.tenant, n.cluster_key)");
      } finally { await s.close(); }
    },

    /** Replaces one tenant's projection with what Postgres holds now. `c` must already be scoped to that tenant. */
    async project(c: pg.PoolClient, tenant: string, batch = 5000) {
      needTenant(tenant);
      await this.ensureSchema();
      const s = session();
      let nodes = 0, rels = 0;
      try {
        // Version first: if Postgres moves on while this runs, the numbers differ and reads fall back to Postgres.
        const ver = Number((await c.query("SELECT version FROM core.graph_state")).rows[0]?.version ?? 0);
        await s.run("MERGE (m:GraphMeta {tenant: $t}) SET m.version = -1", { t: tenant }); // not trusted while rebuilding
        await clearTenant(s, tenant);
        for (let after = "00000000-0000-0000-0000-000000000000"; ;) {
          const rows = (await c.query(
            "SELECT id, type, source_id, domain, cluster FROM core.identity WHERE id > $1 ORDER BY id LIMIT $2", [after, batch])).rows;
          if (!rows.length) break;
          await s.run(
            "UNWIND $rows AS r MERGE (n:Ident {tenant: $t, id: r.id}) SET n.type = r.type, n.source_id = r.source_id, n.cluster_key = r.domain + '/' + r.cluster",
            { t: tenant, rows });
          nodes += rows.length; after = rows[rows.length - 1].id;
        }
        for (const link of Object.keys(ONTOLOGY.links)) {
          for (let after = "00000000-0000-0000-0000-000000000000"; ;) {
            const rows = (await c.query(
              "SELECT from_id, to_id FROM core.link WHERE type = $1 AND from_id > $2 ORDER BY from_id, to_id LIMIT $3", [link, after, batch])).rows;
            if (!rows.length) break;
            // Relationship type is a name from the allow-list above, so it is safe to put in the query text.
            await s.run(
              `UNWIND $rows AS r MATCH (a:Ident {tenant: $t, id: r.from_id}), (b:Ident {tenant: $t, id: r.to_id}) MERGE (a)-[:${link}]->(b)`,
              { t: tenant, rows });
            rels += rows.length;
            const last = rows[rows.length - 1].from_id;
            if (last === after) { // a page made only of one from_id: step past it
              const nxt = (await c.query("SELECT min(from_id) AS m FROM core.link WHERE type = $1 AND from_id > $2", [link, after])).rows[0].m;
              if (!nxt) break; after = nxt;
            } else after = last;
          }
        }
        await s.run("MERGE (m:GraphMeta {tenant: $t}) SET m.version = $v", { t: tenant, v: neo4j.int(ver) });
      } finally { await s.close(); }
      return { nodes, rels };
    },

    /** The Postgres version this tenant's projection has applied, or null if it has never been built. */
    async version(tenant: string): Promise<number | null> {
      needTenant(tenant);
      const s = read();
      try {
        const r = await s.run("MATCH (m:GraphMeta {tenant: $t}) RETURN m.version AS v", { t: tenant });
        return r.records.length ? (r.records[0].get("v") as number) : null;
      } finally { await s.close(); }
    },

    /** Applies the ordered changes from one sync, then records the version. Idempotent. */
    async apply(tenant: string, ops: GraphOp[], version: number) {
      needTenant(tenant);
      const s = session();
      try {
        for (let i = 0; i < ops.length; ) {
          const kind = ops[i].op;
          const link = ops[i].op === "rel" || ops[i].op === "relDel" ? (ops[i] as { link: string }).link : "";
          let j = i;
          while (j < ops.length && ops[j].op === kind && (kind === "node" || kind === "nodeDel" || (ops[j] as { link: string }).link === link) && j - i < 5000) j++;
          const run = ops.slice(i, j) as any[];
          if (kind === "node")
            await s.run("UNWIND $rows AS r MERGE (n:Ident {tenant: $t, id: r.id}) SET n.type = r.type, n.source_id = r.sourceId, n.cluster_key = r.domain + '/' + r.cluster", { t: tenant, rows: run });
          else if (kind === "nodeDel")
            await s.run("UNWIND $rows AS r MATCH (n:Ident {tenant: $t, id: r.id}) DETACH DELETE n", { t: tenant, rows: run });
          else {
            if (!isLink(link)) throw new Error("graph: unknown link");
            const q = kind === "rel"
              ? `UNWIND $rows AS r MATCH (a:Ident {tenant: $t, id: r.from}), (b:Ident {tenant: $t, id: r.to}) MERGE (a)-[:${link}]->(b)`
              : `UNWIND $rows AS r MATCH (a:Ident {tenant: $t, id: r.from})-[x:${link}]->(b:Ident {tenant: $t, id: r.to}) DELETE x`;
            await s.run(q, { t: tenant, rows: run });
          }
          i = j;
        }
        await s.run("MERGE (m:GraphMeta {tenant: $t}) SET m.version = $v", { t: tenant, v: neo4j.int(version) });
      } finally { await s.close(); }
    },

    async counts(tenant: string) {
      needTenant(tenant);
      const s = read();
      try {
        const n = await s.run("MATCH (n:Ident {tenant: $t}) RETURN count(n) AS n", { t: tenant });
        const r = await s.run("MATCH (:Ident {tenant: $t})-[r]->(b:Ident {tenant: $t}) RETURN count(r) AS n", { t: tenant });
        return { nodes: n.records[0].get("n") as number, rels: r.records[0].get("n") as number };
      } finally { await s.close(); }
    },

    /** Same contract as the SQL lookup, so the walk cannot tell which one it is using. Both ends must belong to the tenant. */
    neighbours(tenant: string): Neighbours {
      needTenant(tenant);
      return async (link, direction, parentIds, limit, scope) => {
        if (!isLink(link)) throw new Error("graph: unknown link");
        const pattern = direction === "out" ? `(p)-[:${link}]->(n)` : `(p)<-[:${link}]-(n)`;
        const s = read();
        try {
          const res = await s.run(
            `MATCH (p:Ident {tenant: $t}) WHERE p.id IN $ids
             MATCH ${pattern} WHERE n.tenant = $t AND ($scope IS NULL OR n.cluster_key IN $scope)
             RETURN p.id AS parent, n.id AS id, n.type AS type, n.source_id AS source_id
             ORDER BY n.id LIMIT $limit`,
            { t: tenant, ids: parentIds, scope: scope ?? null, limit: neo4j.int(limit) });
          return res.records.map((r) => ({ parent: r.get("parent"), id: r.get("id"), type: r.get("type"), source_id: r.get("source_id") }));
        } finally { await s.close(); }
      };
    },
  };
}

async function clearTenant(s: ReturnType<Driver["session"]>, tenant: string) {
  // Delete in chunks so a large tenant does not build one huge transaction.
  for (;;) {
    const r = await s.run("MATCH (n:Ident {tenant: $t}) WITH n LIMIT 10000 DETACH DELETE n RETURN count(*) AS n", { t: tenant });
    if (!r.records[0].get("n")) break;
  }
}
