import type pg from "pg";
import type { Embedder } from "./embed.js";

/**
 * What a summariser is allowed to see: types, counts and ids. Never property values, so a summary can be
 * shown to anyone in the tenant. Richer summaries need access-aware inputs and are a later step.
 */
export type ClusterDigest = {
  domain: string; cluster: string; name: string;
  identities: Record<string, number>; links: Record<string, number>;
  samples: { type: string; sourceId: string }[];
};
export interface Summarizer { summarize(d: ClusterDigest): Promise<string>; }

/** Stand-in for the model call (through the AI Gateway). */
export class FakeSummarizer implements Summarizer {
  async summarize(d: ClusterDigest) {
    const parts = Object.entries(d.identities).map(([t, n]) => `${n} ${t}`).join(", ");
    return `${d.domain} ${d.cluster} (${d.name}): ${parts || "empty"}`;
  }
}

const key = (d: string, c: string) => `${d}/${c}`;
const setTenant = (c: pg.PoolClient, t: string) => c.query("SELECT set_config('app.tenant_id', $1, true)", [t]);

/**
 * Writes a new summary version for every cluster whose contents changed since its last summary.
 * Three phases so no database transaction is open while a model is being called.
 */
export async function refreshClusterSummaries(
  app: pg.Pool, tenantId: string, summarizer: Summarizer, embedder: Embedder, opts: { force?: boolean } = {},
): Promise<{ refreshed: string[]; unchanged: string[] }> {
  const todo: { digest: ClusterDigest; fingerprint: string; version: number }[] = [];
  const unchanged: string[] = [];

  const c = await app.connect();
  try {
    await c.query("BEGIN"); await setTenant(c, tenantId);
    for (const cl of (await c.query("SELECT domain, key, name FROM core.cluster ORDER BY domain, key")).rows) {
      const fingerprint = (await c.query("SELECT core.cluster_fingerprint($1, $2) AS fp", [cl.domain, cl.key])).rows[0].fp as string;
      const last = (await c.query("SELECT version, members_hash FROM core.cluster_summary WHERE domain = $1 AND cluster = $2 ORDER BY version DESC LIMIT 1", [cl.domain, cl.key])).rows[0];
      if (!opts.force && last?.members_hash === fingerprint) { unchanged.push(key(cl.domain, cl.key)); continue; }
      const count = async (sql: string) => Object.fromEntries((await c.query(sql, [cl.domain, cl.key])).rows.map((r) => [r.type, Number(r.n)]));
      todo.push({
        fingerprint, version: (last?.version ?? 0) + 1,
        digest: {
          domain: cl.domain, cluster: cl.key, name: cl.name,
          identities: await count("SELECT type, count(*) n FROM core.identity WHERE domain = $1 AND cluster = $2 GROUP BY type"),
          links: await count("SELECT type, count(*) n FROM core.link WHERE domain = $1 AND cluster = $2 GROUP BY type"),
          samples: (await c.query("SELECT type, source_id FROM core.identity WHERE domain = $1 AND cluster = $2 ORDER BY source_id LIMIT 10", [cl.domain, cl.key]))
            .rows.map((r) => ({ type: r.type, sourceId: r.source_id })),
        },
      });
    }
    await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }

  if (!todo.length) return { refreshed: [], unchanged };
  const texts = await Promise.all(todo.map((t) => summarizer.summarize(t.digest)));
  const vectors = await embedder.embed(texts);

  const w = await app.connect();
  try {
    await w.query("BEGIN"); await setTenant(w, tenantId);
    for (const [i, t] of todo.entries())
      await w.query(
        `INSERT INTO core.cluster_summary (tenant_id, domain, cluster, version, summary, members_hash, embedding, embedding_model)
         VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3, $4, $5, $6::vector, $7)`,
        [t.digest.domain, t.digest.cluster, t.version, texts[i], t.fingerprint, JSON.stringify(vectors[i]), embedder.model]);
    await w.query("COMMIT");
  } catch (e) { await w.query("ROLLBACK").catch(() => {}); throw e; } finally { w.release(); }
  return { refreshed: todo.map((t) => key(t.digest.domain, t.digest.cluster)), unchanged };
}
