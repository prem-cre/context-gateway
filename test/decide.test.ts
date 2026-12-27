import "./work-ontology.js";
// The decision layer: bounded choices (route, model tier, tools, when to stop) made by rules and a small learned model,
// not by an LLM call. No database, no model.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { advise, decide, guard, type Call } from "../src/decide/policy.js";
import { featuresOf } from "../src/decide/features.js";

describe("route: does this message need the company's records at all?", () => {
  it("a definition, a standing preference or small talk needs no retrieval", () => {
    for (const q of ["When I say Lighthouse I mean the Lighthouse Launch project.", "Please always show money in lakhs, not in full rupees.",
      "I am on site most of the day and read on my phone, so reply in short simple sentences.", "Thanks!", "ok, got it"]) {
      const d = decide(q);
      assert.equal(d.route, "no_retrieval", q);
      assert.deepEqual([d.tier, d.tools, d.budget.toolCalls], ["small", [], 0], q);
    }
  });
  it("a data request goes to the gateway even when it carries formatting words", () => {
    for (const q of ["Please list the overdue tasks in a table.", "How many tasks are overdue?", "What does North Star mean?", "Show me the approvals pending for more than a week"]) {
      const d = decide(q);
      assert.equal(d.route, "gateway", q);
      assert.deepEqual(d.tools, ["get_context"], "get_context first; drill-down tools only if its package says so");
    }
  });
});

describe("model tier: how hard is the question?", () => {
  const tier = (q: string) => decide(q).tier;
  it("a single lookup or count is small; a chain is standard; several parts with synthesis are strong", () => {
    assert.equal(tier("How many tasks are overdue?"), "small");
    assert.equal(tier("What is the status of APL-RDU-6 and who owns it?"), "small");
    assert.equal(tier("How many tasks are held up, directly or indirectly, by APL-P3-1?"), "standard");
    assert.equal(tier("Was anyone hurt in the trench waterlogging incident, what caused it, and what rules changed afterwards?"), "strong");
  });
  it("budgets grow with the tier, and every decision says why", () => {
    const s = decide("How many tasks are overdue?"), x = decide("Was anyone hurt in the trench waterlogging incident, what caused it, and what rules changed afterwards?");
    assert.ok(s.budget.turns < x.budget.turns && s.budget.toolCalls < x.budget.toolCalls);
    assert.ok(x.reasons.length > 0 && x.confidence > 0 && x.confidence <= 1);
    assert.match(x.version, /^rules-/);
  });
  it("reads the question with the router's own analysis (no second parser)", () => {
    const f = featuresOf("How many tasks are held up, directly or indirectly, by APL-P3-1?");
    assert.ok(f.chain && f.aggregate && f.keys === 1);
  });
});

describe("advice after get_context: answer now, or drill down with which tools", () => {
  const pkg = (o: Partial<{ abstain: unknown; complete: boolean; withheld: number; truncated: boolean; notes: string[]; evidence: number; plan: string[] }>) => ({
    abstain: o.abstain as any, plan: o.plan ?? [], evidence: Array.from({ length: o.evidence ?? 3 }, (_, i) => ({ ref: i + 1, id: `r${i}`, type: "work.task", label: "x" })),
    coverage: { complete: o.complete ?? true, withheld: o.withheld ?? 0, truncated: o.truncated ?? false, notes: o.notes ?? [] } });
  it("a complete package, an abstention, or records withheld by permission: answer now", () => {
    assert.equal(advise("How many tasks are overdue?", pkg({})).action, "answer");
    assert.equal(advise("What is Zorbo?", pkg({ abstain: { reason: "no_matching_records" }, evidence: 0, complete: false })).action, "answer");
    const w = advise("What did the board decide?", pkg({ complete: false, withheld: 3 }));
    assert.equal(w.action, "answer", "withheld records cannot be fetched by another tool");
  });
  it("a list capped for display is not a gap when the totals are there: answer, unless the person asked for every item", () => {
    const capped = pkg({ complete: false, notes: ["tasks of Lighthouse Launch: 18 found, 12 shown"] });
    assert.equal(advise("How is Lighthouse doing?", capped).action, "answer", "the counts by status are in the package");
    assert.equal(advise("List every task in Lighthouse Launch.", capped).action, "drill_down");
  });
  it("records left out or names not found: drill down, with the tools that fit", () => {
    const cut = advise("List every overdue task in the company.", pkg({ complete: false, truncated: true, notes: ["overdue tasks: 140 found, 12 shown"] }));
    assert.equal(cut.action, "drill_down");
    assert.ok(cut.tools.includes("traverse") && cut.tools.includes("aggregate"), JSON.stringify(cut));
    const unknown = advise("How is the Zorbo project doing?", pkg({ complete: false, plan: ['no record is named "Zorbo"'] }));
    assert.ok(unknown.tools.includes("find_records"), JSON.stringify(unknown));
  });
});

describe("loop guard: calls that waste a run", () => {
  const gc = (question: string): Call => ({ tool: "get_context", args: { question } });
  const budget = decide("How many tasks are held up, directly or indirectly, by APL-P3-1?").budget;
  it("allows the first get_context and a new drill-down", () => {
    assert.deepEqual(guard([], gc("How many tasks are held up by APL-P3-1?"), budget), { allow: true });
    assert.deepEqual(guard([gc("How many tasks are held up by APL-P3-1?")], { tool: "traverse", args: { start: "x", steps: [{ link: "blocks" }] } }, budget), { allow: true });
  });
  it("blocks an identical call, a re-asked get_context, a third get_context, and anything past the budget", () => {
    const first = gc("How many tasks are held up, directly or indirectly, by APL-P3-1?");
    const same = guard([first], first, budget);
    assert.equal(same.allow, false);
    const reworded = guard([first], gc("How many tasks are held up by APL-P3-1 directly or indirectly?"), budget);
    assert.equal(reworded.allow, false, "a rephrased get_context returns the same package");
    const third = guard([first, gc("Which tasks block the survey task?")], gc("Who owns the tasks blocked by the survey?"), budget);
    assert.equal(third.allow, false);
    const many: Call[] = Array.from({ length: budget.toolCalls }, (_, i) => ({ tool: "read_record", args: { id: `r${i}` } }));
    assert.equal(guard(many, { tool: "read_record", args: { id: "next" } }, budget).allow, false);
  });
});

describe("the learned model: logistic regression trained from graded runs, used only when it earns it", async () => {
  const { auc, crossValidate, fitLogistic, predict, train } = await import("../src/decide/learn.js");
  it("learns a separable pattern", () => {
    const xs = [[0, 0], [0, 1], [1, 0], [1, 1], [0.1, 0.2], [0.9, 0.8]], ys = [0, 0, 0, 1, 0, 1];
    const m = fitLogistic(xs, ys, { epochs: 3000, lr: 0.5, l2: 0 });
    assert.ok(predict(m, [1, 1]) > 0.7 && predict(m, [0, 0]) < 0.3, JSON.stringify(m));
  });
  it("computes AUC as the chance a positive outranks a negative", () => {
    assert.equal(auc([0.9, 0.8, 0.3, 0.1], [1, 1, 0, 0]), 1);
    assert.equal(auc([0.1, 0.3, 0.8, 0.9], [1, 1, 0, 0]), 0);
    assert.equal(auc([0.5, 0.5, 0.5, 0.5], [1, 0, 1, 0]), 0.5);
  });
  it("cross-validation keeps every question's runs in one fold, so repeats cannot leak into the test", () => {
    const ex = Array.from({ length: 30 }, (_, i) => ({ x: [i % 2], y: (i % 2) as 0 | 1, group: `q${i % 6}` }));
    const r = crossValidate(ex, 3, () => 0.5);
    for (const f of r.folds) for (const g of f.test) assert.ok(!f.train.includes(g), `${g} in both`);
    assert.equal(r.folds.length, 3);
  });
  it("is switched on only when it beats the rules on held-out questions", () => {
    const signal = Array.from({ length: 40 }, (_, i) => ({ x: [i % 2, (i * 7) % 3 / 2], y: (i % 2) as 0 | 1, group: `q${i % 10}` }));
    const good = train("hard", ["a", "b"], signal, () => 0.5);
    assert.equal(good.use, true, JSON.stringify(good.cv));
    const noise = Array.from({ length: 40 }, (_, i) => ({ x: [(i * 13) % 7 / 7], y: ((i * 5) % 3 === 0 ? 1 : 0) as 0 | 1, group: `q${i % 10}` }));
    const bad = train("hard", ["a"], noise, (e) => e.y);   // a baseline that is already perfect cannot be beaten
    assert.equal(bad.use, false);
  });
  it("a model no better than chance stays off, even against a baseline that is worse than chance", () => {
    const noise = Array.from({ length: 60 }, (_, i) => ({ x: [((i * 37) % 11) / 11, ((i * 17) % 5) / 5], y: (((i * 7) % 4) % 2) as 0 | 1, group: `q${i % 12}` }));
    const m = train("hard", ["a", "b"], noise, (e) => 1 - e.y);
    assert.ok(m.cv.auc < 0.65, `precondition: noise should not be learnable (${m.cv.auc})`);
    assert.equal(m.use, false, JSON.stringify(m.cv));
  });
});
