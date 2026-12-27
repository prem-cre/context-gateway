import type pg from "pg";
import type { Embedder } from "./embed.js";

export type Routed = { domain: string; cluster: string; score: number; why: "anchor" | "bridge" | "summary" };
export const scopeKey = (r: { domain: string; cluster: string }) => `${r.domain}/${r.cluster}`;

/**
 * Clusters to search first, from records the question is about: the anchors' own clusters, then the
 * clusters they are linked into ("bridges"). Internal: cluster names are not returned to callers.
 */
export async function routeByAnchors(c: pg.PoolClient, anchorIds: string[]): Promise<Routed[]> {
  if (!anchorIds.length) return [];
  const own = (await c.query("SELECT DISTINCT domain, cluster FROM core.identity WHERE id = ANY($1::uuid[])", [anchorIds])).rows;
  const near = (await c.query(
    `SELECT DISTINCT i.domain, i.cluster FROM (
        SELECT CASE WHEN from_id = ANY($1::uuid[]) THEN to_id ELSE from_id END AS other, tenant_id
          FROM core.link WHERE from_id = ANY($1::uuid[]) OR to_id = ANY($1::uuid[]) LIMIT 5000) l
      JOIN core.identity i ON i.tenant_id = l.tenant_id AND i.id = l.other`, [anchorIds])).rows;
  const out = new Map<string, Routed>();
  for (const r of own) out.set(scopeKey(r), { domain: r.domain, cluster: r.cluster, score: 1, why: "anchor" });
  for (const r of near) if (!out.has(scopeKey(r))) out.set(scopeKey(r), { domain: r.domain, cluster: r.cluster, score: 0.5, why: "bridge" });
  return [...out.values()].sort((a, b) => b.score - a.score || scopeKey(a).localeCompare(scopeKey(b)));
}

/** Clusters whose latest summary is closest to the question. Only compares summaries made with the same embedding model. */
export async function routeBySummary(c: pg.PoolClient, embedder: Embedder, text: string, k = 5): Promise<Routed[]> {
  const [vec] = await embedder.embed([text]);
  const r = await c.query(
    `SELECT domain, cluster, 1 - (embedding <=> $1::vector) AS score FROM (
        SELECT DISTINCT ON (domain, cluster) domain, cluster, embedding FROM core.cluster_summary
         WHERE embedding_model = $2 ORDER BY domain, cluster, version DESC) s
      ORDER BY embedding <=> $1::vector LIMIT $3`,
    [JSON.stringify(vec), embedder.model, k]);
  return r.rows.map((x) => ({ domain: x.domain, cluster: x.cluster, score: Number(x.score), why: "summary" as const }));
}
