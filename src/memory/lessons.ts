import { analyse } from "../context.js";
import { ONTOLOGY } from "../ontology.js";
import { normalize, scrub } from "./guard.js";

// The lesson learner: graded agent runs in, procedures and pitfalls out (ReasoningBank's idea: learn from successes AND
// failures). Deterministic: it reads the structure of each trace (which tools ran with which links, which call failed
// and how the run recovered, whether the answer was graded correct) and never the text tools returned. Record values
// do not enter a lesson: questions are generalised, arguments are summarised by link names only.

export type MemoryKind = "procedure" | "pitfall" | "tool_card" | "discovery" | "preference" | "vocabulary";
export type RunStep = { tool: string; args?: Record<string, unknown>; ok: boolean; error?: string; records?: string[] };
export type Outcome = "correct" | "wrong" | "partial";
export type GradeSource = "eval" | "check" | "person";
export type GradedRun = {
  id: string; at: string; subject: string; actor: string; question: string; steps: RunStep[];
  outcome: Outcome; gradeSource: GradeSource; about: string[]; turns?: number | null; tokens?: number | null; flags?: string[];
};
/** What a lesson depends on; re-checked before it is used (a removed link or tool makes it stale). */
export type Citations = { tools?: string[]; links?: string[]; types?: string[]; ontology?: string };
/** When it applies: the question's intents and target; for vocabulary the term and its meaning. */
export type Cue = { intents?: string[]; target?: string | null; term?: string; means?: string };
export type Evidence = { run: string; at: string; outcome?: string; source: "statement" | "run" | "person" };
export type PromotionRule = "owner_stated" | "ground_truth" | "person";
export type Proposal = {
  kind: MemoryKind; statement: string; appliesWhen?: string; cause?: string; fix?: string;
  scope: { kind: "user" | "tenant"; id: string }; about: string[]; citations: Citations; cue: Cue; evidence: Evidence[];
  source: "statement" | "run" | "person" | "import"; extractor: string; promptHash?: string; rule: PromotionRule | null; supersedes?: string[];
  /** A person's preference for one agent only; absent: every agent. */
  agent?: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The question with record values taken out: task keys become <task>, other codes <code>, names <name>. */
export function generalize(question: string): string {
  const a = analyse(question);
  let g = question.replace(/[–—]/g, "-");
  for (const k of [...a.keys].sort((x, y) => y.length - x.length))
    g = g.replace(new RegExp(`\\b${esc(k)}\\b`, "gi"), k.split("-").length >= 3 ? "<task>" : "<code>");
  for (const p of [...a.phrases].sort((x, y) => y.length - x.length))
    if (!a.keys.includes(p) && !sentenceStartOnly(question, p)) g = g.replace(new RegExp(`\\b${esc(p)}\\b`, "g"), "<name>");
  g = g.replace(/"[^"]{1,80}"|“[^”]{1,80}”/g, "<text>").replace(/\b[A-Z]{1,6}-[A-Z0-9-]*\d[A-Z0-9-]*\b/g, "<code>");
  return g.replace(/\s+/g, " ").trim();
}

/** A single capitalised word seen only at the start of a sentence ("Group the tasks ...") is not a name. */
function sentenceStartOnly(q: string, p: string): boolean {
  if (/\s/.test(p)) return false;
  return [...q.matchAll(new RegExp(`\\b${esc(p)}\\b`, "g"))].every((m) => { const before = q.slice(0, m.index).trimEnd(); return !before || /[.?!:]$/.test(before); });
}

// errors from the network or an overloaded service say nothing about how to use a tool
const TRANSIENT = /\b(network|socket|timed? ?out|timeout|econn\w*|enotfound|eai_again|unavailable|temporar\w*|rate.?limit\w*|too many requests|overloaded|disconnected|terminated unexpectedly|connection (reset|refused|closed|terminated|lost)|502|503|504|429)\b/i;
/** The message of a tool error (JSON errors are read for detail/message/error), or null when it is transient or empty. */
function errorMessage(raw: string): string | null {
  let text = raw.trim();
  try { const j = JSON.parse(text); if (j && typeof j === "object") text = [j.detail, j.message, j.reason, j.error].find((x) => typeof x === "string" && x.trim()) ?? ""; } catch { /* plain text */ }
  if (!text || TRANSIENT.test(text)) return null;
  const g = generalize(text);
  return /[a-z]{3}/i.test(g.replace(/<\w+>/g, "")) ? g.slice(0, 160) : null;
}
/** Long routes are shown by their first three steps. */
const short = (r: string) => { const parts = r.split(", then "); return parts.length > 3 ? `${parts.slice(0, 3).join(", then ")}, … (${parts.length} steps in all)` : r; };

const linksOf = (s: RunStep): string[] => {
  const steps = (s.args as any)?.steps;
  return Array.isArray(steps) ? steps.map((x: any) => String(x?.link ?? "")).filter((l) => /^[a-z][a-z0-9_]{0,59}$/.test(l)) : [];
};
function label(s: RunStep): string {
  const links = linksOf(s);
  if (s.tool === "find_records") return "find_records (by name)";
  if (s.tool === "find_similar") return "find_similar (by meaning)";
  return links.length ? `${s.tool} (${links.join(" / ")})` : s.tool;
}

/** "get_context, then traverse (blocks) repeated level by level until no new records". Only the steps given. */
export function route(steps: RunStep[]): string {
  const parts: string[] = [];
  for (let i = 0; i < steps.length;) {
    const l = label(steps[i]);
    let j = i;
    while (j + 1 < steps.length && label(steps[j + 1]) === l) j++;
    const n = j - i + 1;
    if (n === 1) parts.push(l);
    else if (steps[i].tool === "traverse") parts.push(`${l} repeated level by level${(steps[j].records ?? [null]).length === 0 ? " until no new records" : ""}`);
    else parts.push(`${l} repeated ${n} times`);
    i = j + 1;
  }
  return parts.join(", then ");
}

const okSteps = (r: GradedRun) => r.steps.filter((s) => s.ok);
const routeLength = (r: GradedRun) => route(okSteps(r)).split(", then ").filter(Boolean).length;
const cost = (r: GradedRun) => [r.turns ?? okSteps(r).length, r.tokens ?? 0, r.steps.length];
const cheaper = (x: GradedRun, y: GradedRun) => { const a = cost(x), b = cost(y); for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
const uniq = <T,>(xs: T[]) => [...new Set(xs)];
const verified = (runs: GradedRun[]) => runs.every((r) => r.gradeSource === "eval" || r.gradeSource === "check");
const evidence = (r: GradedRun): Evidence => ({ run: r.id, at: r.at, outcome: r.outcome, source: "run" });

function cueOf(question: string): Cue {
  const a = analyse(question);
  return { intents: [...a.intents].sort(), target: a.target };
}
function citationsOf(steps: RunStep[], cue: Cue): Citations {
  return { tools: uniq(steps.map((s) => s.tool)), links: uniq(steps.flatMap(linksOf)), types: cue.target ? [cue.target] : [], ontology: ONTOLOGY.version };
}

/**
 * Lessons from one batch of graded runs. `reference` holds earlier graded runs, so a wrong run today can be contrasted
 * with the route that was correct yesterday. Runs are grouped by their generalised question.
 *   procedure  the cheapest correct route of a group (at most six steps), when it is in this batch
 *   pitfall    a wrong route next to the correct one; and a tool error followed by how the run recovered
 * A lesson whose every run was graded against ground truth (eval or check) may promote itself; one graded by a person waits for review.
 */
export function lessonsFromRuns(batch: GradedRun[], reference: GradedRun[], tenantId: string): Proposal[] {
  const inBatch = new Set(batch.map((r) => r.id));
  const groups = new Map<string, { g: string; runs: GradedRun[] }>();
  for (const r of [...batch, ...reference.filter((x) => !inBatch.has(x.id))]) {
    const g = generalize(r.question), key = normalize(g);
    (groups.get(key) ?? groups.set(key, { g, runs: [] }).get(key)!).runs.push(r);
  }
  const out = new Map<string, Proposal>();
  const put = (p: Proposal) => {
    const key = `${p.kind}|${normalize(p.statement)}`, prev = out.get(key);
    if (!prev) return void out.set(key, p);
    for (const e of p.evidence) if (!prev.evidence.some((x) => x.run === e.run)) prev.evidence.push(e);
    if (p.rule === null) prev.rule = null;
  };
  const scope = { kind: "tenant" as const, id: tenantId };

  for (const { g, runs } of groups.values()) {
    if (!runs.some((r) => inBatch.has(r.id))) continue;
    // a procedure is a short route: at most six steps once repeats are folded, and no loop (at most eight calls)
    const best = runs.filter((r) => r.outcome === "correct" && okSteps(r).length > 0 && okSteps(r).length <= 8 && routeLength(r) <= 6).sort(cheaper)[0];
    const cue = cueOf((best ?? runs[0]).question);
    if (best && inBatch.has(best.id)) {
      const r = route(okSteps(best));
      const same = runs.filter((x) => x.outcome === "correct" && inBatch.has(x.id) && route(okSteps(x)) === r);
      put({ kind: "procedure", statement: `For questions like "${g}": ${r} gave a correct answer.`, appliesWhen: `questions like "${g}"`,
        scope, about: best.about, citations: citationsOf(okSteps(best), cue), cue, evidence: same.map(evidence),
        source: "run", extractor: "lessons", rule: verified(same) ? "ground_truth" : null });
    }
    if (best) {
      // one pitfall per kind of question: the wrong routes (the most frequent one named) next to the correct one.
      // No counts in the words: the count lives in support, so the statement stays the same as evidence grows.
      const good = route(okSteps(best));
      const wrongs = runs.filter((x) => x.outcome === "wrong" && inBatch.has(x.id) && (route(okSteps(x)) || "answering without any tool") !== good);
      if (wrongs.length) {
        const freq = new Map<string, number>();
        for (const w of wrongs) { const r = route(okSteps(w)) || "answering without any tool"; freq.set(r, (freq.get(r) ?? 0) + 1); }
        const top = short([...freq.entries()].sort((x, y) => y[1] - x[1] || x[0].length - y[0].length)[0][0]);
        const what = freq.size === 1 ? `${top} gave a wrong answer` : `other routes gave wrong answers (most often ${top})`;
        put({ kind: "pitfall", statement: `For questions like "${g}": ${what}; ${good} gave the correct one.`,
          appliesWhen: `questions like "${g}"`, cause: what, fix: good,
          scope, about: uniq([...wrongs.flatMap((w) => w.about), ...best.about]), citations: citationsOf([...wrongs.flatMap(okSteps), ...okSteps(best)], cue), cue,
          evidence: [...wrongs.map(evidence), evidence(best)], source: "run", extractor: "lessons", rule: verified([...wrongs, best]) ? "ground_truth" : null });
      }
    }
  }

  // a tool error, then a later call of the same tool that worked: what changed in between is the lesson
  for (const r of batch.filter((x) => x.outcome !== "wrong")) {
    r.steps.forEach((s, i) => {
      if (s.ok || !s.error) return;
      const j = r.steps.findIndex((x, k) => k > i && x.ok && x.tool === s.tool);
      if (j < 0) return;
      const between = r.steps.slice(i + 1, j).filter((x) => x.ok), later = r.steps[j];
      const msg = errorMessage(s.error);
      if (!msg) return;
      const err = scrub(msg).text;
      const failedArgs = s.args ?? {}, laterArgs = later.args ?? {};
      const key = Object.keys(laterArgs).find((k) => typeof failedArgs[k] === "string" && !UUID.test(String(failedArgs[k])) && UUID.test(String(laterArgs[k])));
      const from = key ? between.find((x) => (x.records ?? []).includes(String(laterArgs[key]))) : undefined;
      const given = key ? ` when "${key}" was given a name instead of an id` : "";
      const fix = from ? `${from.tool} returned the record's id and that id was passed as "${key}"`
        : between.length ? `${uniq(between.map((x) => x.tool)).join(", then ")} ran first` : "a retry with different arguments";
      const cue = cueOf(r.question);
      put({ kind: "pitfall", statement: `${s.tool} failed with "${err}"${given}. It worked after ${fix}.`, appliesWhen: `calling ${s.tool}`,
        cause: err, fix, scope, about: r.about, citations: { ...citationsOf([s, ...between], cue), types: cue.target ? [cue.target] : [] }, cue,
        evidence: [evidence(r)], source: "run", extractor: "lessons", rule: r.outcome === "correct" && verified([r]) ? "ground_truth" : null });
    });
  }
  return [...out.values()];
}
