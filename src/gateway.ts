import type pg from "pg";
import type { MetricsAdapter, ModuleAdapter, ReadResult, Ref, SearchableAdapter } from "./adapter.js";
import { InvalidRequest, ModuleError } from "./errors.js";
import { appendLedger, type Outcome } from "./ledger.js";
import { ONTOLOGY, ontologyView } from "./ontology.js";
import type { RecordQuery, RecordQueryResult } from "./connectors/types.js";
import { verifyToken, type Claims } from "./token.js";
import type { GraphStore } from "./graph/engine.js";
import { vectorLiteral, type Embedder, type Reranker } from "./embed.js";
import { recordText } from "./vectors.js";
import { checkChain, orientLinks, parseScope, parseSteps, parseWhere, sqlNeighbours, walk, matches, type Ident, type Neighbours, type Node, type WalkResult, type Where } from "./walk.js";
import { gradeRun, parseRun, recall, recordRun, type RecallBody } from "./memory/store.js";
import type { MemoryKind, Outcome as RunOutcome } from "./memory/lessons.js";
import { decide, type Decision } from "./decide/policy.js";
import type { LearnedModel } from "./decide/learn.js";

/**
 * `graph`: read neighbours from the Neo4j projection when it is current; otherwise (or on any error) from Postgres.
 * `memory.tools`: the tools agents are offered; a lesson citing any other tool is withheld. `memory.kindsByActor`:
 * which kinds of memory each agent may use (default all). `memory.disabled`: recall reports "unavailable".
 */
export type MemoryOpts = { tools?: string[]; budgetChars?: number; kindsByActor?: Record<string, MemoryKind[]>; disabled?: boolean };
/** `decide.model`: a learned decision model (used only if it switched itself on in training). */
export type GatewayOpts = { metrics?: MetricsAdapter; maxFanout?: number; graph?: GraphStore; embedder?: Embedder; reranker?: Reranker; memory?: MemoryOpts; decide?: { model?: LearnedModel | null } };

type Fail = { status: "denied"; reason: "not_permitted" } | { status: "unavailable" };
export type Resp<B extends { status: "ok" }> = (B | Fail) & { ledgerSeq: number };

export type RecordBody = { status: "ok"; record: { id: string; type: string; properties: Record<string, unknown> } };
export type TraverseBody = { status: "ok"; results: Node[]; hops: WalkResult["hops"]; withheld: number; truncated: boolean; complete: boolean };
export type OrientBody = {
  status: "ok"; record: { id: string; type: string } | null;
  links: { link: string; direction: "out" | "in"; type: string; count: number }[];
  withheld: number; truncated: boolean; ontology: ReturnType<typeof ontologyView>;
  /** Without an id only: how many records of each type this tenant has, and the records a company-wide question starts from. */
  counts?: Record<string, number>; entryPoints?: { id: string; type: string; properties: Record<string, unknown> }[];
};
export type AggregateBody = {
  status: "ok"; fn: "count" | "sum"; field?: string; total: number; nodes: number;
  groups?: Record<string, number>; withheld: number; truncated: boolean; complete: boolean;
};
export type FindBody = { status: "ok"; matches: { id: string; type: string; properties: Record<string, unknown> }[]; truncated: boolean };
export type PassageHit = { id: string; documentId: string; title: string; kind: string | null; origin: string; page: number | null; text: string; subjectId: string | null; score: number; relevance?: number; via: ("words" | "meaning")[] };
export type DocumentsBody = { status: "ok"; passages: PassageHit[]; reranked: boolean; considered: number; withheld: number };
export type SimilarBody = { status: "ok"; matches: { id: string; type: string; score: number; relevance?: number; properties: Record<string, unknown> }[]; model: string; reranked: boolean; considered: number };
export type ListBody = { status: "ok"; type: string; total: number; results: { id: string; type: string; properties: Record<string, unknown> }[]; groups?: Record<string, number>; notSynced: number; withheld: number; truncated: boolean; complete: boolean };
export type MetricBody = { status: "ok"; metric: { id: string; version: number; value: number; asOf: string } };
export type RunBody = { status: "ok"; run: string; flags: string[] };
export type GradeBody = { status: "ok" };
export type DecideBody = { status: "ok"; decision: Decision };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DENIED: Fail = { status: "denied", reason: "not_permitted" };
const UNAVAILABLE: Fail = { status: "unavailable" };

type Handler<B> = (x: { c: pg.PoolClient; claims: Claims; start: Ident | null; startProps: Record<string, unknown> }) => Promise<{ body: B; detail?: string }>;

export class Gateway {
  constructor(private app: pg.Pool, private adapter: ModuleAdapter, private secret: string, private opts: GatewayOpts = {}) {}
  /** Similarity from which two texts count as related, for the embedding model in use. */
  get relatedAt() { return this.opts.embedder?.relatedAt ?? 0.68; }
  private get fanout() { return this.opts.maxFanout ?? 1000; }

  // ---- module access: any failure becomes ModuleError, which the request path turns into "unavailable" ----
  private async readOne(ctx: Claims, ref: Ref): Promise<ReadResult> {
    try { return await this.adapter.read(ctx, ref); } catch { throw new ModuleError("module"); }
  }
  private async readMany(ctx: Claims, refs: Ref[], properties: boolean): Promise<Map<string, ReadResult>> {
    try {
      if (this.adapter.readMany) return await this.adapter.readMany(ctx, refs, { properties });
      const out = new Map<string, ReadResult>();
      for (const r of refs) out.set(r.id, await this.adapter.read(ctx, r));
      return out;
    } catch { throw new ModuleError("module"); }
  }

  /**
   * The one path every operation takes. Order matters:
   *  1. (caller) token verified: AuthError, nothing touched or logged
   *  2. tenant set for this transaction, so RLS scopes every query
   *  3. the start record is looked up under RLS (other tenants' rows do not exist for us)
   *  4. the owning module is asked whether this person may open it
   *  5. the operation runs
   *  6. ONE ledger row is written in the SAME transaction, then commit
   * If step 6 or the commit fails the whole request fails and nothing is returned. Unknown id, another
   * tenant and a refused person all look identical to the caller; the ledger keeps the true reason.
   */
  private async request<B extends { status: "ok" }>(claims: Claims, operation: string, startId: string | null, handler: Handler<B>): Promise<Resp<B>> {
    const c = await this.app.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [claims.tenantId]);
      const start: Ident & { domain: string; cluster: string } | null = startId !== null && UUID.test(startId)
        ? (await c.query("SELECT id, type, source_id, domain, cluster FROM core.identity WHERE id = $1", [startId])).rows[0] ?? null
        : null;

      let outcome: Outcome = "denied", reason: string | null = "not_found";
      let body: B | Fail = DENIED, invalid: InvalidRequest | null = null;
      if (startId === null || start) {
        try {
          let startProps: Record<string, unknown> = {}, opened = true;
          if (start) {
            const r = await this.readOne(claims, { type: start.type, id: start.id, sourceId: start.source_id });
            if (r.ok) startProps = r.properties; else { opened = false; reason = `module_${r.reason}`; }
          }
          if (opened) {
            const h = await handler({ c, claims, start, startProps });
            body = h.body; outcome = "allowed"; reason = h.detail ?? null;
          }
        } catch (e) {
          if (e instanceof ModuleError) { outcome = "error"; reason = "module_error"; body = UNAVAILABLE; }
          else if (e instanceof InvalidRequest) { outcome = "denied"; reason = `invalid_request:${e.message}`.slice(0, 200); invalid = e; }
          else throw e;
        }
      }
      const seq = await appendLedger(c, claims, operation, start?.id ?? null, outcome, reason, start?.domain ?? "default", start?.cluster ?? "default");
      await c.query("COMMIT");
      if (invalid) throw invalid; // after the commit, so the attempt is on the record
      return { ...body, ledgerSeq: seq } as Resp<B>;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /**
   * Where this request's neighbours come from. The projection is used only when its version equals the one
   * Postgres holds for the tenant, so it can never answer from a stale copy. Any graph error falls back to
   * Postgres for the rest of the request. `engine()` says which one answered, for the ledger.
   */
  private async source(c: pg.PoolClient, tenantId: string): Promise<{ neighbours: Neighbours; engine: () => string }> {
    const sql = sqlNeighbours(c), g = this.opts.graph;
    if (!g) return { neighbours: sql, engine: () => "" };
    let used = "postgres", why = "";
    let graphFn: Neighbours | null = null;
    try {
      const pgv = Number((await c.query("SELECT version FROM core.graph_state")).rows[0]?.version ?? 0);
      const gv = await g.version(tenantId);
      if (gv === null) why = "graph_empty"; else if (gv !== pgv) why = "graph_stale"; else graphFn = g.neighbours(tenantId);
    } catch (e) { why = "graph_error"; if (process.env.GRAPH_DEBUG) console.error("graph version check failed:", e); }
    const neighbours: Neighbours = async (...a) => {
      if (graphFn) {
        try { const r = await graphFn(...a); if (used === "postgres") used = "graph"; return r; }
        catch (e) { graphFn = null; used = "postgres"; why = "graph_error"; if (process.env.GRAPH_DEBUG) console.error("graph neighbours failed:", e); }
      }
      return sql(...a);
    };
    return { neighbours, engine: () => `;engine=${used}${used === "postgres" && why ? `:${why}` : ""}` };
  }

  private auth(token: string) { return verifyToken(token, this.secret); }
  private static start(v: unknown): string { if (typeof v !== "string") throw new InvalidRequest("bad_start"); return v; }

  async readRecord(token: string, id: string) {
    const claims = this.auth(token);
    return this.request<RecordBody>(claims, "read_record", id, async ({ start, startProps }) =>
      ({ body: { status: "ok", record: { id: start!.id, type: start!.type, properties: startProps } } }));
  }

  /** Without an id: the ontology, what exists (counts by type) and the entry points. With an id: the record's links and counts. */
  async orient(token: string, id?: string) {
    const claims = this.auth(token);
    return this.request<OrientBody>(claims, "orient", id ?? null, async ({ c, claims, start }) => {
      if (!start) {
        const counts: Record<string, number> = {};
        for (const r of (await c.query("SELECT type, count(*)::int AS n FROM core.identity GROUP BY type ORDER BY type")).rows) counts[r.type] = r.n;
        const roots = (await c.query("SELECT id, type, source_id FROM core.identity WHERE type = ANY($1::text[]) ORDER BY type, source_id LIMIT 20", [ONTOLOGY.roots ?? []])).rows;
        const read = roots.length ? await this.readMany(claims, roots.map((r) => ({ type: r.type, id: r.id, sourceId: r.source_id })), true) : new Map<string, ReadResult>();
        const entryPoints = roots.flatMap((r) => { const x = read.get(r.id); return x?.ok ? [{ id: r.id, type: r.type, properties: x.properties }] : []; });
        return { body: { status: "ok", record: null, links: [], withheld: 0, truncated: false, ontology: ontologyView(), counts, entryPoints }, detail: "overview" };
      }
      const o = await orientLinks(c, (refs, p) => this.readMany(claims, refs, p), start.id, this.fanout);
      return {
        body: { status: "ok", record: { id: start.id, type: start.type }, ...o, ontology: ontologyView() },
        detail: `links=${o.links.length};withheld=${o.withheld};truncated=${o.truncated}`,
      };
    });
  }

  async traverse(token: string, req: { start: unknown; steps: unknown; scope?: unknown }) {
    const claims = this.auth(token);
    const start = Gateway.start(req.start), steps = parseSteps(req.steps), scope = parseScope(req.scope);
    return this.request<TraverseBody>(claims, "traverse", start, async ({ c, claims, start }) => {
      const src = await this.source(c, claims.tenantId);
      const w = await walk(c, (refs, p) => this.readMany(claims, refs, p), start!, steps, this.fanout, scope, src.neighbours);
      return {
        body: { status: "ok", results: w.nodes, hops: w.hops, withheld: w.withheld, truncated: w.truncated, complete: w.withheld === 0 && !w.truncated },
        detail: `steps=${steps.length};nodes=${w.nodes.length};withheld=${w.withheld};truncated=${w.truncated}${scope ? `;scope=${scope.length}` : ""}${src.engine()}`,
      };
    });
  }

  /**
   * Find starting points by text (a name, a code). The module does the matching, since it holds the names;
   * the gateway maps its ids to identities and keeps only what the asker may open.
   */
  async find(token: string, req: { text: unknown; type?: unknown; limit?: unknown; match?: unknown }) {
    const claims = this.auth(token);
    if (typeof req.text !== "string" || !req.text.trim() || req.text.length > 200) throw new InvalidRequest("bad_text");
    if (req.match !== undefined && req.match !== "all" && req.match !== "any") throw new InvalidRequest("bad_match");
    if (req.type !== undefined && (typeof req.type !== "string" || !ONTOLOGY.types[req.type])) throw new InvalidRequest("bad_type");
    // a search of one kind of record may return up to 200; across all kinds, 50
    const limit = Math.min(req.type ? 200 : 50, Math.max(1, Number.isInteger(req.limit) ? (req.limit as number) : 10));
    return this.request<FindBody>(claims, "find", null, async ({ c, claims }) => {
      const search = (this.adapter as Partial<SearchableAdapter>).search;
      if (!search) throw new InvalidRequest("search_not_supported");
      const hits = await search.call(this.adapter, claims, { text: req.text as string, type: req.type as string | undefined, limit: limit + 1, mode: req.match === "all" ? "all" : "auto" });
      const truncated = hits.length > limit;
      const rows = hits.length
        ? (await c.query(
            `SELECT i.id, i.type, i.source_id FROM core.identity i
               JOIN unnest($1::text[], $2::text[]) AS k(t, s) ON i.type = k.t AND i.source_id = k.s`,
            [hits.map((h) => h.type), hits.map((h) => h.sourceId)])).rows
        : [];
      const read = rows.length ? await this.readMany(claims, rows.slice(0, limit).map((r) => ({ type: r.type, id: r.id, sourceId: r.source_id })), true) : new Map<string, ReadResult>();
      const matches = rows.slice(0, limit).flatMap((r) => { const x = read.get(r.id); return x?.ok ? [{ id: r.id, type: r.type, properties: x.properties }] : []; });
      return { body: { status: "ok", matches, truncated }, detail: `find;matches=${matches.length}` };
    });
  }

  /**
   * Records closest in meaning to the text (cosine similarity over core.record_vector), best first, each read live
   * from its module so only what the asker may open is returned. `min` drops weak matches (0 to 1).
   * With a re-ranker, a wider set of candidates is scored question-and-text together and only those above its
   * threshold are kept, best first (`relevance`); vector similarity alone cannot tell relevant from unrelated.
   * Unavailable when no embedding model is configured.
   */
  async similar(token: string, req: { text: unknown; type?: unknown; limit?: unknown; min?: unknown }) {
    const claims = this.auth(token);
    if (typeof req.text !== "string" || !req.text.trim() || req.text.length > 500) throw new InvalidRequest("bad_text");
    if (req.type !== undefined && (typeof req.type !== "string" || !ONTOLOGY.types[req.type])) throw new InvalidRequest("bad_type");
    const limit = Math.min(100, Math.max(1, Number.isInteger(req.limit) ? (req.limit as number) : 10));
    const min = typeof req.min === "number" && req.min >= 0 && req.min <= 1 ? req.min : 0;
    const embedder = this.opts.embedder;
    if (!embedder) return { status: "unavailable" as const, ledgerSeq: 0 };
    const [vec] = await embedder.embed([req.text as string], "query");
    const rr = this.opts.reranker;
    return this.request<SimilarBody>(claims, "similar", null, async ({ c, claims }) => {
      const rows = (await c.query(
        `SELECT i.id, i.type, i.source_id, 1 - (v.embedding <=> $1::vector) AS score
           FROM core.record_vector v JOIN core.identity i ON i.tenant_id = v.tenant_id AND i.id = v.entity_id
          WHERE ($2::text IS NULL OR v.type = $2) AND v.embedding_model = $4
          ORDER BY v.embedding <=> $1::vector LIMIT $3`,
        [vectorLiteral(vec), req.type ?? null, rr ? Math.max(limit * 3, 60) : limit, embedder.model])).rows as { id: string; type: string; source_id: string; score: number }[];
      const kept = rows.filter((r) => Number(r.score) >= min);
      const read = kept.length ? await this.readMany(claims, kept.map((r) => ({ type: r.type, id: r.id, sourceId: r.source_id })), true) : new Map<string, ReadResult>();
      let matches: SimilarBody["matches"] = kept.flatMap((r) => { const x = read.get(r.id); return x?.ok ? [{ id: r.id, type: r.type, score: Math.round(Number(r.score) * 1000) / 1000, properties: x.properties ?? {} }] : []; });
      if (rr) {
        const rel = await rr.score(req.text as string, matches.map((m) => recordText(m.type, m.properties).slice(0, 1200)));
        matches = matches.map((m, i) => ({ ...m, relevance: Math.round(rel[i] * 100) / 100 })).filter((m) => m.relevance! >= rr.threshold).sort((a, b) => b.relevance! - a.relevance!);
      }
      matches = matches.slice(0, limit);
      return { body: { status: "ok", matches, model: rr ? `${embedder.model} + ${rr.model}` : embedder.model, reranked: !!rr, considered: kept.length }, detail: `similar;matches=${matches.length}` };
    });
  }

  /**
   * Knowledge tree search: passages of documents that answer the text, found by words (full-text) and by meaning
   * (vectors), then re-ranked so only relevant passages are kept, best first. `subject` limits the search to the
   * documents of one record.
   * Access: a document about a record can be read by whoever may open that record, asked live; any other document only
   * when it is open to everyone. Passages found but not readable are dropped and counted in `withheld`.
   */
  async searchDocuments(token: string, req: { text: unknown; words?: unknown; subject?: unknown; limit?: unknown }) {
    const claims = this.auth(token);
    if (typeof req.text !== "string" || !req.text.trim() || req.text.length > 500) throw new InvalidRequest("bad_text");
    const words = typeof req.words === "string" && req.words.trim() ? req.words : req.text;
    const subject = typeof req.subject === "string" ? req.subject : null;
    const limit = Math.min(30, Math.max(1, Number.isInteger(req.limit) ? (req.limit as number) : 8));
    const embedder = this.opts.embedder, rr = this.opts.reranker;
    const vec = embedder ? (await embedder.embed([req.text as string], "query"))[0] : null;
    return this.request<DocumentsBody>(claims, "search_documents", null, async ({ c, claims }) => {
      const cols = `p.id, p.document_id, p.page, p.text, d.title, d.kind, d.origin, d.subject_id, d.acl_groups`;
      const byWords = (await c.query(
        `SELECT ${cols}, ts_rank(p.tsv, q) AS score FROM core.passage p JOIN core.document d ON d.tenant_id = p.tenant_id AND d.id = p.document_id,
                websearch_to_tsquery('simple', $1) q
          WHERE (p.tsv @@ q OR p.text ILIKE ANY($3::text[])) AND ($2::uuid IS NULL OR d.subject_id = $2)
          ORDER BY score DESC LIMIT 40`,
        [words, subject, (words as string).split(/\s+/).filter((w) => /\d/.test(w) && w.length > 2).map((w) => `%${w}%`)])).rows;
      const byMeaning = vec ? (await c.query(
        `SELECT ${cols}, 1 - (p.embedding <=> $1::vector) AS score FROM core.passage p JOIN core.document d ON d.tenant_id = p.tenant_id AND d.id = p.document_id
          WHERE p.embedding IS NOT NULL AND p.embedding_model = $3 AND ($2::uuid IS NULL OR d.subject_id = $2)
          ORDER BY p.embedding <=> $1::vector LIMIT 40`, [vectorLiteral(vec), subject, embedder!.model])).rows : [];
      const subjects = [...new Set([...byWords, ...byMeaning].map((r) => r.subject_id).filter(Boolean))];
      const refs = subjects.length ? (await c.query("SELECT id, type, source_id FROM core.identity WHERE id = ANY($1::uuid[])", [subjects])).rows : [];
      const open = refs.length ? await this.readMany(claims, refs.map((r) => ({ type: r.type, id: r.id, sourceId: r.source_id })), false) : new Map<string, ReadResult>();
      const mayRead = (r: any) => (r.subject_id ? open.get(r.subject_id)?.ok === true : (r.acl_groups ?? []).includes("*"));
      const all = new Map<string, PassageHit>(), hidden = new Set<string>();
      for (const [rows, how] of [[byWords, "words"], [byMeaning, "meaning"]] as const)
        for (const r of rows) {
          if (!mayRead(r)) { hidden.add(r.id); continue; }
          const prev = all.get(r.id);
          if (prev) { prev.via.push(how); continue; }
          all.set(r.id, { id: r.id, documentId: r.document_id, title: r.title, kind: r.kind, origin: r.origin, page: r.page, text: r.text, subjectId: r.subject_id, score: Math.round(Number(r.score) * 1000) / 1000, via: [how] });
        }
      let passages = [...all.values()];
      if (rr) {
        const rel = await rr.score(req.text as string, passages.map((x) => `${x.title}\n${x.text}`.slice(0, 1500)));
        passages = passages.map((x, i) => ({ ...x, relevance: Math.round(rel[i] * 100) / 100 })).filter((x) => x.relevance! >= rr.threshold).sort((a, b) => b.relevance! - a.relevance!);
      } else passages = passages.filter((x) => x.via.includes("words") || x.score >= (embedder?.relatedAt ?? 0.68)).sort((a, b) => b.via.length - a.via.length || b.score - a.score);
      // identifiers (an order or contract number: any word with a digit) must match exactly; when some passages
      // contain every identifier asked for, only those are kept
      const codes = (words as string).split(/\s+/).filter((w) => /\d/.test(w) && /[a-z]/i.test(w) && w.length > 2).map((w) => w.toUpperCase());
      const exact = codes.length ? passages.filter((x) => codes.every((k) => x.text.toUpperCase().includes(k))) : [];
      if (exact.length) passages = exact;
      return { body: { status: "ok", passages: passages.slice(0, limit), reranked: !!rr, considered: all.size, withheld: hidden.size }, detail: `search_documents;passages=${Math.min(limit, passages.length)};withheld=${hidden.size}` };
    });
  }

  /**
   * Records of one type that match a filter, without a starting record: "open tickets by priority". The source does the
   * filtering and counting when it can, so totals are exact at any size; `withheld` counts matches the asker may not open.
   */
  async list(token: string, req: { type: unknown; where?: unknown; groupBy?: unknown; orderBy?: unknown; limit?: unknown }) {
    const claims = this.auth(token);
    if (typeof req.type !== "string" || !Object.hasOwn(ONTOLOGY.types, req.type)) throw new InvalidRequest("bad_type");
    const type = req.type, props = ONTOLOGY.types[type].props;
    const known = (k: string) => { if (!props.includes(k)) throw new InvalidRequest(`unknown_property:${k.slice(0, 40)}`); return k; };
    const where: Where = req.where === undefined || req.where === null ? {} : parseWhere(req.where);
    Object.keys(where).forEach(known);
    const groupBy = typeof req.groupBy === "string" ? known(req.groupBy) : undefined;
    const ob = req.orderBy as { prop?: unknown; dir?: unknown } | undefined;
    const orderBy = ob && typeof ob.prop === "string" ? { prop: known(ob.prop), dir: ob.dir === "asc" ? "asc" as const : "desc" as const } : undefined;
    const limit = Math.min(200, Math.max(0, Number.isInteger(req.limit) ? (req.limit as number) : 25));
    return this.request<ListBody>(claims, "list_records", null, async ({ c, claims }) => {
      const src = this.adapter as ModuleAdapter & { canQuery?(t: string): boolean; query?(ctx: Claims, q: RecordQuery): Promise<RecordQueryResult> };
      let total: number, withheld: number, truncated = false, groups: Record<string, number> | undefined, rows: { sourceId: string; properties: Record<string, unknown> }[];
      if (src.query && (src.canQuery?.(type) ?? true)) {
        try { ({ total, withheld, groups, rows } = await src.query(claims, { type, where, groupBy, orderBy, limit })); }
        catch (e) { if (e instanceof InvalidRequest) throw e; throw new ModuleError("module"); }
      } else {
        const ids = (await c.query("SELECT id, type, source_id FROM core.identity WHERE type = $1 ORDER BY id LIMIT $2", [type, this.fanout + 1])).rows;
        if (ids.length > this.fanout) { truncated = true; ids.length = this.fanout; }
        const read = ids.length ? await this.readMany(claims, ids.map((r) => ({ type: r.type, id: r.id, sourceId: r.source_id })), true) : new Map<string, ReadResult>();
        const open = ids.flatMap((r) => { const x = read.get(r.id); return x?.ok ? [{ sourceId: r.source_id as string, properties: x.properties }] : []; });
        const hit = open.filter((r) => matches(r.properties, where));
        withheld = ids.length - open.length; total = hit.length;
        if (groupBy) { groups = {}; for (const r of hit) { const k = String(r.properties[groupBy] ?? "none"); groups[k] = (groups[k] ?? 0) + 1; } }
        if (orderBy) hit.sort((a, b) => { const [x, y] = [a.properties[orderBy.prop], b.properties[orderBy.prop]] as any[]; const d = x == null ? 1 : y == null ? -1 : x < y ? -1 : x > y ? 1 : 0; return x == null || y == null || orderBy.dir === "asc" ? d : -d; });
        rows = hit.slice(0, limit);
      }
      const id = new Map(rows.length ? (await c.query("SELECT id, source_id FROM core.identity WHERE type = $1 AND source_id = ANY($2)", [type, rows.map((r) => r.sourceId)])).rows.map((r) => [r.source_id, r.id]) : []);
      const results = rows.flatMap((r) => (id.has(r.sourceId) ? [{ id: id.get(r.sourceId) as string, type, properties: r.properties }] : []));
      return { body: { status: "ok", type, total, results, ...(groups ? { groups } : {}), notSynced: rows.length - results.length, withheld, truncated, complete: withheld === 0 && !truncated },
        detail: `list=${type};total=${total};withheld=${withheld};truncated=${truncated}` };
    });
  }

  /** Count or sum over what the asker can open. `complete: false` means records were withheld or capped, so totals are partial. */
  async aggregate(token: string, req: { start: unknown; steps: unknown; fn: unknown; field?: unknown; groupBy?: unknown; scope?: unknown }) {
    const claims = this.auth(token);
    const start = Gateway.start(req.start), steps = parseSteps(req.steps), scope = parseScope(req.scope);
    if (req.fn !== "count" && req.fn !== "sum") throw new InvalidRequest("bad_fn");
    const fn = req.fn;
    if (fn === "sum" && typeof req.field !== "string") throw new InvalidRequest("field_required");
    const field = typeof req.field === "string" ? req.field : undefined;
    const groupBy = typeof req.groupBy === "string" ? req.groupBy : undefined;
    return this.request<AggregateBody>(claims, "aggregate", start, async ({ c, claims, start }) => {
      const props = ONTOLOGY.types[checkChain(start!.type, steps).at(-1)!].props;
      for (const k of [field, groupBy]) if (k !== undefined && !props.includes(k)) throw new InvalidRequest(`unknown_property:${k.slice(0, 40)}`);
      const src = await this.source(c, claims.tenantId);
      const w = await walk(c, (refs, p) => this.readMany(claims, refs, p), start!, steps, this.fanout, scope, src.neighbours);
      let total = 0;
      const groups: Record<string, number> = {};
      for (const n of w.nodes) {
        const v = fn === "count" ? 1 : typeof n.properties[field!] === "number" ? (n.properties[field!] as number) : 0;
        total += v;
        if (groupBy) { const k = String(n.properties[groupBy] ?? "null"); groups[k] = (groups[k] ?? 0) + v; }
      }
      return {
        body: {
          status: "ok", fn, field, total, nodes: w.nodes.length, ...(groupBy ? { groups } : {}),
          withheld: w.withheld, truncated: w.truncated, complete: w.withheld === 0 && !w.truncated,
        },
        detail: `fn=${fn};nodes=${w.nodes.length};withheld=${w.withheld};truncated=${w.truncated}${src.engine()}`,
      };
    });
  }

  /**
   * An agent runtime reports a finished run (question, tool calls, answer): it becomes a context-graph episode the memory
   * learner reads later. Only an evaluation harness (actor "eval.*") may say the run was checked against ground truth;
   * an agent cannot grade itself.
   */
  async recordRun(token: string, req: unknown) {
    const claims = this.auth(token);
    const run = parseRun(req);
    if (!claims.actor.startsWith("eval.")) { run.outcome = undefined; run.gradeSource = undefined; }
    else if (run.outcome && !run.gradeSource) run.gradeSource = "eval";
    return this.request<RunBody>(claims, "record_run", null, async ({ c, claims }) => {
      const r = await recordRun(c, claims.tenantId, { subject: claims.subject, actor: claims.actor, purpose: claims.purpose }, run);
      return { body: { status: "ok", run: r.id, flags: r.flags }, detail: `run=${r.id};steps=${run.steps.length}${r.flags.length ? `;flags=${r.flags.join(",")}` : ""}` };
    });
  }

  /** A person says whether the answer to their own question was right. Another person's run looks like no run at all. */
  async gradeRun(token: string, req: { run: unknown; outcome: unknown; feedback?: unknown }) {
    const claims = this.auth(token);
    if (typeof req.run !== "string" || !UUID.test(req.run)) throw new InvalidRequest("bad_run");
    if (req.outcome !== "correct" && req.outcome !== "wrong" && req.outcome !== "partial") throw new InvalidRequest("bad_outcome");
    const runId = req.run, outcome = req.outcome as RunOutcome;
    return this.request<GradeBody>(claims, "grade_run", null, async ({ c, claims }) => {
      const owner = (await c.query("SELECT subject FROM cg.agent_run WHERE episode_id = $1", [runId])).rows[0]?.subject;
      if (owner !== claims.subject) throw new InvalidRequest("unknown_run");
      await gradeRun(c, claims.tenantId, runId, { outcome, source: "person", by: claims.subject, feedback: typeof req.feedback === "string" ? req.feedback.slice(0, 1000) : undefined });
      return { body: { status: "ok" }, detail: `run=${runId};outcome=${outcome}` };
    });
  }

  /**
   * What the gateway has learned that helps with this question: the asker's preferences and the vocabulary their question
   * uses, and lessons from graded runs (which route answers which kind of question, known pitfalls). No model call.
   * Every hint is re-checked against the asker's current rights on the records it cites; the ledger lists the ids used.
   * `about`: records the question is about (from get_context), so lessons about those records rank higher.
   */
  async recall(token: string, req: { text: unknown; about?: unknown; limit?: unknown }) {
    const claims = this.auth(token);
    if (typeof req.text !== "string" || req.text.length > 2000) throw new InvalidRequest("bad_text");
    const text = req.text, m = this.opts.memory ?? {};
    if (m.disabled) return { status: "unavailable" as const, ledgerSeq: 0 };
    const about = Array.isArray(req.about) ? req.about.filter((x): x is string => typeof x === "string" && UUID.test(x)).slice(0, 50) : [];
    const limit = Number.isInteger(req.limit) ? (req.limit as number) : undefined;
    const vector = this.opts.embedder && text.trim() ? (await this.opts.embedder.embed([text], "query"))[0] : null;
    return this.request<RecallBody>(claims, "recall_memory", null, async ({ c, claims }) => {
      const body = await recall(c, (refs, p) => this.readMany(claims, refs, p), { subject: claims.subject, actor: claims.actor }, { text, vector, about, limit },
        { embedder: this.opts.embedder, reranker: this.opts.reranker, tools: m.tools, budgetChars: m.budgetChars, kinds: m.kindsByActor?.[claims.actor] });
      const ids = [...body.profile, ...body.lessons].map((h) => h.id);
      return { body, detail: `recall;profile=${body.profile.length};lessons=${body.lessons.length};withheld=${body.withheld};ids=${ids.join(",")}` };
    });
  }

  /**
   * The decision layer, for agent runtimes: before an agent starts on a message, does it need the company's records at
   * all, which model tier, which tools first, what budget. Rules and a small learned model; no model call. Ledgered,
   * so every routing decision is on the record.
   */
  async decide(token: string, req: { question: unknown }) {
    const claims = this.auth(token);
    if (typeof req.question !== "string" || !req.question.trim() || req.question.length > 2000) throw new InvalidRequest("bad_question");
    const question = req.question;
    return this.request<DecideBody>(claims, "decide", null, async () => {
      const d = decide(question, { model: this.opts.decide?.model ?? null });
      return { body: { status: "ok", decision: d }, detail: `route=${d.route};tier=${d.tier};tools=${d.tools.join("+") || "none"};v=${d.version}` };
    });
  }

  /** A governed metric for a scope record. The number comes from the reporting framework, never from documents. */
  async metric(token: string, req: { id: string; scope: string }) {
    const claims = this.auth(token);
    const def = ONTOLOGY.metrics[req.id];
    if (!def) throw new InvalidRequest("unknown_metric");
    return this.request<MetricBody>(claims, "metric", req.scope, async ({ claims, start }) => {
      if (!this.opts.metrics) throw new ModuleError("no metrics service");
      if (def.on && def.on !== start!.type) throw new InvalidRequest(`metric_is_for:${def.on}`);
      let r: { value: number; asOf: string };
      try { r = await this.opts.metrics.run(claims, req.id, def.version, { type: start!.type, id: start!.id, sourceId: start!.source_id }); }
      catch { throw new ModuleError("metrics"); }
      return { body: { status: "ok", metric: { id: req.id, version: def.version, value: r.value, asOf: r.asOf } }, detail: `metric=${req.id}@${def.version}` };
    });
  }
}
