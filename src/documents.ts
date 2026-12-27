import { createHash } from "node:crypto";
import type pg from "pg";
import { vectorLiteral, type Embedder } from "./embed.js";

/**
 * The knowledge tree's write side: a document's text becomes sections (one per page) and passages (about 700
 * characters, split on line and sentence boundaries), each passage embedded for meaning search and indexed for word
 * search. Unchanged documents (same content hash) are left alone; changed ones are replaced.
 */
export type DocInput = {
  sourceId: string;            // stable id in the owning source, e.g. "handbook:refunds.md"
  title: string;
  kind: string;                // policy, contract, manual, ...
  origin: "file" | "record_fields" | "local_file";
  pages: string[];             // text per page (one entry when the source has no pages)
  context?: string;            // a short line naming the document, put at the top of every passage,
                               // so a passage holding only a table still says what the table belongs to
  subjectId?: string | null;   // gateway identity of the record it belongs to ; whoever may open that record may read this
  fileRef?: string | null;
  /** Who may read it when it has no subject record: ["*"] is everyone, empty is nobody. */
  aclGroups?: string[];
  domain?: string; cluster?: string;
};

/** Text of a PDF, page by page. */
export async function pdfPages(bytes: Uint8Array): Promise<string[]> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(bytes);
  const { text } = await extractText(pdf, { mergePages: false });
  return (text as string[]).map((t) => t.replace(/[ \t]+/g, " ").trim());
}

/** Text of a file by its type; null when the type is not one we can read. */
export async function fileText(bytes: Uint8Array, name: string, contentType?: string | null): Promise<string[] | null> {
  const ct = (contentType ?? "").toLowerCase(), n = name.toLowerCase();
  if (ct.includes("pdf") || n.endsWith(".pdf")) return pdfPages(bytes);
  if (ct.startsWith("text/") || /\.(txt|md|csv|json|log)$/.test(n)) return [new TextDecoder().decode(bytes)];
  return null;
}

const PRIVATE = new Set(["email", "phone", "mobile", "pan", "aadhaar", "address", "setting"]);
const label = (k: string) => k.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
/**
 * Fields a module keeps for a generated document (the values it prints into the PDF), as readable lines.
 * Contact and identity numbers are left out: the agent does not need them to answer about the document.
 */
export function renderFields(fields: Record<string, unknown>): string {
  const out: string[] = [];
  const scalar = (v: unknown) => v !== null && v !== undefined && v !== "" && typeof v !== "object";
  const line = (o: Record<string, unknown>) => Object.entries(o).filter(([k, v]) => !PRIVATE.has(k) && scalar(v)).map(([k, v]) => `${label(k)}: ${v}`).join("; ");
  for (const [k, v] of Object.entries(fields)) {
    if (PRIVATE.has(k) || v === null || v === undefined) continue;
    if (Array.isArray(v)) {
      const rows = v.filter((x) => x && typeof x === "object").map((x) => line(x as Record<string, unknown>)).filter(Boolean);
      if (rows.length) out.push(`${label(k)}:\n${rows.map((r, i) => `  ${i + 1}. ${r}`).join("\n")}`);
    } else if (typeof v === "object") {
      const l = line(v as Record<string, unknown>);
      if (l) out.push(`${label(k)}: ${l}`);
    } else if (scalar(v)) out.push(`${label(k)}: ${v}`);
  }
  return out.join("\n");
}

/** Passages of about `size` characters, cut at line or sentence ends, never mid-word. */
export function chunk(text: string, size = 700): string[] {
  const parts = text.split(/\n+/).flatMap((l) => (l.length > size ? l.split(/(?<=[.;!?])\s+/) : [l])).map((x) => x.trim()).filter(Boolean);
  const out: string[] = [];
  let cur = "";
  for (const p of parts) {
    if (cur && cur.length + p.length + 1 > size) { out.push(cur); cur = ""; }
    if (p.length > size) { for (let i = 0; i < p.length; i += size) out.push(p.slice(i, i + size)); continue; }
    cur = cur ? `${cur}\n${p}` : p;
  }
  if (cur) out.push(cur);
  return out;
}

/** Stores one document (replacing an older version with different content). Caller has set the tenant. */
export async function storeDocument(c: pg.PoolClient, tenantId: string, d: DocInput, embedder: Embedder | null): Promise<"stored" | "unchanged" | "empty"> {
  const pages = d.pages.map((p) => p.trim());
  if (!pages.some(Boolean)) return "empty";
  // who it belongs to and who may read it are part of the hash, so a change of access is never skipped as "unchanged"
  const hash = createHash("sha256").update(`${d.title}\n${d.context ?? ""}\n${d.origin}\n${d.subjectId ?? ""}\n${(d.aclGroups ?? []).join(",")}\n${pages.join("\f")}`).digest("hex").slice(0, 32);
  const prev = (await c.query("SELECT id, content_hash FROM core.document WHERE source_id = $1", [d.sourceId])).rows[0];
  if (prev?.content_hash === hash) {
    // same text: keep it, unless a model is running now and some passage lacks its vector (never drop vectors for a run without one)
    if (!embedder) return "unchanged";
    const stale = (await c.query("SELECT count(*)::int AS n FROM core.passage WHERE document_id = $1 AND (embedding IS NULL OR embedding_model IS DISTINCT FROM $2)", [prev.id, embedder.model])).rows[0].n;
    if (!stale) return "unchanged";
  }
  if (prev) await c.query("DELETE FROM core.document WHERE source_id = $1", [d.sourceId]);
  const cluster = d.cluster ?? "default", domain = d.domain ?? "default";
  await c.query("SELECT core.ensure_cluster_partition($1)", [cluster]);
  const doc = (await c.query(
    `INSERT INTO core.document (tenant_id, source_id, title, content_hash, domain, cluster, subject_id, kind, origin, file_ref, acl_groups)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [tenantId, d.sourceId, d.title, hash, domain, cluster, d.subjectId ?? null, d.kind, d.origin, d.fileRef ?? null, d.aclGroups ?? []])).rows[0].id as string;
  let ordinal = 0;
  for (const [pi, page] of pages.entries()) {
    if (!page) continue;
    const section = (await c.query(
      "INSERT INTO core.section (tenant_id, document_id, ordinal, title, page_from, page_to, domain, cluster) VALUES ($1, $2, $3, $4, $5, $5, $6, $7) RETURNING id",
      [tenantId, doc, pi, pages.length > 1 ? `Page ${pi + 1}` : d.title, pi + 1, domain, cluster])).rows[0].id as string;
    const texts = chunk(page, d.origin === "record_fields" ? 1400 : 700).map((t) => (d.context ? `[${d.context}]\n${t}` : t));
    const vecs = embedder ? await embedder.embed(texts.map((t) => `${d.title}\n${t}`), "record") : [];
    for (const [k, t] of texts.entries())
      await c.query(
        `INSERT INTO core.passage (tenant_id, document_id, section_id, ordinal, page, text, embedding, embedding_model, domain, cluster)
         VALUES ($1, $2, $3, $4, $5, $6, $7::vector, $8, $9, $10)`,
        [tenantId, doc, section, ordinal++, pages.length > 1 ? pi + 1 : null, t, vecs[k] ? vectorLiteral(vecs[k]) : null, embedder?.model ?? null, domain, cluster]);
  }
  return "stored";
}
