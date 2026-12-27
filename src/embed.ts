// Bring your own embedding model: this interface is all the rest of the code depends on.
// `kind` lets models that embed questions and records differently (bge, e5) do so; others ignore it.
/** `relatedAt`: cosine similarity from which two texts count as related for this model (used when no re-ranker decides). */
export interface Embedder { model: string; dims: number; relatedAt?: number; embed(texts: string[], kind?: "query" | "record"): Promise<number[][]>; }

/** The vector width the database stores (core.passage, core.record_vector). */
export const STORE_DIMS = 1024;

/**
 * Pads a vector to the stored width with zeros. Cosine similarity and inner product are unchanged by zero padding, so a
 * smaller model can use the 1024-wide columns; re-embed after changing models.
 */
export const toStore = (v: number[]) => (v.length >= STORE_DIMS ? v.slice(0, STORE_DIMS) : [...v, ...new Array<number>(STORE_DIMS - v.length).fill(0)]);
export const vectorLiteral = (v: number[]) => `[${toStore(v).map((x) => (Number.isFinite(x) ? x.toFixed(6) : "0")).join(",")}]`;

/** Deterministic bag-of-words stand-in for tests: texts that share words are close. Not for real data. */
export class FakeEmbedder implements Embedder {
  model: string;
  relatedAt = 0.3;
  constructor(public dims = 256) { this.model = `fake-bow-${dims}`; }
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => {
      const v = new Array<number>(this.dims).fill(0);
      for (const w of t.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
        let h = 2166136261;
        for (const ch of w) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
        v[(h >>> 0) % this.dims] += 1;
      }
      const n = Math.hypot(...v) || 1;
      return v.map((x) => x / n);
    });
  }
}

/**
 * A small sentence-embedding model run on this machine (ONNX, CPU): no text leaves the machine and no key is
 * needed. Default: BAAI bge-small-en-v1.5 (384 dimensions, about 35 MB quantised), downloaded once into
 * .models.
 */
export class LocalEmbedder implements Embedder {
  dims = 384;
  relatedAt = 0.68; // the cut-off get_context already uses for bge-small meaning matches without a re-ranker
  private pipe: Promise<(t: string[], o: object) => Promise<{ tolist(): number[][] }>> | null = null;
  constructor(public model = process.env.EMBED_MODEL ?? "Xenova/bge-small-en-v1.5") {}
  private load() {
    this.pipe ??= (async () => {
      const t = await import("@huggingface/transformers");
      const { fileURLToPath } = await import("node:url");
      t.env.cacheDir = fileURLToPath(new URL("../.models/", import.meta.url));
      return (await t.pipeline("feature-extraction", this.model, { dtype: "q8" })) as unknown as (t: string[], o: object) => Promise<{ tolist(): number[][] }>;
    })();
    return this.pipe;
  }
  async embed(texts: string[], kind: "query" | "record" = "record"): Promise<number[][]> {
    if (!texts.length) return [];
    const run = await this.load();
    // bge: a question gets an instruction prefix; records are embedded as they are. CLS pooling, unit length.
    const input = kind === "query" && /bge/i.test(this.model) ? texts.map((x) => `Represent this sentence for searching relevant passages: ${x}`) : texts;
    const out: number[][] = [];
    for (let i = 0; i < input.length; i += 32) out.push(...(await run(input.slice(i, i + 32), { pooling: /bge/i.test(this.model) ? "cls" : "mean", normalize: true })).tolist());
    this.dims = out[0]?.length ?? this.dims;
    return out;
  }
}

/** Scores how well each text answers the question (higher is better); used to keep only relevant meaning matches. */
export interface Reranker { model: string; threshold: number; score(query: string, texts: string[]): Promise<number[]> }

/**
 * A small cross-encoder run on this machine (MS MARCO MiniLM-L6, about 23 MB quantised). It reads the question and
 * each candidate together, so unlike vector similarity its scores separate relevant from unrelated. In our tests
 * unrelated pairs score -10.5 to -11.5, loosely related ones -8.3 to -9, and real matches -8 to +5, hence the default cut-off of -8.
 */
export class LocalReranker implements Reranker {
  private m: Promise<{ tok: any; model: any }> | null = null;
  constructor(public model = process.env.RERANK_MODEL ?? "Xenova/ms-marco-MiniLM-L-6-v2", public threshold = Number(process.env.RERANK_MIN ?? -8)) {}
  private load() {
    this.m ??= (async () => {
      const t = await import("@huggingface/transformers");
      const { fileURLToPath } = await import("node:url");
      t.env.cacheDir = fileURLToPath(new URL("../.models/", import.meta.url));
      return { tok: await t.AutoTokenizer.from_pretrained(this.model), model: await t.AutoModelForSequenceClassification.from_pretrained(this.model, { dtype: "q8" }) };
    })();
    return this.m;
  }
  async score(query: string, texts: string[]): Promise<number[]> {
    if (!texts.length) return [];
    const { tok, model } = await this.load();
    const out: number[] = [];
    for (let i = 0; i < texts.length; i += 32) {
      const part = texts.slice(i, i + 32);
      const inputs = await tok(new Array(part.length).fill(query), { text_pair: part, padding: true, truncation: true });
      out.push(...(await model(inputs)).logits.tolist().map((x: number[]) => x[0]));
    }
    return out;
  }
}

/** EMBEDDINGS=local turns on meaning search with the model above. Off by default: nothing is downloaded unless asked for. */
export function openEmbedder(kind = process.env.EMBEDDINGS ?? "off"): Embedder | null {
  if (kind === "local") return new LocalEmbedder();
  if (kind !== "off") throw new Error(`EMBEDDINGS must be off or local, not "${kind}"`);
  return null;
}
