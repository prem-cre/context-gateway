// The gateway never stores a record's properties. It asks the module that owns the record,
// as the person asking; the module is the authority on who may see what.
export type Ctx = { tenantId: string; subject: string; actor: string; purpose: string };
/** id = the gateway's identity id; sourceId = the module's own id for the record. */
export type Ref = { type: string; id: string; sourceId: string };
export type ReadResult =
  | { ok: true; properties: Record<string, unknown> }
  | { ok: false; reason: "forbidden" | "not_found" };

export interface ModuleAdapter {
  /** Throws on failure; the gateway treats a throw as "module unavailable". */
  read(ctx: Ctx, ref: Ref): Promise<ReadResult>;
  /**
   * Batch form, one round trip. Returns an entry per ref the module answered (keyed by ref.id).
   * With properties:false the module only needs to decide access; `properties` may be empty.
   * If a module does not implement it, the gateway falls back to calling read() per record.
   */
  readMany?(ctx: Ctx, refs: Ref[], opts: { properties: boolean }): Promise<Map<string, ReadResult>>;
}

/** What a module can answer when asked "which records match this text?" (names, codes). Returns the module's own ids. */
/** mode "all": every word must match, no loosening. Default ("auto"): all words first, then any word when nothing matches. */
export type SearchQuery = { text: string; type?: string; limit: number; mode?: "all" | "auto" };
export interface SearchableAdapter { search(ctx: Ctx, q: SearchQuery): Promise<{ type: string; sourceId: string }[]>; }

export interface MetricsAdapter {
  run(ctx: Ctx, id: string, version: number, scope: Ref): Promise<{ value: number; asOf: string }>;
}

export type FakeRecord = { tenantId: string; type: string; sourceId: string; properties: Record<string, unknown>; readers: string[] };

/** An in-memory source for tests. Behaves like a real one: checks tenant, type and reader. "*" means everyone. */
export class FakeSource implements ModuleAdapter {
  private index = new Map<string, FakeRecord>();
  constructor(public records: FakeRecord[]) {
    for (const r of records) this.index.set(`${r.tenantId}|${r.type}|${r.sourceId}`, r);
  }
  get(tenantId: string, sourceId: string): FakeRecord {
    const r = this.records.find((x) => x.tenantId === tenantId && x.sourceId === sourceId);
    if (!r) throw new Error(`no fake record ${sourceId}`);
    return r;
  }
  async read(ctx: Ctx, ref: Ref): Promise<ReadResult> {
    const r = this.index.get(`${ctx.tenantId}|${ref.type}|${ref.sourceId}`);
    if (!r) return { ok: false, reason: "not_found" };
    if (!r.readers.includes("*") && !r.readers.includes(ctx.subject)) return { ok: false, reason: "forbidden" };
    return { ok: true, properties: r.properties };
  }
  async search(ctx: Ctx, q: SearchQuery): Promise<{ type: string; sourceId: string }[]> {
    const words = q.text.toLowerCase().split(/\s+/).filter(Boolean);
    return this.records
      .filter((r) => r.tenantId === ctx.tenantId && (!q.type || r.type === q.type) && (r.readers.includes("*") || r.readers.includes(ctx.subject)))
      .filter((r) => { const hay = Object.values(r.properties).filter((v) => typeof v === "string").join(" ").toLowerCase() + " " + r.sourceId.toLowerCase(); return words.every((w) => hay.includes(w)); })
      .slice(0, q.limit).map((r) => ({ type: r.type, sourceId: r.sourceId }));
  }
  async readMany(ctx: Ctx, refs: Ref[], opts: { properties: boolean }): Promise<Map<string, ReadResult>> {
    const out = new Map<string, ReadResult>();
    for (const ref of refs) {
      const r = await this.read(ctx, ref);
      out.set(ref.id, r.ok && !opts.properties ? { ok: true, properties: {} } : r);
    }
    return out;
  }
}

/** Stand-in for the reporting framework's governed metrics. */
export class FakeMetrics implements MetricsAdapter {
  constructor(private values: Record<string, { value: number; asOf: string }>) {}
  async run(_ctx: Ctx, id: string, version: number): Promise<{ value: number; asOf: string }> {
    const v = this.values[`${id}@${version}`];
    if (!v) throw new Error(`metric ${id}@${version} not available`);
    return v;
  }
}
