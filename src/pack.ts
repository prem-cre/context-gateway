import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { ontologyProblems, type Ontology, type TypeDef } from "./ontology.js";

/**
 * A pack is everything the gateway needs to know about one organisation, in one YAML file: which sources there are,
 * what the record types and links are, where each lives, and who may open it. No gateway code changes per company.
 * `cgw init` drafts it from a database; a person edits and certifies it.
 */
export type PropType = "text" | "number" | "boolean" | "date" | "timestamp";
export type PropDef = { type: PropType; column?: string; sql?: string; values?: string[]; description?: string };
/** nobody | everyone | connector (a module source decides by its own rules) | an SQL condition on the row `t` and `:subject` | whoever may open the record at the other end of a link. */
export type Access = "nobody" | "everyone" | "connector" | { sql: string } | { inherit: string };
export type Status = "draft" | "certified";
export type SourceDef = { kind: string; url_env?: string; module?: string };
export type PackType = {
  status: Status; description?: string; source: string; table: string; key: string; where?: string; label?: string; cluster?: string;
  synonyms: string[]; search: string[]; text: string[]; dates: NonNullable<TypeDef["dates"]>; properties: Record<string, PropDef>; access: Access;
};
export type PackLink = { status: Status; description?: string; from: string; to: string; inverse: string; via: { table: string; from: string; to: string; where?: string; source: string } };
export type PackMetric = { description?: string; on: string; sql: string; version: number; owner: string };
export type PackDocs = { name: string; kind: string; access: "nobody" | "everyone"; folder?: string; source?: string; table?: string; id?: string; title?: string; text?: string; subject?: { type: string; column: string } };
export type Pack = { name: string; version: string; description?: string; sources: Record<string, SourceDef>; types: Record<string, PackType>; links: Record<string, PackLink>; metrics: Record<string, PackMetric>; documents: PackDocs[]; dir: string };

export class PackError extends Error {
  constructor(public problems: string[]) { super(`invalid pack:\n  ${problems.join("\n  ")}`); }
}

const PROP_TYPES = new Set(["text", "number", "boolean", "date", "timestamp"]);
const COLUMN = /^[A-Za-z_][A-Za-z0-9_$]*$/, TABLE = /^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)?$/, PROP = /^[a-z][a-z0-9_]*$/;
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);

/** Reads and checks a pack. Throws one PackError listing every problem. */
export function parsePack(text: string, dir = process.cwd()): Pack {
  const problems: string[] = [];
  let raw: any;
  try { raw = parse(text); } catch (e) { throw new PackError([`not valid YAML: ${(e as Error).message}`]); }
  if (!isObj(raw)) throw new PackError(["the file is empty"]);
  const known = new Set(["name", "version", "description", "sources", "types", "links", "metrics", "documents"]);
  for (const k of Object.keys(raw)) if (!known.has(k)) problems.push(`unknown key "${k}"`);
  if (typeof raw.name !== "string" || !raw.name.trim()) problems.push("name is required");

  const sources: Pack["sources"] = {};
  for (const [n, s] of Object.entries(isObj(raw.sources) ? raw.sources : {})) {
    if (!isObj(s) || typeof s.kind !== "string") { problems.push(`source "${n}": kind is required`); continue; }
    if (s.url !== undefined) problems.push(`source "${n}": do not put a connection string in the pack; name an environment variable with url_env`);
    if (s.kind === "module" ? typeof s.module !== "string" : typeof s.url_env !== "string") problems.push(`source "${n}": ${s.kind === "module" ? "module (a file path)" : "url_env"} is required`);
    sources[n] = s as SourceDef;
  }
  const names = Object.keys(sources);
  if (!names.length) problems.push("at least one source is required");
  const sourceOf = (v: unknown, what: string) => {
    if (v === undefined && names.length === 1) return names[0];
    if (typeof v !== "string" || !sources[v]) problems.push(`${what}: source must be one of ${names.join(", ") || "(none defined)"}`);
    return String(v);
  };
  const sqlOnly = (src: string) => sources[src] && sources[src].kind !== "module";
  const statusOf = (v: unknown, what: string): Status => { if (v !== undefined && v !== "draft" && v !== "certified") problems.push(`${what}: status is draft or certified`); return v === "certified" ? "certified" : "draft"; };

  const types: Pack["types"] = {};
  for (const [n, t] of Object.entries(isObj(raw.types) ? raw.types : {})) {
    const at = `type "${n}"`;
    if (!isObj(t)) { problems.push(`${at}: must be a mapping`); continue; }
    const source = sourceOf(t.source, at), sql = sqlOnly(source);
    if (sql && !TABLE.test(String(t.table ?? ""))) problems.push(`${at}: table must be a table name`);
    if (sql && !COLUMN.test(String(t.key ?? ""))) problems.push(`${at}: key must be a column name`);
    if (t.cluster !== undefined && !COLUMN.test(String(t.cluster))) problems.push(`${at}: cluster must be a column name`);
    const properties: Record<string, PropDef> = {};
    for (const [p, d] of Object.entries(isObj(t.properties) ? t.properties : {})) {
      if (!PROP.test(p)) problems.push(`${at}: property "${p}" must be lower case letters, digits and _`);
      const def: any = typeof d === "string" ? { type: d } : isObj(d) ? { ...d } : {};
      def.type ??= "text";
      if (!PROP_TYPES.has(def.type)) problems.push(`${at}: property "${p}" has unknown type "${def.type}"`);
      if (def.sql === undefined) def.column ??= p;
      if (def.column !== undefined && !COLUMN.test(def.column)) problems.push(`${at}: property "${p}": bad column name`);
      if (def.values !== undefined) def.values = strings(def.values);
      properties[p] = def;
    }
    if (!Object.keys(properties).length) problems.push(`${at}: has no properties`);
    const has = (list: string[], what: string) => { for (const p of list) if (!properties[p]) problems.push(`${at}: ${what} names "${p}", which is not a property`); return list; };
    let access: Access = "nobody";
    if (!sql && t.access !== undefined && t.access !== "nobody" && t.access !== "connector") problems.push(`${at}: a type from a module source has access: nobody or connector (the connector then decides)`);
    else if (t.access === "connector" && sql) problems.push(`${at}: access: connector is only for module sources`);
    else if (t.access === undefined || t.access === "nobody" || t.access === "everyone" || t.access === "connector") access = t.access ?? "nobody";
    else if (isObj(t.access) && typeof t.access.sql === "string" && t.access.sql.trim()) access = { sql: t.access.sql };
    else if (isObj(t.access) && typeof t.access.inherit === "string") access = { inherit: t.access.inherit };
    else problems.push(`${at}: access is nobody, everyone, {sql: ...} or {inherit: <link>}`);
    const dates = isObj(t.dates) ? t.dates : {};
    for (const k of Object.keys(dates)) if (!["created", "completed", "due", "start"].includes(k)) problems.push(`${at}: dates has unknown kind "${k}"`);
    has(Object.values(dates).map(String), "dates");
    if (t.label !== undefined) has([String(t.label)], "label");
    types[n] = { status: statusOf(t.status, at), description: t.description, source, table: String(t.table ?? n), key: String(t.key ?? "id"), where: t.where, label: t.label, cluster: t.cluster,
      synonyms: strings(t.synonyms), search: has(strings(t.search ?? t.label), "search"), text: has(strings(t.text), "text"), dates, properties, access };
  }
  if (!Object.keys(types).length) problems.push("no types are defined");

  const links: Pack["links"] = {};
  for (const [n, l] of Object.entries(isObj(raw.links) ? raw.links : {})) {
    const at = `link "${n}"`;
    if (!isObj(l)) { problems.push(`${at}: must be a mapping`); continue; }
    const v = isObj(l.via) ? l.via : {}, source = sourceOf(v.source ?? types[l.from]?.source, at);
    if (sqlOnly(source)) {
      if (!TABLE.test(String(v.table ?? ""))) problems.push(`${at}: via.table must be a table name`);
      for (const k of ["from", "to"]) if (!COLUMN.test(String(v[k] ?? ""))) problems.push(`${at}: via.${k} must be a column name`);
    }
    links[n] = { status: statusOf(l.status, at), description: l.description, from: String(l.from), to: String(l.to), inverse: String(l.inverse ?? ""), via: { table: String(v.table), from: String(v.from), to: String(v.to), where: v.where, source } };
  }

  const metrics: Pack["metrics"] = {};
  for (const [n, m] of Object.entries(isObj(raw.metrics) ? raw.metrics : {})) {
    if (!isObj(m) || typeof m.sql !== "string" || typeof m.on !== "string") { problems.push(`metric "${n}": on (a type) and sql are required`); continue; }
    if (!/:id\b/.test(m.sql)) problems.push(`metric "${n}": sql must use :id, the record it is measured for`);
    metrics[n] = { description: m.description, on: m.on, sql: m.sql, version: Number(m.version ?? 1), owner: String(m.owner ?? "unassigned") };
  }

  const documents: PackDocs[] = [];
  for (const [i, d] of (Array.isArray(raw.documents) ? raw.documents : []).entries()) {
    const at = `documents[${i}]`;
    if (!isObj(d) || typeof d.name !== "string") { problems.push(`${at}: name is required`); continue; }
    if (!d.folder && !d.table) problems.push(`${at}: give a folder, or a table with id, title and text columns`);
    if (d.table) for (const k of ["id", "title", "text"]) if (!COLUMN.test(String(d[k] ?? ""))) problems.push(`${at}: ${k} must be a column name`);
    if (d.table && !TABLE.test(d.table)) problems.push(`${at}: table must be a table name`);
    if (d.subject && (!types[d.subject.type] || !COLUMN.test(String(d.subject.column)))) problems.push(`${at}: subject needs a known type and a column`);
    if (d.access !== undefined && d.access !== "nobody" && d.access !== "everyone") problems.push(`${at}: access is nobody or everyone (a document with a subject also follows that record's access)`);
    documents.push({ ...d, name: d.name, kind: String(d.kind ?? d.name), access: d.access ?? "nobody", source: d.table ? sourceOf(d.source, at) : undefined });
  }

  const pack: Pack = { name: String(raw.name ?? "").trim(), version: String(raw.version ?? "1"), description: raw.description, sources, types, links, metrics, documents, dir };
  problems.push(...ontologyProblems(toOntology(pack, { drafts: true })), ...accessProblems(pack));
  if (problems.length) throw new PackError([...new Set(problems)]);
  return pack;
}

export const loadPack = (file: string): Pack => parsePack(readFileSync(file, "utf8"), dirname(resolve(file)));

/** The table holding the link's key must be the type's own table, so "may open the parent" is one condition on this row. */
export function inheritedVia(p: Pack, type: string, link: string): { parent: string; column: string } | null {
  const l = p.links[link], t = p.types[type];
  if (!l || !t || l.via.table !== t.table || l.via.source !== t.source || l.via.where) return null;
  if (l.from === type && l.via.from === t.key) return { parent: l.to, column: l.via.to };
  if (l.to === type && l.via.to === t.key) return { parent: l.from, column: l.via.from };
  return null;
}
function accessProblems(p: Pack): string[] {
  const out: string[] = [];
  for (const [n, t] of Object.entries(p.types)) {
    const seen = new Set<string>();
    for (let cur = n; ;) {
      const a = p.types[cur]?.access;
      if (!a || typeof a === "string" || !("inherit" in a)) break;
      if (seen.has(cur)) { out.push(`type "${n}": access inherits in a circle`); break; }
      seen.add(cur);
      const via = inheritedVia(p, cur, a.inherit);
      if (!via) { if (cur === n) out.push(`type "${n}": access can only inherit through a link stored in its own table (${t.table}) in the same source; "${a.inherit}" is not one`); break; }
      if (p.types[via.parent]?.source !== t.source) { out.push(`type "${n}": access cannot inherit from another source`); break; }
      cur = via.parent;
    }
  }
  return out;
}

/** The ontology a pack defines. Drafts are left out unless asked for: nothing is served until a person has certified it. */
export function toOntology(p: Pack, o: { drafts?: boolean } = {}): Ontology {
  const live = (s: Status) => o.drafts || s === "certified";
  const types: Ontology["types"] = {};
  for (const [n, t] of Object.entries(p.types)) {
    if (!live(t.status)) continue;
    const of = (k: PropType) => Object.keys(t.properties).filter((x) => t.properties[x].type === k);
    const values = Object.fromEntries(Object.entries(t.properties).filter(([, d]) => d.values?.length).map(([k, d]) => [k, d.values!]));
    types[n] = { module: t.source, props: Object.keys(t.properties), description: t.description, synonyms: t.synonyms, label: t.label, values, numbers: of("number"), booleans: of("boolean"), dates: t.dates, text: t.text };
  }
  const links: Ontology["links"] = {};
  for (const [n, l] of Object.entries(p.links))
    if (live(l.status) && (o.drafts || (types[l.from] && types[l.to]))) links[n] = { from: l.from, to: l.to, inverse: l.inverse, description: l.description };
  const metrics = Object.fromEntries(Object.entries(p.metrics).filter(([, m]) => o.drafts || types[m.on]).map(([n, m]) => [n, { version: m.version, owner: m.owner, on: m.on, description: m.description }]));
  return { version: `${p.name}@${p.version}`, types, links, metrics };
}
