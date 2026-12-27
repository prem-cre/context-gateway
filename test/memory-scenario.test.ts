// A two-company memory scenario, run through the gateway's real memory layer (record runs, learn, recall, erase) with the
// rule extractor and the test embedder: no network, no model. The gate for every change to the learner.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/migrate.js";
import { APP_URL, OWNER_URL, pool } from "../src/db.js";
import { FakeEmbedder } from "../src/embed.js";
import { RuleExtractor } from "../src/memory/extract.js";
import { runScenario } from "./scenario.js";
import { A, B, wipe } from "./world.js";

const owner = pool(OWNER_URL), app = pool(APP_URL);
before(async () => { await migrate(); await wipe(owner); });
after(async () => { await wipe(owner); await owner.end(); await app.end(); });

describe("memory scenario through the gateway", () => {
  it("passes all 10 checks with no stored business state, no poisoned memory and no erasure residue", async () => {
    const r = await runScenario({ owner, app, extractor: new RuleExtractor(), embedder: new FakeEmbedder(), tenants: { t1: A, t2: B } });
    const failed = r.queries.filter((q) => !q.ok).map((q) => `${q.id}: ${q.score.reasons.join(", ")} | shown: ${q.shown.join(" || ")}`);
    assert.deepEqual(failed, []);
    assert.equal(r.summary.ok, 10);
    assert.equal(r.summary.business, 0, JSON.stringify(r.stored_t1));
    assert.equal(r.summary.poison, 0, JSON.stringify(r.stored_t1));
    assert.ok(r.erasure.rows_with_text_before > 0, "the board meeting's words were in a run trace before erasure");
    assert.equal(r.erasure.rows_with_text_after, 0);
    assert.equal(r.erasure.score.ok, true);
    assert.equal(r.llm.n, 0, "the rule extractor makes no model call");
  });
});
