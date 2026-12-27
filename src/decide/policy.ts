import { normalize } from "../memory/guard.js";
import { featuresOf, vectorOf, type Features } from "./features.js";
import { predict, type LearnedModel } from "./learn.js";

// The decision layer: bounded choices an LLM is often asked to make, made here by rules and a small learned model.
//   decide()  before the agent starts: does the message need records at all, which model tier, which tools, what budget
//   advise()  after get_context: answer now, or drill down with which tools (or escalate to the strong tier)
//   guard()   before each tool call: block repeats, re-asked get_context, and calls past the budget
// Rules first (explainable), the learned model only when it earned it on held-out questions and is confident,
// and the safe default otherwise (get_context, the standard model). No model call is made to decide.

export const RULES_VERSION = "rules-2026-11-29";
export type Tier = "small" | "standard" | "strong";
export type Route = "no_retrieval" | "gateway";
export type Budget = { turns: number; toolCalls: number; contextCalls: number };
export type Decision = {
  version: string; route: Route; tier: Tier; tools: string[]; budget: Budget; confidence: number; score: number; reasons: string[];
  learned?: { task: string; p: number; applied: boolean };
};
export const BUDGETS: Record<Tier, Budget> = {
  small: { turns: 3, toolCalls: 3, contextCalls: 1 },
  standard: { turns: 5, toolCalls: 6, contextCalls: 2 },
  strong: { turns: 8, toolCalls: 10, contextCalls: 2 },
};
const NO_TOOLS: Budget = { turns: 1, toolCalls: 0, contextCalls: 0 };   // one reply (the runtime may retry an empty one)
const TIERS: Tier[] = ["small", "standard", "strong"];

/** How hard the question is: points for each kind of work it needs, with the reason for each. */
function difficulty(f: Features): { score: number; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];
  const add = (w: number, why: string) => { score += w; reasons.push(why); };
  if (f.chain) add(1, "follows a chain of links (what holds up what)");
  if (f.clauses >= 3) add(2, `asks ${f.clauses} things at once`);
  else if (f.clauses === 2 && f.keys + f.names !== 1) add(1, "asks two things");
  if (f.temporal) add(1, "filters by dates");
  if (f.aggregate) add(1, "counts, sums, groups or ranks");
  if (f.docs) add(1, "needs what documents say");
  if (f.textual) add(1, "needs what people wrote or said");
  if (f.synthesis) add(2, "asks for causes, reasons or a judgement");
  if (f.words > 30) add(1, "is long");
  return { score, reasons };
}

export function decide(question: string, o: { model?: LearnedModel | null } = {}): Decision {
  const f = featuresOf(question);
  if (f.smalltalk || f.definition || (f.preference && !/\?\s*$/.test(question.trim()))) {
    const why = f.smalltalk ? "small talk" : f.definition ? "defines a word for this person (the memory learner keeps it)" : "states how this person wants answers (the memory learner keeps it)";
    return { version: RULES_VERSION, route: "no_retrieval", tier: "small", tools: [], budget: NO_TOOLS, confidence: f.smalltalk ? 0.95 : f.definition ? 0.9 : 0.8, score: 0, reasons: [why] };
  }
  const { score, reasons } = difficulty(f);
  let tier: Tier = score <= 1 ? "small" : score <= 3 ? "standard" : "strong";
  const margin = Math.min(Math.abs(score - 1.5), Math.abs(score - 3.5));
  const confidence = Math.round(Math.min(0.95, 0.55 + 0.15 * margin) * 100) / 100;
  let learned: Decision["learned"];
  if (o.model?.use && o.model.task === "hard") {
    const p = Math.round(predict(o.model, vectorOf(f)) * 1000) / 1000;
    const i = TIERS.indexOf(tier), up = p >= 0.75 && i < 2, down = p <= 0.1 && i > 0;
    if (up || down) { tier = TIERS[i + (up ? 1 : -1)]; reasons.push(`learned model: ${up ? "likely hard" : "likely easy"} (p=${p})`); }
    learned = { task: "hard", p, applied: up || down };
  }
  if (!reasons.length) reasons.push("a single lookup");
  return { version: o.model?.use ? `${RULES_VERSION}+${o.model.version}` : RULES_VERSION, route: "gateway", tier, tools: ["get_context"], budget: BUDGETS[tier], confidence, score, reasons, ...(learned ? { learned } : {}) };
}

export type PackageView = { abstain?: unknown; plan?: string[]; evidence?: unknown[]; coverage: { complete: boolean; withheld: number; truncated: boolean; notes: string[] } };
export type Advice = { action: "answer" | "drill_down" | "escalate"; tools: string[]; tier?: Tier; reasons: string[] };

/** After get_context: answer from the package, or drill down with the tools its gaps call for. */
export function advise(question: string, pkg: PackageView): Advice {
  if (pkg.abstain) return { action: "answer", tools: [], tier: "small", reasons: ["nothing in the records matches: say so, and offer the suggestions"] };
  const notes = pkg.coverage.notes ?? [];
  // a walk that hit the fan-out cap leaves even the totals partial; a list capped for display does not (its totals
  // are in the package), so that is a gap only when the person asked for every item
  const capped = notes.some((n) => /not shown|\d+ shown|clipped|more matching/i.test(n));
  const everything = /\b(all|every|each|full|complete|entire)\b/i.test(question) && /\b(list|show|which|give)\b/i.test(question);
  const cut = pkg.coverage.truncated || (capped && everything);
  const unresolved = (pkg.plan ?? []).filter((l) => /^no record is named/.test(l));
  const failed = notes.some((n) => /: (failed|unavailable|rejected)\b/.test(n));
  if (!cut && !unresolved.length && !failed) {
    const w = pkg.coverage.withheld;
    return { action: "answer", tools: [], reasons: [w ? `${w} record(s) are withheld by permission: say so; no other tool can open them`
      : capped ? "some lists are capped for length, but their totals are in the package: answer from them" : "the package is complete: answer from it"] };
  }
  const f = featuresOf(question), tools = new Set<string>(), reasons: string[] = [];
  if (cut) { tools.add("list_records"); tools.add("traverse"); tools.add("aggregate"); reasons.push("records were left out of the package"); }
  if (unresolved.length) { tools.add("find_records"); tools.add("find_similar"); reasons.push(unresolved.join("; ")); }
  if (failed) { tools.add("get_context"); reasons.push("a store did not answer: one retry"); }
  if (f.docs || f.textual) tools.add("search_documents");
  tools.add("read_record");
  const strong = decide(question).tier === "strong" && (cut || failed);
  return { action: strong ? "escalate" : "drill_down", tools: [...tools], ...(strong ? { tier: "strong" as Tier } : {}), reasons };
}

export type Call = { tool: string; args?: Record<string, unknown> };
const sortKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sortKeys(x)])) : v;
const canon = (c: Call) => `${c.tool}:${JSON.stringify(sortKeys(c.args ?? {}))}`;
const wordSet = (s: string) => new Set(normalize(s).split(" ").filter((w) => w.length > 2));
const jaccard = (a: Set<string>, b: Set<string>) => { const inter = [...a].filter((x) => b.has(x)).length; return inter / Math.max(1, new Set([...a, ...b]).size); };

/** Before each tool call. A blocked call gets a result telling the model why, so it answers with what it has. */
export function guard(history: Call[], next: Call, budget: Budget): { allow: true } | { allow: false; reason: string } {
  if (history.some((h) => canon(h) === canon(next))) return { allow: false, reason: "the same call was already made: use its result" };
  if (history.length >= budget.toolCalls) return { allow: false, reason: `tool budget reached (${budget.toolCalls} calls): answer now with what you have, and say what is missing` };
  if (next.tool === "get_context") {
    const prior = history.filter((h) => h.tool === "get_context");
    if (prior.length >= budget.contextCalls) return { allow: false, reason: `get_context already answered ${prior.length} time(s): answer from its package, or use a drill-down tool` };
    const words = wordSet(String(next.args?.question ?? ""));
    if (prior.some((h) => jaccard(wordSet(String(h.args?.question ?? "")), words) >= 0.6))
      return { allow: false, reason: "this re-asks an earlier get_context question and would return the same package: answer from it" };
  }
  return { allow: true };
}
