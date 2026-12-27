import type { Gateway } from "./gateway.js";
import { dateFilters, dateLabel, todayIn, type DateFilter } from "./dates.js";
import type { Advice } from "./decide/policy.js";
import { formatHints, meaningNames, type RecallBody } from "./memory/hints.js";
import { ONTOLOGY, type Ontology } from "./ontology.js";
import { matches, type Where } from "./walk.js";
import { human, plural, reEscape } from "./words.js";

/**
 * get_context: one call that answers a plain question with a numbered, cited evidence package.
 *
 * The planner has no list of business words. It reads the question against the ontology being served: type names and
 * synonyms are the nouns, known property values are the filters, link names are the paths. The same code serves a
 * help desk and a clinic. It is deterministic (no model call), and every lookup it makes goes through the gateway's
 * own operations, so each one is permission-checked and in the ledger.
 */
export type Intent = "count" | "list" | "status" | "dependency" | "people" | "approval" | "text" | "overview";
export type Filters = { values?: Record<string, string[]>; flags?: Record<string, boolean>; due?: { min: number; max: number }; dates?: DateFilter[]; overdue?: boolean; open?: boolean };
export type Analysis = {
  text: string; keys: string[]; phrases: string[]; entityText: string; intents: Intent[]; target: string | null; nouns: string[]; filters: Filters;
  /** A property of the target, or another type it is linked to. */
  groupBy: { prop: string } | { type: string } | null;
  superlative: boolean; rank: { type: string; prop: string; dir: "asc" | "desc" } | null; topical: boolean; docs: boolean;
};

// ---- the vocabulary of the ontology being served, built once per ontology ----
type Vocab = { nouns: { type: string; re: RegExp }[]; words: Set<string> };
const vocabs = new WeakMap<Ontology, Vocab>();
export function vocabulary(o: Ontology = ONTOLOGY): Vocab {
  const old = vocabs.get(o);
  if (old) return old;
  const words = new Set<string>(), owner = new Map<string, string>();
  for (const [type, t] of Object.entries(o.types)) for (const s of [human(type), ...(t.synonyms ?? [])]) {
    const w = s.toLowerCase().trim();
    for (const form of [w, plural(w.replace(/ /g, "_")).replace(/_/g, " ")]) if (form && !owner.has(form)) owner.set(form, type);
  }
  for (const f of owner.keys()) for (const w of f.split(" ")) words.add(w);
  const by = Map.groupBy([...owner], ([, type]) => type);
  const nouns = [...by].map(([type, forms]) => ({ type, re: new RegExp(`\\b(?:${forms.map(([f]) => reEscape(f).replace(/ /g, "[ -]")).sort((a, b) => b.length - a.length).join("|")})\\b`, "g") }));
  const v = { nouns, words };
  vocabs.set(o, v);
  return v;
}

const GENERIC = new Set(("due today tomorrow week weekend month coming next within say says said wrote written posted replied told remaining delayed behind schedule late overdue open going doing how many much total count number list show give tell find get summary summarise summarize " +
  "overview update updates status progress detail details info information please also across company organisation organization business whole entire each every per and or with without vs versus compared compare between most least highest lowest top worst best biggest largest smallest fewest maximum " +
  "minimum who whom whose what which where when why is are the of for in on at to a an me my our us do does did has have had can could should would will we they you i it its this that these those there their about from by created raised opened added logged filed placed ordered submitted " +
  "completed finished closed done resolved delivered shipped started start starts starting began begins new since before after until till prior last past previous yesterday ago day days weeks months year related relating regarding concerning topic matter matters subject named called exact exactly " +
  "happening happened people person all any everything anything everyone anyone history timeline was were been being just only currently now still yet already ever recently recent far so not no than more less over under using use used if as assigned assign belongs belong linked connected owns owner responsible " +
  "blocked blocking blocks blocker blockers waiting depends depend decide decided mean means need needs make made want document documents doc docs file files policy policies").split(" "));
const has = (t: string, re: RegExp) => re.test(t);
const INTENTS: [Intent, RegExp][] = [
  ["count", /\b(how many|number of|count|total|how much)\b/],
  ["list", /\b(list|show|which|what are|give me|name|who are|display)\b/],
  ["status", /\b(status|progress|how is|how's|how are|doing|going|health|update on|state of|summar\w+|overview|about)\b/],
  ["dependency", /\b(block\w*|depend\w*|waiting on|waits on|wait(?:ing)? for|prerequisite|predecessor|critical path|unblock\w*|hold(?:s|ing)? up|held up|holds? back|knock-on|downstream|upstream|cascad\w*)\b/],
  ["people", /\b(reports? to|reporting|manager|managed|managing|head of|who owns|owner|owns|responsible|assigned to|workload|org chart|hierarchy|direct reports?|team of|works? for|boss|lead)\b/],
  ["approval", /\b(approv\w*|pending with|sign-?off)\b/],
  ["text", /\b(decid\w*|decision|agreed?|why|notes?|discuss\w*|meetings?|minutes|say|says|said|wrote|written|posted|replied|told|comment\w*|rationale|concern\w*|mention\w*|conversations?|messages?|happened|reason|polic(?:y|ies)|rules?|how do (?:we|i)|allowed)\b/],
  ["overview", /\b(overview|summar\w+|state of the (company|business|organi[sz]ation)|what'?s going on|big picture)\b/],
];

/** Pure: reads the question against the ontology. No database, no model. */
export function analyse(question: string, today: string = todayIn()): Analysis {
  const text = question.trim(), o = ONTOLOGY, vocab = vocabulary(o);
  const { dates, spans } = dateFilters(text, today);
  const undated = (s: string) => spans.reduce((acc, [a, b]) => acc.slice(0, a) + " ".repeat(b - a) + acc.slice(b), s);
  const t = text.toLowerCase().replace(/[–—]/g, "-"), tn = undated(t);
  const keys = [...new Set((text.replace(/[–—]/g, "-").match(/\b[A-Za-z]{1,6}(?:-[A-Za-z0-9]{1,8})*-\d{1,8}\b/g) ?? []).map((k) => k.toUpperCase()))];
  const intents = INTENTS.filter(([, re]) => has(t, re)).map(([i]) => i);

  const found: { at: number; end: number; type: string }[] = [];
  for (const n of vocab.nouns) { n.re.lastIndex = 0; const m = n.re.exec(t); if (m) found.push({ at: m.index, end: m.index + m[0].length, type: n.type }); }
  // "ticket comments" names one kind of record, not two: a longer name wins over one inside it
  const nouns = found.filter((f) => !found.some((g) => g !== f && g.at <= f.at && g.end >= f.end && g.end - g.at > f.end - f.at)).sort((a, b) => a.at - b.at).map((f) => f.type);

  // what the answer is grouped by: "by priority", "per customer", or "which customer has the most tickets"
  const superlative = has(t, /\b(most|least|highest|lowest|top|worst|best|biggest|largest|fewest|maximum|minimum|smallest)\b/);
  const consumed = new Set<string>();
  let target: string | null = nouns[0] ?? null, groupBy: Analysis["groupBy"] = null;
  const by = /\b(?:by|per|each|grouped by|broken down by|split by|for (?:each|every))\s+([a-z][a-z -]*)/.exec(t);
  if (by) {
    const rest = by[1];
    const propIn = (type: string) => o.types[type].props.filter((p) => new RegExp(`^(?:the )?${reEscape(human(p))}\\b`).test(rest)).sort((a, b) => b.length - a.length)[0];
    const typed = vocab.nouns.find((n) => { n.re.lastIndex = 0; return n.re.exec(rest)?.index === 0; })?.type;
    const main = nouns.find((n) => n !== typed) ?? nouns[0];
    const prop = main ? propIn(main) : undefined;
    if (main && prop) { target = main; groupBy = { prop }; human(prop).split(" ").forEach((w) => consumed.add(w)); }
    else if (main && typed && typed !== main) { target = main; groupBy = { type: typed }; }
  } else if (nouns.length >= 2 && superlative && has(t, /^\W*(which|what|who|top|show|list|name)\b/)) { target = nouns[1]; groupBy = { type: nouns[0] }; }
  if (!target && (dates.length || has(t, /\b(due|overdue|deadlines?)\b/))) {
    // "what is due this week?" names no kind of record; if only one kind has a due date, it means that one
    const role = dates[0]?.on ?? "due", c = Object.keys(o.types).filter((x) => o.types[x].dates?.[role]);
    if (c.length === 1) target = c[0];
  }

  const filters: Filters = {}, def = target ? o.types[target] : undefined;
  if (dates.length) filters.dates = dates;
  if (def) {
    for (const [prop, vals] of Object.entries(def.values ?? {})) for (const v of vals) {
      const w = human(v.toLowerCase()).replace(/-/g, " ").trim();
      if (!w || (groupBy && "prop" in groupBy && groupBy.prop === prop)) continue;
      const m = new RegExp(`(\\b(?:not|non|never|excluding|except)[ -](?:yet )?)?\\b${reEscape(w).replace(/ /g, "[ _-]")}\\b`).exec(tn);
      if (!m || m[1]) continue;
      // a value that is also a noun ("order" as a ticket kind) is a filter only right before the target's own noun
      if (vocab.words.has(w) && !vocab.nouns.some((n) => { if (n.type !== target) return false; n.re.lastIndex = 0; return n.re.exec(tn.slice(m.index + m[0].length).trimStart())?.index === 0; })) continue;
      ((filters.values ??= {})[prop] ??= []).push(v);
      w.split(" ").forEach((x) => consumed.add(x));
    }
    for (const p of def.booleans ?? []) {
      const w = human(p).replace(/^(is|has|was) /, ""), m = new RegExp(`(\\b(?:not|non|un)[ -]?)?\\b${reEscape(w)}\\b`).exec(tn);
      if (m) { (filters.flags ??= {})[p] = !m[1]; w.split(" ").forEach((x) => consumed.add(x)); }
    }
  }
  if (has(t, /\b(overdue|past due|behind schedule)\b/)) filters.overdue = true;
  if (has(t, /\b(open|outstanding|unfinished|incomplete|unresolved|remaining)\b/) && !Object.values(filters.values ?? {}).flat().some((v) => /^(open|outstanding)$/i.test(v))) filters.open = true;
  const next = tn.match(/\b(?:in|within|over|during) the (?:next|coming) (\d{1,3}) days?\b|\bnext (\d{1,3}) days?\b|\bwithin (\d{1,3}) days?\b/);
  if (next) filters.due = { min: 0, max: Number(next[1] ?? next[2] ?? next[3]) };
  else if (has(tn, /\b(due|expir\w*|ending|finishing|deadline\w*)\b.*\btomorrow\b/)) filters.due = { min: 1, max: 1 };
  else if (has(tn, /\b(due|expir\w*|ending|finishing|deadline\w*)\b.*\btoday\b/)) filters.due = { min: 0, max: 0 };
  else if (has(tn, /\bnext week\b/)) filters.due = { min: 7, max: 14 };
  else if (has(tn, /\b(this|coming) week\b/)) filters.due = { min: 0, max: 7 };
  else if (has(tn, /\b(this|coming|next) month\b/)) filters.due = { min: 0, max: 30 };

  // "the biggest order", "highest total": sort by a number instead of counting
  let rank: Analysis["rank"] = null;
  const sup = /\b(most|highest|top|biggest|largest|maximum|best|least|lowest|fewest|smallest|minimum|worst)\s+([a-z][a-z -]*)/.exec(t);
  if (sup && target && !(groupBy && "type" in groupBy)) {
    const nums = def?.numbers ?? [], prop = nums.find((p) => sup[2].startsWith(human(p))) ?? (/(biggest|largest|smallest)/.test(sup[1]) ? nums.find((p) => /(total|amount|value|size|price|cost)/.test(p)) : undefined);
    if (prop) { rank = { type: target, prop, dir: /^(least|lowest|fewest|smallest|minimum)$/.test(sup[1]) ? "asc" : "desc" }; human(prop).split(" ").forEach((w) => consumed.add(w)); }
  }

  const drop = (w: string) => GENERIC.has(w) || vocab.words.has(w) || consumed.has(w);
  const entityText = tn.replace(/[^\p{L}\p{N}\-\s.&'@]/gu, " ").split(/\s+/).map((w) => w.replace(/^[-.']+|[-.']+$|'s$/g, "")).filter((w) => (w.length > 1 || /^\d$/.test(w)) && !drop(w) && !keys.some((k) => k.toLowerCase() === w)).join(" ");

  // proper names as written: runs of capitalised words. The opening word of the question is not a name on its own.
  const NOT_NAMES = new Set("i monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december what whats who whom whose how when where which why tell show give list compare get find explain describe summarise summarize please".split(" "));
  const body = undated(text).replace(/^\s*([\p{L}']+)/u, (m, w) => (NOT_NAMES.has(w.toLowerCase()) || drop(w.toLowerCase()) ? " ".repeat(m.length) : m)).replace(/[–—]/g, "-");
  const phrases = [...new Set((body.match(/\p{Lu}[\p{L}\p{N}_'’·.@-]*(?:\s+(?:(?:of|over|the|&|for|in|at|to)\s+)?(?:\p{Lu}[\p{L}\p{N}_'’·.-]*|\d+))*/gu) ?? [])
    .map((p) => p.replace(/['’]s\b/g, "").replace(/[.'’-]+$/g, "").trim())
    .filter((p) => p.length > 1 && !p.toLowerCase().split(/\s+/).every((w) => drop(w) || NOT_NAMES.has(w))))];

  const topical = /\b(about|related to|relating to|regarding|concerning|mention\w*|to do with|on the topic of)\b/.test(t) && !phrases.length && !keys.length;
  const docs = /\b(documents?|attachments?|attached|files?|pdfs?|agreements?|contracts?|forms?|clauses?|terms|polic(?:y|ies)|handbook|guides?|manuals?|procedures?|runbooks?)\b/.test(t);
  return { text, keys, phrases, entityText, intents, target, nouns, filters, groupBy, superlative, rank, topical, docs };
}

/** The filter as conditions on the target's own properties. `ignored` names what the type has no property for. */
export function whereOf(a: Analysis, today: string): { where: Where; label: string; ignored: string[] } {
  const t = a.target ? ONTOLOGY.types[a.target] : undefined, where: Where = {}, words: string[] = [], ignored: string[] = [], f = a.filters;
  if (!t) return { where, label: "", ignored };
  const day = (n: number) => { const x = new Date(`${today}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const after = (d: string) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
  for (const [p, v] of Object.entries(f.values ?? {})) { where[p] = v.length === 1 ? v[0] : { in: v }; words.push(`${human(p)} ${v.join(" or ")}`); }
  for (const [p, v] of Object.entries(f.flags ?? {})) { where[p] = v; words.push(`${v ? "" : "not "}${human(p)}`); }
  for (const d of f.dates ?? []) {
    const p = t.dates?.[d.on];
    if (!p) { ignored.push(`${human(a.target!)} has no "${d.on}" date`); continue; }
    // up to the start of the next day, so a time on the last day still counts
    where[p] = { ...(d.from === "0001-01-01" ? {} : { gte: d.from }), ...(d.to === "9999-12-31" ? {} : { lt: after(d.to) }) };
    words.push(dateLabel(d).replace(/^\w+/, human(p)));
  }
  const overdueFlag = t.booleans?.find((p) => /^(is_)?overdue$/.test(p)), done = t.dates?.completed;
  if (f.overdue && overdueFlag) { where[overdueFlag] = true; words.push("overdue"); }
  else if (f.overdue && t.dates?.due) { where[t.dates.due] = { lt: today }; if (done) where[done] = null; words.push(`overdue (${human(t.dates.due)} before ${today}${done ? `, no ${human(done)} date` : ""})`); }
  else if (f.overdue) ignored.push(`${human(a.target!)} has no due date`);
  if (f.due && !f.overdue && !f.dates?.some((d) => d.on === "due")) {
    if (t.dates?.due) { where[t.dates.due] = { gte: day(f.due.min), lt: day(f.due.max + 1) }; words.push(`due ${day(f.due.min)} to ${day(f.due.max)}`); }
    else ignored.push(`${human(a.target!)} has no due date`);
  }
  if (f.open && done && !(done in where)) { where[done] = null; words.push(`open (no ${human(done)} date)`); }
  else if (f.open && !done) ignored.push(`${human(a.target!)} has nothing that says what "open" means`);
  return { where, label: words.join(", "), ignored };
}

/** Shortest ways along links from one type to another: every path of the smallest length, up to three hops. */
export function pathsBetween(from: string, to: string, o: Ontology = ONTOLOGY): string[][] {
  if (from === to) return Object.entries(o.links).filter(([, l]) => l.from === from && l.to === from).flatMap(([n, l]) => [[n], [l.inverse]]);
  const steps = (type: string) => Object.entries(o.links).flatMap(([n, l]) => [...(l.from === type ? [{ name: n, to: l.to }] : []), ...(l.to === type ? [{ name: l.inverse, to: l.from }] : [])]);
  let level: { path: string[]; at: string; seen: string[] }[] = [{ path: [], at: from, seen: [from] }];
  for (let hop = 0; hop < 3; hop++) {
    level = level.flatMap((x) => steps(x.at).filter((s) => !x.seen.includes(s.to)).map((s) => ({ path: [...x.path, s.name], at: s.to, seen: [...x.seen, s.to] })));
    const hit = level.filter((x) => x.at === to);
    if (hit.length) return hit.map((x) => x.path);
  }
  return [];
}

// ---- evidence ----
type Props = Record<string, unknown>;
type Rec = { id: string; type: string; properties: Props };
const clip = (v: unknown, n = 240) => { const s = String(v).replace(/\s+/g, " ").trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
export const labelOf = (r: { id?: string; type: string; properties: Props }): string => {
  const l = ONTOLOGY.types[r.type]?.label;
  return clip((l ? r.properties[l] : undefined) ?? r.properties.name ?? r.properties.title ?? r.id ?? "unnamed", 90);
};
/** One record as one line. `detail`: the question is about this record, so long text is shown at length. */
export function describe(type: string, p: Props, detail = false): string {
  const label = ONTOLOGY.types[type]?.label;
  const facts = Object.entries(p).filter(([k, v]) => k !== label && v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${human(k)}: ${typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? v.slice(0, 16).replace("T", " ") : clip(typeof v === "object" ? JSON.stringify(v) : v, detail ? 900 : 160)}`);
  return `${human(type)} "${labelOf({ type, properties: p })}"${facts.length ? `: ${facts.join("; ")}` : ""}`;
}

export type ContextPackage = {
  status: "ok"; question: string;
  /** Numbered, readable evidence. Cite the [n] markers when answering. */
  context: string;
  evidence: { ref: number; id: string; type: string; label: string; named?: true }[];
  aggregates: { label: string; total: number; groups?: Record<string, number>; complete: boolean }[];
  routes: { sql: number; graph: number; text: number; meaning: number; documents: number; memory: number };
  memory?: { profile: MemoryHint[]; lessons: MemoryHint[]; withheld: number };
  /** Added by the MCP tool: answer now, or drill down with which tools. */
  advice?: Advice;
  plan: string[];
  coverage: { complete: boolean; withheld: number; truncated: boolean; notes: string[] };
  abstain?: { reason: string; suggestions?: string[] };
};
export type Source = { gateway: Gateway; token: () => string };
export type MemoryHint = { ref: string; id: string; kind: string; statement: string };
const MAX_EVIDENCE = 60, SHOW = 12, GROUPS = 25, CHAIN = 12;

export class ContextRouter {
  constructor(private s: Source) {}

  async get(question: string, opts: { focus?: string; today?: string } = {}): Promise<ContextPackage> {
    const today = opts.today ?? todayIn(), a = analyse(question, today), g = this.s.gateway, tok = () => this.s.token();
    const memory = await this.recallMemory(question, opts.focus);
    const routes = { sql: 0, graph: 0, text: 0, meaning: 0, documents: 0 };
    const plan: string[] = [], notes: string[] = [], findings: string[] = [], aggregates: ContextPackage["aggregates"] = [];
    let withheld = 0, truncated = false, complete = true, answered = false;
    const evidence = new Map<string, { rec: Rec; rank: number; via?: string; line?: string }>(); // rank 0 named, 1 answers, 2 supports
    const add = (rec: Rec, rank: number, via?: string, line?: string) => { const p = evidence.get(rec.id); if (!p || rank < p.rank) evidence.set(rec.id, { rec, rank, via: via ?? p?.via, line }); };
    const flag = (r: { withheld?: number; truncated?: boolean; complete?: boolean }) => { withheld += r.withheld ?? 0; truncated ||= !!r.truncated; if (r.complete === false) complete = false; };
    /** Runs one gateway operation; a failure becomes a note, never a crash and never a silent gap. */
    const call = async <T>(what: string, f: () => Promise<T>): Promise<Extract<T, { status: "ok" }> | null> => {
      try { const r: any = await f(); if (r.status === "ok") return r; if (r.status !== "unavailable" || !/^meaning/.test(what)) { notes.push(`${what}: ${r.status === "denied" ? "not permitted" : r.status}`); complete = false; } return null; }
      catch (e) { notes.push(`${what}: failed (${(e as Error).message.slice(0, 80)})`); complete = false; return null; }
    };
    const name = (r: Rec) => `${human(r.type)} "${labelOf(r)}"`;
    const capped = (label: string, n: number, shown: number) => { if (n > shown) notes.push(`${label}: ${n} found, ${shown} shown`); };

    // 1. the records the question names
    const anchors = new Map<string, Rec>(), missing: string[] = [];
    if (opts.focus) { const r = await call("the record in focus", () => g.readRecord(tok(), opts.focus!)); if (r) anchors.set(r.record.id, r.record); }
    const defined = (memory?.profile ?? []).filter((h) => h.kind === "vocabulary" && h.cue.term && h.cue.means), words = defined.flatMap((h) => meaningNames(h.cue.means!));
    for (const h of defined) plan.push(`this person's vocabulary: "${h.cue.term}" means ${h.cue.means}`);
    // a word the person has defined is looked up by its meaning, so it is not reported as a missing name
    const asked = [...new Set([...a.keys, ...a.phrases])].filter((w) => !defined.some((h) => h.cue.term!.toLowerCase() === w.toLowerCase())), wanted = asked.length ? asked : a.entityText && !a.topical ? [a.entityText] : [];
    for (const [q, hint] of [...wanted.map((w) => [w, false] as const), ...words.map((w) => [w, true] as const)]) {
      routes.sql++;
      const r = await call(`find "${q}"`, () => g.find(tok(), { text: q, limit: 10, match: "all" }));
      if (!r) continue;
      const same = r.matches.filter((m) => labelOf(m).toLowerCase() === q.toLowerCase() || Object.values(m.properties).some((v) => typeof v === "string" && v.toLowerCase() === q.toLowerCase()));
      const pick = same.length ? same : r.matches.slice(0, asked.length ? 3 : 2);
      for (const m of pick.slice(0, 3)) anchors.set(m.id, m);
      if (!r.matches.length && !hint && asked.length) missing.push(q);
      else if (!same.length && r.matches.length > pick.length) notes.push(`"${q}" matches ${r.truncated ? "more than " : ""}${r.matches.length} records; the closest ${pick.length} are used`);
    }
    for (const r of anchors.values()) add(r, 0);
    for (const m of missing) { plan.push(`no record is named "${m}"`); findings.push(`No record named "${m}" was found among the records this person may open.`); }

    // 2. what the question asks for
    const { where, label, ignored } = whereOf(a, today), what = a.target ? `${plural(human(a.target).replace(/ /g, "_")).replace(/_/g, " ")}${label ? ` with ${label}` : ""}` : "";
    for (const i of ignored) { findings.push(`A condition was not applied: ${i}.`); complete = false; }
    const report = (lab: string, total: number, whole: boolean, groups?: Record<string, number>) => aggregates.push({ label: lab, total, ...(groups ? { groups } : {}), complete: whole });
    const named = [...anchors.values()];

    // 2a. chains along a type's own link: what holds up what
    const chainLinks = a.intents.includes("dependency") ? Object.entries(ONTOLOGY.links).filter(([n, l]) => l.from === l.to && /(block|depend|require|precede|wait|parent)/.test(`${n} ${l.inverse}`)) : [];
    for (const r of named) for (const [n, l] of chainLinks.filter(([, l]) => l.from === r.type)) {
      const downstream = /\b(held up|hold(?:s|ing)? up|blocking|is .* blocking|depends? on it|downstream|knock-on|unblock\w*|affected|delay\w*)\b/i.test(a.text) && !/\bwhat(?:'s| is) (?:blocking|holding)\b/i.test(a.text);
      const down = /(blocked_by|depends|requires|waits|parent)/.test(n) ? l.inverse : n, up = down === n ? l.inverse : n, link = downstream ? down : up;
      plan.push(`follow ${link} from ${name(r)} to the end`);
      const seen = new Map<string, Rec>([[r.id, r]]), levels: number[] = [];
      let frontier: Rec[] = [r];
      while (frontier.length && levels.length < CHAIN && seen.size < 1000) {
        const next: Rec[] = [];
        for (let i = 0; i < frontier.length; i += 4)
          for (const w of await Promise.all(frontier.slice(i, i + 4).map((f) => { routes.graph++; return call(`walk ${link}`, () => g.traverse(tok(), { start: f.id, steps: [{ link }] })); })))
            if (w) { flag(w); for (const x of w.results) if (!seen.has(x.id)) { seen.set(x.id, x); next.push(x); } }
        if (next.length) levels.push(next.length);
        frontier = next;
      }
      if (frontier.length) { truncated = true; complete = false; notes.push(`the chain from ${name(r)} is longer than was followed`); }
      const total = seen.size - 1;
      answered = true;
      report(`reached from ${name(r)} along ${human(link)}`, total, !frontier.length);
      findings.push(total ? `${total} ${total === 1 ? "record is" : "records are"} reached from ${name(r)} along "${human(link)}": ${levels[0]} directly${levels.slice(1).map((c, i) => `, ${c} at level ${i + 2}`).join("")}.` : `No records are reached from ${name(r)} along "${human(link)}".`);
      for (const x of [...seen.values()].slice(1, 1 + SHOW)) add(x, 1, `${human(link)}, from ${name(r)}`);
      capped(human(link), total, SHOW);
    }

    // 2b. records of the kind asked for, reached from the ones named
    const goal = a.target;
    let reached = false;
    if (goal && named.length && !answered) for (const r of named) {
      if (r.type === goal && !a.groupBy) continue;
      let paths = pathsBetween(r.type, goal);
      // several links can join the same two types (reporter, assignee): use the ones the question's words point at
      const pointed = paths.filter((p) => p.some((l) => { const d = ONTOLOGY.links[l] ?? Object.values(ONTOLOGY.links).find((x) => x.inverse === l); return `${human(l)} ${d?.description ?? ""}`.toLowerCase().split(/\W+/).some((w) => w.length > 3 && !vocabulary().words.has(w) && a.text.toLowerCase().includes(w.replace(/(ed|er|ee|or|s)$/, ""))); }));
      if (pointed.length) paths = pointed;
      if (!paths.length) { notes.push(`no link joins ${human(r.type)} and ${human(goal)}`); continue; }
      const all = new Map<string, Rec>(), ways: string[] = [];
      let whole = true;
      for (const p of paths.slice(0, 4)) {
        routes.graph++;
        plan.push(`walk ${p.join(" > ")} from ${name(r)}${label ? ` where ${label}` : ""}`);
        const w = await call(`walk ${p.join(" > ")}`, () => g.traverse(tok(), { start: r.id, steps: p.map((link, i) => ({ link, ...(i === p.length - 1 && Object.keys(where).length ? { where } : {}) })) }));
        if (!w) { whole = false; continue; }
        flag(w); whole &&= w.complete; reached = true;
        if (w.results.length) ways.push(p.map(human).join(" > "));
        for (const x of w.results) all.set(x.id, x);
      }
      if (paths.length > 4) notes.push(`${paths.length} ways join ${human(r.type)} and ${human(goal)}; 4 were followed`);
      const list = [...all.values()];
      if (a.rank) { const { prop, dir } = a.rank; list.sort((x, y) => (Number(y.properties[prop] ?? 0) - Number(x.properties[prop] ?? 0)) * (dir === "asc" ? -1 : 1)); }
      const lab = `${what} of ${name(r)}`;
      const prop = a.groupBy && "prop" in a.groupBy ? a.groupBy.prop : null;
      report(lab, list.length, whole, prop ? tally(list, prop) : undefined);
      findings.push(list.length ? `${lab}: ${list.length}${ways.length > 1 ? ` (through ${ways.join("; ")})` : ""}.` : `No ${lab} were found.`);
      for (const x of list.slice(0, SHOW)) add(x, 1, `${ways.length === 1 ? ways[0] : "linked"}, from ${name(r)}`);
      capped(lab, list.length, SHOW);
      answered = true;
    }

    // 2c. records of the kind asked for, across everything this person may open
    if (goal && !answered && !named.length && !missing.length && !a.topical && !(a.entityText && a.intents.includes("text"))) {
      const prop = a.groupBy && "prop" in a.groupBy ? a.groupBy.prop : undefined;
      routes.sql++;
      plan.push(`list ${what}${prop ? ` by ${human(prop)}` : ""}${a.rank ? `, ${a.rank.dir === "asc" ? "lowest" : "highest"} ${human(a.rank.prop)} first` : ""}`);
      const due = ONTOLOGY.types[goal].dates?.due, created = ONTOLOGY.types[goal].dates?.created;
      const orderBy = a.rank ? { prop: a.rank.prop, dir: a.rank.dir } : (a.filters.overdue || a.filters.due) && due ? { prop: due, dir: "asc" } : created ? { prop: created, dir: "desc" } : undefined;
      const r = await call(`list ${what}`, () => g.list(tok(), { type: goal, where, groupBy: prop, orderBy, limit: a.groupBy && "type" in a.groupBy ? 0 : SHOW }));
      if (r) {
        flag(r); answered = true;
        if (r.notSynced) notes.push(`${r.notSynced} matching records are newer than the last sync and are counted but not shown`);
        report(what, r.total, r.complete, r.groups);
        findings.push(r.total ? `${what}: ${r.total}.` : `No ${what} were found.`);
        for (const x of r.results) add(x, 1);
        if (r.results.length) capped(what, r.total, r.results.length);
      }
      if (a.groupBy && "type" in a.groupBy && r?.total) await this.groupByType(a.groupBy.type, goal, where, what, { g, tok, call, plan, notes, findings, aggregates, routes, flag, add });
    }

    // 2d. a question about a named record itself: what it is linked to
    if (named.length && !reached && !chainLinks.some(([, l]) => named.some((n) => n.type === l.from))) for (const r of named.slice(0, 3)) {
      const view = await call(`links of ${name(r)}`, () => g.orient(tok(), r.id));
      if (!view) continue;
      routes.graph++; flag(view);
      if (view.links.length) findings.push(`${name(r)} is linked to: ${view.links.map((l) => `${l.count} via "${human(l.link)}"`).join(", ")}.`);
      plan.push(`links of ${name(r)}`);
      // the few-to-one ends (its customer, its assignee) say more about a record than its long lists
      for (const l of [...view.links].sort((x, y) => x.count - y.count).slice(0, 6)) {
        routes.graph++;
        const w = await call(`walk ${l.link}`, () => g.traverse(tok(), { start: r.id, steps: [{ link: l.link }] }));
        for (const x of w?.results.slice(0, 5) ?? []) add(x, 2, `${human(l.link)}, from ${name(r)}`);
      }
      answered = true;
    }

    // 3. what people wrote: by meaning, by words, and in documents
    const wantText = a.topical || a.docs || a.intents.includes("text") || !answered;
    const terms = [...a.keys, a.entityText].join(" ").trim();
    if (wantText && terms) {
      if (a.topical || !named.length) {
        routes.meaning++;
        const m = await call("meaning search", () => g.similar(tok(), { text: a.text, type: a.topical ? goal ?? undefined : undefined, limit: 8 }));
        const min = this.s.gateway.relatedAt;
        const fits = (x: Rec) => !Object.keys(where).length || (x.type === goal && matches(x.properties, where));
        for (const x of m?.matches.filter((x) => (m.reranked || x.score >= min) && fits(x)) ?? []) { add(x, 1, "related in meaning"); answered = true; }
        routes.text++;
        const f = await call(`find "${terms}"`, () => g.find(tok(), { text: a.entityText || terms, type: goal ?? undefined, limit: 8, match: "all" }));
        for (const x of f?.matches.filter(fits) ?? []) { add(x, 1); answered = true; }
        plan.push(`search records for "${terms}"${label ? ` where ${label}` : ""}`);
      }
      routes.documents++;
      const d = await call("document search", () => g.searchDocuments(tok(), { text: a.text, words: terms.split(/\s+/).join(" or "), limit: 6 }));
      if (d) {
        plan.push(`search documents for "${terms}"`);
        if (d.withheld) { withheld += d.withheld; complete = false; }
        for (const x of d.passages) { add({ id: x.id, type: "document.passage", properties: { title: x.title, text: x.text } }, a.docs || !named.length ? 1 : 2, undefined, `From the document "${x.title}"${x.page ? `, page ${x.page}` : ""}: "${clip(x.text, 900)}"`); answered = true; }
        if (a.docs && !d.passages.length) findings.push("No document passage about this was found among the documents this person may read.");
      }
    }

    // 4. the package
    const rows = [...evidence.values()].sort((x, y) => x.rank - y.rank), shown = rows.slice(0, MAX_EVIDENCE);
    capped("evidence", rows.length, shown.length);
    if (notes.some((n) => /found, \d+ shown/.test(n))) complete = false;
    if (withheld) { complete = false; findings.push(`${withheld} matching record(s) or passage(s) are withheld: this person may not open them. Totals above leave them out.`); }
    const lines = [
      ...findings,
      ...aggregates.filter((x) => x.groups).map((x) => `${x.label}, by group: ${Object.entries(x.groups!).sort((p, q) => q[1] - p[1]).map(([k, n]) => `${k} ${n}`).join("; ")}.${x.complete ? "" : " (partial)"}`),
      ...shown.map((e, i) => `[${i + 1}] ${e.line ?? describe(e.rec.type, e.rec.properties, e.rank === 0)}${e.via ? ` (${e.via})` : ""}`),
    ];
    const hints = memory ? formatHints(memory) : "";
    const view = (h: RecallBody["profile"]) => h.map((x) => ({ ref: x.ref, id: x.id, kind: x.kind, statement: x.statement }));
    const nothing = !shown.length && !aggregates.length;
    let suggestions: string[] | undefined;
    if (nothing) {
      const near = terms ? await call("suggestions", () => g.find(tok(), { text: [...missing, terms].join(" ").slice(0, 200), limit: 5 })) : null;
      suggestions = near?.matches.map((m) => `${human(m.type)} "${labelOf(m)}"`);
      lines.push(`Nothing this person may open matches the question.${suggestions?.length ? ` Closest names: ${suggestions.join(", ")}.` : ""}`);
      complete = false;
    }
    return {
      status: "ok", question: a.text, context: [...lines, ...(hints ? ["", hints] : [])].join("\n"),
      evidence: shown.map((e, i) => ({ ref: i + 1, id: e.rec.id, type: e.rec.type, label: labelOf(e.rec), ...(e.rank === 0 ? { named: true as const } : {}) })),
      aggregates, routes: { ...routes, memory: (memory?.profile.length ?? 0) + (memory?.lessons.length ?? 0) },
      ...(memory && (memory.profile.length || memory.lessons.length || memory.withheld) ? { memory: { profile: view(memory.profile), lessons: view(memory.lessons), withheld: memory.withheld } } : {}),
      plan, coverage: { complete, withheld, truncated, notes }, ...(nothing ? { abstain: { reason: "no_matching_records", suggestions } } : {}),
    };
  }

  /** "Which customer has the most open tickets": counts the target from each group record, along the shortest link. */
  private async groupByType(group: string, target: string, where: Where, what: string, x: {
    g: Gateway; tok: () => string; call: <T>(w: string, f: () => Promise<T>) => Promise<Extract<T, { status: "ok" }> | null>; plan: string[]; notes: string[]; findings: string[];
    aggregates: ContextPackage["aggregates"]; routes: { graph: number }; flag: (r: any) => void; add: (r: Rec, rank: number, via?: string) => void;
  }) {
    const path = pathsBetween(group, target)[0];
    if (!path) { x.notes.push(`no link joins ${human(group)} and ${human(target)}`); return; }
    const heads = await x.call(`list ${human(group)}`, () => x.g.list(x.tok(), { type: group, limit: 200 }));
    if (!heads) return;
    x.plan.push(`count ${what} for each ${human(group)} along ${path.join(" > ")}`);
    const steps = path.map((link, i) => ({ link, ...(i === path.length - 1 && Object.keys(where).length ? { where } : {}) })), counts: { r: Rec; n: number }[] = [];
    let whole = heads.complete && heads.total <= heads.results.length;
    if (heads.total > heads.results.length) x.notes.push(`${human(group)}: ${heads.total} found, ${heads.results.length} shown`);
    for (let i = 0; i < heads.results.length; i += 4)
      for (const [j, w] of (await Promise.all(heads.results.slice(i, i + 4).map((h) => { x.routes.graph++; return x.call(`count for ${labelOf(h)}`, () => x.g.aggregate(x.tok(), { start: h.id, steps, fn: "count" })); }))).entries())
        if (w) { if (!w.complete) whole = false; counts.push({ r: heads.results[i + j], n: w.total }); } else whole = false;
    counts.sort((p, q) => q.n - p.n);
    const label = (r: Rec) => (counts.filter((c) => labelOf(c.r) === labelOf(r)).length > 1 ? `${labelOf(r)} (${r.id.slice(-6)})` : labelOf(r));
    x.aggregates.push({ label: `${what} per ${human(group)}`, total: counts.reduce((s, c) => s + c.n, 0), groups: Object.fromEntries(counts.filter((c) => c.n).slice(0, GROUPS).map((c) => [label(c.r), c.n])), complete: whole });
    if (counts.filter((c) => c.n).length > GROUPS) x.notes.push(`groups: ${counts.filter((c) => c.n).length} found, ${GROUPS} shown`);
    for (const c of counts.filter((c) => c.n).slice(0, 3)) x.add(c.r, 1, `${c.n} ${what}`);
  }

  private async recallMemory(question: string, focus?: string): Promise<RecallBody | null> {
    try {
      const r: any = await this.s.gateway.recall(this.s.token(), { text: question, about: focus ? [focus] : [] });
      return r.status === "ok" ? (r as RecallBody) : null;
    } catch { return null; }
  }
}
const tally = (list: Rec[], prop: string) => { const g: Record<string, number> = {}; for (const r of list) { const k = String(r.properties[prop] ?? "none"); g[k] = (g[k] ?? 0) + 1; } return g; };
