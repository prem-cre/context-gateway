import { createHash } from "node:crypto";
import type pg from "pg";
import type { ModuleAdapter, Ref } from "./adapter.js";
import { withTenant } from "./db.js";
import { vectorLiteral, type Embedder } from "./embed.js";
import { ONTOLOGY } from "./ontology.js";

/**
 * Meaning search index over records. The text a person would search by (the properties a type lists under `text`) is read
 * live from the source and embedded; only the vector and a hash of the text are kept. Unchanged text is not re-embedded.
 */
export function recordText(type: string, p: Record<string, unknown>): string {
  const props = ONTOLOGY.types[type]?.text ?? [];
  return (props.length ? props : ["name", "title", "text", "description"]).map((k) => p[k]).filter((v) => v !== undefined && v !== null && v !== "").map(String).join(". ");
}

export async function indexVectors(o: { app: pg.Pool; tenantId: string; adapter: ModuleAdapter; embedder: Embedder; types?: string[]; log?: (s: string) => void }) {
  const types = o.types ?? Object.keys(ONTOLOGY.types).filter((t) => ONTOLOGY.types[t].text?.length), log = o.log ?? (() => {});
  const c = await o.app.connect();
  const ctx = { tenantId: o.tenantId, subject: "indexer", actor: "gateway.indexer", purpose: "index" };
  const stats = { records: 0, embedded: 0, unchanged: 0, removed: 0, empty: 0, ms: 0 };
  const t0 = Date.now();
  try {
    await withTenant(c, o.tenantId, async () => {
      const ids = (await c.query("SELECT id, type, source_id, cluster FROM core.identity WHERE type = ANY($1)", [types])).rows as { id: string; type: string; source_id: string; cluster: string }[];
      const have = new Map(((await c.query("SELECT entity_id, text_hash, embedding_model FROM core.record_vector")).rows as { entity_id: string; text_hash: string; embedding_model: string }[]).map((r) => [r.entity_id, r]));
      stats.records = ids.length;
      const refs: Ref[] = ids.map((r) => ({ type: r.type, id: r.id, sourceId: r.source_id }));
      const read = o.adapter.readMany ? await o.adapter.readMany(ctx, refs, { properties: true }) : new Map(await Promise.all(refs.map(async (r) => [r.id, await o.adapter.read(ctx, r)] as const)));
      const todo: { id: string; type: string; cluster: string; text: string; hash: string }[] = [];
      for (const r of ids) {
        const x = read.get(r.id);
        const text = x?.ok ? recordText(r.type, x.properties ?? {}).slice(0, 2000) : "";
        if (!text) { stats.empty++; continue; }
        const hash = createHash("sha256").update(`${o.embedder.model}\n${text}`).digest("hex").slice(0, 32);
        if (have.get(r.id)?.text_hash === hash) { stats.unchanged++; continue; }
        todo.push({ id: r.id, type: r.type, cluster: r.cluster, text, hash });
      }
      for (let i = 0; i < todo.length; i += 64) {
        const batch = todo.slice(i, i + 64);
        const vecs = await o.embedder.embed(batch.map((b) => b.text), "record");
        for (const [k, b] of batch.entries())
          await c.query(
            `INSERT INTO core.record_vector (tenant_id, entity_id, type, text_hash, embedding, embedding_model, cluster)
             VALUES ($1, $2, $3, $4, $5::vector, $6, $7)
             ON CONFLICT (tenant_id, entity_id) DO UPDATE SET text_hash = EXCLUDED.text_hash, embedding = EXCLUDED.embedding, embedding_model = EXCLUDED.embedding_model, cluster = EXCLUDED.cluster, updated_at = now()`,
            [o.tenantId, b.id, b.type, b.hash, vectorLiteral(vecs[k]), o.embedder.model, b.cluster]);
        stats.embedded += batch.length;
        if ((i / 64) % 5 === 0) log(`embedded ${stats.embedded}/${todo.length}`);
      }
      // records that no longer exist lose their vectors
      const gone = await c.query("DELETE FROM core.record_vector v WHERE NOT EXISTS (SELECT 1 FROM core.identity i WHERE i.id = v.entity_id)");
      stats.removed = gone.rowCount ?? 0;
    });
  } finally { c.release(); }
  stats.ms = Date.now() - t0;
  return stats;
}
