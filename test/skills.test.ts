// Curated skills: SKILL.md files reviewed in git, served from the same memory store as learned lessons (one store,
// one recall path, one permission check), at the highest trust tier.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { migrate } from "../src/migrate.js";
import { APP_URL, OWNER_URL, pool } from "../src/db.js";
import { FakeEmbedder } from "../src/embed.js";
import { Gateway } from "../src/gateway.js";
import { TOOL_NAMES } from "../src/mcp.js";
import { resolveStep } from "../src/ontology.js";
import { loadSkills, parseSkill, syncSkills } from "../src/memory/skills.js";
import { A, SECRET, buildWorld, tok, wipe } from "./world.js";

const owner = pool(OWNER_URL), app = pool(APP_URL);
before(() => migrate());
after(async () => { await wipe(owner); await owner.end(); await app.end(); });

const v1 = parseSkill(`---
name: approvals-by-project
description: How to list a project's approvals.
applies_when: questions like "Which approvals does <name> have?"
intents: approval, list
target: work.approval
tools: find_records, traverse
links: has_approval
---
Resolve the project with find_records, then traverse has_approval from it.`, "approvals-by-project/SKILL.md");

describe("skills", () => {
  let g: Gateway;
  const rows = async (sql: string) => (await owner.query(sql)).rows;
  beforeEach(async () => { const w = await buildWorld(owner, app); g = new Gateway(app, w.source, SECRET, { embedder: new FakeEmbedder() }); });

  it("parses the frontmatter and the steps", () => {
    assert.deepEqual([v1.name, v1.intents, v1.target, v1.tools, v1.links], ["approvals-by-project", ["approval", "list"], "work.approval", ["find_records", "traverse"], ["has_approval"]]);
    assert.match(v1.body, /traverse has_approval/);
    assert.equal(v1.hash.length, 64);
  });
  it("a skill becomes a reviewed company procedure, and recall shows it", async () => {
    assert.deepEqual(await syncSkills(app, A, [v1], { embedder: new FakeEmbedder() }), { added: 1, unchanged: 0, replaced: 0, retired: 0 });
    const [m] = await rows("SELECT kind, scope_kind, status, trust_tier, source, cue FROM mem.record");
    assert.deepEqual([m.kind, m.scope_kind, m.status, m.trust_tier, m.source], ["procedure", "tenant", "active", "reviewed", "person"]);
    const r: any = await g.recall(tok(A, "pm"), { text: "Which approvals does Atlas have?" });
    assert.ok(r.lessons.some((h: any) => /approvals-by-project/.test(h.statement)), JSON.stringify(r.lessons));
    assert.deepEqual(await syncSkills(app, A, [v1], {}), { added: 0, unchanged: 1, replaced: 0, retired: 0 });
  });
  it("an edited skill supersedes its old version; a deleted skill is retired", async () => {
    await syncSkills(app, A, [v1], {});
    const v2 = { ...v1, body: "Use get_context; it lists a named project's approvals.", hash: "f".repeat(64) };
    assert.deepEqual(await syncSkills(app, A, [v2], {}), { added: 0, unchanged: 0, replaced: 1, retired: 0 });
    const live = await rows("SELECT statement FROM mem.record WHERE status = 'active'");
    assert.equal(live.length, 1);
    assert.match(live[0].statement, /get_context/);
    assert.equal((await rows("SELECT count(*)::int AS n FROM mem.record WHERE status = 'superseded' AND superseded_by IS NOT NULL"))[0].n, 1);
    assert.deepEqual(await syncSkills(app, A, [], {}), { added: 0, unchanged: 0, replaced: 0, retired: 1 });
  });
  it("every SKILL.md in the repo parses and names only real tools and links", () => {
    const skills = loadSkills(fileURLToPath(new URL("../skills/", import.meta.url)));
    assert.ok(skills.length >= 4, String(skills.length));
    const names = new Set<string>(TOOL_NAMES);
    for (const s of skills) {
      assert.ok(s.name && s.description && s.body, s.file);
      for (const t of s.tools) assert.ok(names.has(t), `${s.file}: unknown tool ${t}`);
      for (const l of s.links) assert.ok(resolveStep(l), `${s.file}: unknown link ${l}`);
    }
  });
});
