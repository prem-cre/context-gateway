// The decision layer wired into the gateway: a ledgered decide operation, advice on every get_context package, and the
// decisions kept with each run's trace (so graded runs can train the decision model).
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/migrate.js";
import { APP_URL, OWNER_URL, pool } from "../src/db.js";
import { Gateway } from "../src/gateway.js";
import { callTool } from "../src/mcp.js";
import { A, SECRET, buildWorld, tok, wipe } from "./world.js";

const owner = pool(OWNER_URL), app = pool(APP_URL);
before(() => migrate());
after(async () => { await wipe(owner); await owner.end(); await app.end(); });

describe("decision layer in the gateway", () => {
  let g: Gateway;
  beforeEach(async () => { const w = await buildWorld(owner, app); g = new Gateway(app, w.source, SECRET); });
  const rows = async (sql: string, args: unknown[] = []) => (await owner.query(sql, args)).rows;

  it("decide returns route, tier, tools and budget, and is written to the ledger", async () => {
    const d: any = await g.decide(tok(A, "ceo"), { question: "When I say Big A I mean the Atlas project." });
    assert.deepEqual([d.status, d.decision.route, d.decision.tier], ["ok", "no_retrieval", "small"]);
    const q: any = await g.decide(tok(A, "ceo"), { question: "How many approvals does Atlas have?" });
    assert.deepEqual([q.decision.route, q.decision.tools], ["gateway", ["get_context"]]);
    const led = await rows("SELECT reason FROM core.ledger WHERE operation = 'decide' ORDER BY seq");
    assert.equal(led.length, 2);
    assert.match(led[1].reason, /route=gateway;tier=small/);
  });
  it("every get_context package says whether to answer now or drill down", async () => {
    const pkg: any = await callTool({ gateway: g, secret: SECRET, identity: { tenantId: A, subject: "ceo" } }, "get_context", { question: "How is the Zorbo project doing?" });
    assert.ok(["answer", "drill_down", "escalate"].includes(pkg.advice.action), JSON.stringify(pkg.advice));
    assert.ok(Array.isArray(pkg.advice.reasons) && pkg.advice.reasons.length > 0);
  });
  it("a run keeps the decisions made for it, next to its trace", async () => {
    const decisions = { version: "rules-test", route: "gateway", tier: "standard", model: "m-standard", tools: ["get_context"], blocked: [{ tool: "get_context", reason: "re-asked" }] };
    const r: any = await g.recordRun(tok(A, "ceo"), { question: "How many approvals does Atlas have?", steps: [], decisions });
    assert.deepEqual((await rows("SELECT decisions FROM cg.agent_run WHERE episode_id = $1", [r.run]))[0].decisions, decisions);
  });
});
