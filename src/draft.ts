import { Document, visit, YAMLMap } from "yaml";
import { CATEGORY } from "./connectors/postgres-catalog.js";
import type { Catalog, CatalogTable } from "./connectors/types.js";
import { plural, singular, snake } from "./words.js";

/**
 * Drafts a pack from a catalog. Deterministic: the same database gives the same draft, and no data leaves the machine.
 * Two things are left for a person on purpose: every entry starts as `status: draft`, and every type starts closed.
 */
export type DraftReport = { types: number; links: number; guessed: number; skipped: string[]; hidden: string[]; unlinked: string[]; closed: number };

const SECRET = /(^|_)(password|passwd|pwd|secret|token|api_key|apikey|private_key|hash|salt|otp|pin|ssn|cvv|card_number|iban|account_number|passport|aadhaar|pan_number|tax_id)($|_)/;
const LABEL = ["name", "title", "full_name", "display_name", "subject", "label", "summary", "code", "number", "reference", "sku"];
const CODE = /(^|_)(code|number|no|ref|reference|sku|key|slug|identifier|mrn)$/;
const PROSE = /(^|_)(description|body|text|notes?|summary|comment|content|details|reason|message|bio)$/;
const STAMP = /^(created|updated|modified|added|inserted)_?(at|on|date)?$/;
const DATE_ROLES: [("created" | "completed" | "due" | "start"), RegExp][] = [
  ["created", /^(created|opened|raised|placed|ordered|added|submitted|registered|issued|booked|reported|posted|signed_up|joined|prescribed)(_?(at|on|date|time))?$/],
  ["completed", /^(completed|closed|resolved|finished|delivered|paid|shipped|discharged|returned)(_?(at|on|date|time))?$/],
  ["due", /^(due|deadline|expires|expiry|renewal|renews)(_?(at|on|date|time|by))?$/],
  ["start", /^(start|starts|started|begin|begins|scheduled|appointment|effective)(_?(at|on|date|time|for|from))?$/],
];

export function draftPack(cat: Catalog, o: { name: string; source: string; urlEnv: string }): { yaml: string; report: DraftReport } {
  const report: DraftReport = { types: 0, links: 0, guessed: 0, skipped: [], hidden: [], unlinked: cat.unlinked.map((u) => `${u.table}.${u.column}: ${u.why}`), closed: 0 };
  const fksOf = (t: CatalogTable) => cat.fks.filter((f) => f.table === t.name);
  // a table that only joins two others is a link, not a kind of record
  const isJoin = (t: CatalogTable) => { const f = fksOf(t); return f.length === 2 && (t.key.length === 2 ? t.key.every((k) => f.some((x) => x.column === k)) : t.columns.every((c) => f.some((x) => x.column === c.name) || t.key.includes(c.name) || STAMP.test(snake(c.name)))); };
  const records = cat.tables.filter((t) => t.key.length === 1 && !isJoin(t)), joins = cat.tables.filter(isJoin);
  for (const t of cat.tables) if (!records.includes(t) && !joins.includes(t)) report.skipped.push(`${t.name}: ${t.key.length ? "its key has several columns and it is not a plain join table" : "it has no primary key"}`);

  const count = new Map<string, number>();
  for (const t of records) { const n = singular(snake(t.table)); count.set(n, (count.get(n) ?? 0) + 1); }
  const typeOf = new Map(records.map((t) => { const n = singular(snake(t.table)); return [t.name, count.get(n)! > 1 ? `${snake(t.schema)}.${n}` : n]; }));

  const doc = new Document({ name: o.name, version: 1, sources: { [o.source]: { kind: "postgres", url_env: o.urlEnv } } });
  doc.commentBefore = ` Drafted from the database by \`cgw init\`. Nothing here is served until you certify it.\n For each type: check the description and synonyms, decide \`access\`, then set \`status: certified\`.\n Guide: docs/packs.md`;
  const types = new YAMLMap(), links = new YAMLMap(), tableName = (t: { schema: string; table: string }) => (t.schema === "public" ? t.table : `${t.schema}.${t.table}`);
  const byName = new Map(cat.tables.map((t) => [t.name, t]));

  for (const t of records) {
    const fkCols = new Set(fksOf(t).map((f) => f.column)), props: Record<string, unknown> = {}, nameOf = new Map<string, string>();
    for (const c of t.columns) {
      const p = snake(c.name).replace(/^(\d)/, "n$1");
      if (fkCols.has(c.name) || c.type === "other" || props[p]) continue;
      if (SECRET.test(p)) { report.hidden.push(`${t.name}.${c.name}`); continue; }
      if (c.name === t.key[0] && (c.dbType === "uuid" || (p === "id" && t.columns.length > 1))) continue; // a row number says nothing to a reader
      nameOf.set(c.name, p);
      props[p] = p === c.name && !c.values && !c.comment ? c.type : { type: c.type, ...(p === c.name ? {} : { column: c.name }), ...(c.values ? { values: c.values } : {}), ...(c.comment ? { description: c.comment } : {}) };
    }
    const cols = t.columns.filter((c) => nameOf.has(c.name)), names = cols.map((c) => nameOf.get(c.name)!);
    if (!names.length) { report.skipped.push(`${t.name}: it has no readable columns`); typeOf.delete(t.name); continue; }
    const label = LABEL.find((l) => names.includes(l)) ?? names.find((n) => /_(name|title)$/.test(n)) ?? (["short", "prose"] as const).map((k) => cols.find((c) => c.type === "text" && !c.values && !CATEGORY.test(snake(c.name)) && PROSE.test(snake(c.name)) === (k === "prose"))).filter((c) => !!c).map((c) => nameOf.get(c.name)!)[0] ?? names[0];
    const dates: Record<string, string> = {};
    for (const [role, re] of DATE_ROLES) { const c = cols.find((x) => (x.type === "date" || x.type === "timestamp") && re.test(snake(x.name))); if (c) dates[role] = nameOf.get(c.name)!; }
    const code = names.filter((n) => CODE.test(n) && n !== label);
    const text = [...new Set([label, ...cols.filter((c) => c.type === "text" && !c.values && (PROSE.test(snake(c.name)) || (c.avgLength ?? 0) > 60)).map((c) => nameOf.get(c.name)!)])];
    const n = typeOf.get(t.name)!;
    const access = doc.createNode("nobody") as any;
    access.comment = " decide: everyone | {sql: \"...:subject...\"} | {inherit: <link>}";
    types.set(doc.createNode(n), doc.createNode({ status: "draft", description: t.comment ?? `One row of ${tableName(t)}.`, table: tableName(t), key: t.key[0], label, synonyms: [], search: [label, ...code], text, ...(Object.keys(dates).length ? { dates } : {}), access, properties: props }));
    report.types++; report.closed++;
  }

  const used = new Set<string>();
  const unique = (...options: string[]) => { let n = options.find((x) => !used.has(x)) ?? options.at(-1)!; for (let i = 2; used.has(n); i++) n = `${options.at(-1)}_${i}`; used.add(n); return n; };
  const short = (type: string) => type.replace(/^.*\./, "");
  const add = (def: Record<string, unknown>, name: string, evidence: string) => {
    const node = doc.createNode({ status: "draft", ...def }) as YAMLMap;
    const key = doc.createNode(name) as any;
    key.commentBefore = ` ${evidence}`;
    links.set(key, node);
    report.links++;
  };
  for (const t of records) for (const f of fksOf(t)) {
    const from = typeOf.get(t.name), to = typeOf.get(f.refTable), ref = byName.get(f.refTable);
    if (!from || !to || ref?.key[0] !== f.refColumn) continue;
    const role = snake(f.column).replace(/_(id|uuid|key)$/, ""), child = short(from), parent = short(to), same = role === parent;
    const link = unique(`${child}_${role}`, `${snake(t.schema)}_${child}_${role}`), inverse = unique(same ? (child.startsWith(`${parent}_`) ? plural(child) : `${parent}_${plural(child)}`) : `${role}_${plural(child)}`, `${parent}_${role}_${plural(child)}`);
    if (!f.declared) report.guessed++;
    add({ from, to, inverse, via: { table: tableName(t), from: t.key[0], to: f.column } }, link, f.evidence);
  }
  for (const t of joins) {
    const [a, b] = fksOf(t), from = typeOf.get(a.refTable), to = typeOf.get(b.refTable);
    if (!from || !to || byName.get(a.refTable)?.key[0] !== a.refColumn || byName.get(b.refTable)?.key[0] !== b.refColumn) continue;
    if (!a.declared || !b.declared) report.guessed++;
    const role = (f: typeof a) => snake(f.column).replace(/_(id|uuid|key)$/, "");
    const link = unique(`${short(from)}_${plural(role(b))}`, `${short(from)}_${snake(t.table)}`), inverse = unique(`${role(b)}_${plural(short(from))}`, `${snake(t.table)}_${plural(short(from))}`);
    add({ from, to, inverse, via: { table: tableName(t), from: a.column, to: b.column } }, link, `join table ${tableName(t)}; ${a.evidence}`);
  }
  doc.set("types", types); doc.set("links", links);
  visit(doc, { Seq: (_k, n) => { n.flow = true; }, Pair: (_k, n: any) => { if (["via", "dates"].includes(String(n.key?.value ?? n.key))) n.value.flow = true; } });
  return { yaml: doc.toString({ lineWidth: 160, flowCollectionPadding: false }).replace(/^(\s+)description: One row of (.+)\.$/gm, (_m, s, tb) => `${s}description: One row of ${tb}. # say what it means in your business`), report };
}

/** Sets `status: certified` on the named entries (or all), keeping the file's comments and layout. */
export function certify(doc: Document, names: string[] | "all"): string[] {
  const done: string[] = [];
  for (const section of ["types", "links"]) {
    const map = doc.get(section);
    if (!(map instanceof YAMLMap)) continue;
    for (const item of map.items) {
      const name = String((item.key as any)?.value ?? item.key), v = item.value;
      if (!(v instanceof YAMLMap) || !(names === "all" || names.includes(name)) || v.get("status") === "certified") continue;
      v.set("status", "certified");
      done.push(name);
    }
  }
  return done;
}
