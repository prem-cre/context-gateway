import { createHash } from "node:crypto";

/**
 * The ontology the gateway is serving: record types, the links between them, and governed metrics.
 * It is data, not code. A pack (see pack.ts) is turned into one of these and handed to useOntology() at start-up;
 * everything else in the gateway imports ONTOLOGY and never names a business type itself.
 */
export type TypeDef = {
  module: string;
  props: string[];
  description?: string;
  /** Other words people use for this kind of record. */
  synonyms?: string[];
  /** Property a record is called by. */
  label?: string;
  /** Known values of a property, so "urgent tickets" becomes a filter. */
  values?: Record<string, string[]>;
  numbers?: string[];
  booleans?: string[];
  /** Which property holds each kind of date a question can ask about. */
  dates?: Partial<Record<"created" | "completed" | "due" | "start", string>>;
  /** Properties whose words describe the record (used for meaning search). */
  text?: string[];
};
export type LinkDef = { from: string; to: string; inverse: string; description?: string };
export type MetricDef = { version: number; owner: string; on?: string; description?: string };
export type Ontology = { version: string; types: Record<string, TypeDef>; links: Record<string, LinkDef>; metrics: Record<string, MetricDef>; roots?: string[] };

export const snapshotOf = (o: unknown) => createHash("sha256").update(JSON.stringify(o)).digest("hex");

export let ONTOLOGY: Ontology = { version: "0", types: {}, links: {}, metrics: {} };
/** Hash of the ontology being served, so an answer can be tied to the exact definitions it used. */
export let SNAPSHOT = snapshotOf(ONTOLOGY);

const TYPE_NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?$/, LINK_NAME = /^[a-z][a-z0-9_]{0,59}$/;

/** Every problem at once, so an ontology can be fixed in one pass. Link names reach graph queries, so their form is strict. */
export function ontologyProblems(o: Ontology): string[] {
  const out: string[] = [], seen = new Map<string, string>();
  for (const t of Object.keys(o.types)) if (!TYPE_NAME.test(t)) out.push(`type "${t}": use lower case letters, digits and _`);
  for (const [name, l] of Object.entries(o.links)) {
    for (const n of [name, l.inverse]) {
      if (!LINK_NAME.test(n ?? "")) out.push(`link "${name}": the name "${n}" must be lower case letters, digits and _`);
      if (seen.has(n)) out.push(`link "${name}": the name "${n}" is already used by link "${seen.get(n)}"`);
      seen.set(n, name);
    }
    for (const end of ["from", "to"] as const) if (!o.types[l[end]]) out.push(`link "${name}": unknown type "${l[end]}"`);
  }
  for (const [name, m] of Object.entries(o.metrics)) if (m.on && !o.types[m.on]) out.push(`metric "${name}": unknown type "${m.on}"`);
  return out;
}

/** Makes `o` the ontology this process serves. One process serves one ontology. */
export function useOntology(o: Ontology): void {
  const bad = ontologyProblems(o);
  if (bad.length) throw new Error(`invalid ontology:\n  ${bad.join("\n  ")}`);
  ONTOLOGY = o;
  SNAPSHOT = snapshotOf(o);
}

export type ResolvedStep = { link: string; direction: "out" | "in"; from: string; to: string };

/** `from`/`to` are the node types before and after the step, whichever way it is followed. */
export function resolveStep(name: string): ResolvedStep | undefined {
  const fwd = Object.hasOwn(ONTOLOGY.links, name) ? ONTOLOGY.links[name] : undefined;
  if (fwd) return { link: name, direction: "out", from: fwd.from, to: fwd.to };
  for (const [link, l] of Object.entries(ONTOLOGY.links))
    if (l.inverse === name) return { link, direction: "in", from: l.to, to: l.from };
  return undefined;
}

export const ontologyView = () => ({ version: ONTOLOGY.version, snapshot: SNAPSHOT, types: ONTOLOGY.types, links: ONTOLOGY.links, metrics: ONTOLOGY.metrics });
