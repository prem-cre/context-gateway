// The memory layer's jobs, run by hand or by a scheduler: npm run memory -- <job> [--pack pack.yaml] [--tenant <uuid>]
//   learn      read new graded runs and statements, propose and promote memories
//   maintain   fade, mark stale, merge near-duplicates
//   list       what is in memory (--all: every status)
//   erase      --record <uuid> | --subject <person> [--reason <text>]   removes everything about a record or person
//   skills     sync the curated skills in skills/*/SKILL.md into memory
// The extraction model is optional: MEMORY_LLM_URL (any OpenAI-compatible endpoint) and MEMORY_LLM_MODEL. Without them
// the rule extractor runs. EMBEDDINGS=local turns on matching by meaning.
import { fileURLToPath } from "node:url";
import { APP_URL, OWNER_URL, pool, withTenant } from "../db.js";
import { openEmbedder } from "../embed.js";
import { TOOL_NAMES } from "../mcp.js";
import { useOntology } from "../ontology.js";
import { loadPack, toOntology } from "../pack.js";
import { tenantFor } from "../runtime.js";
import { extractorFromEnv } from "./extract.js";
import { loadSkills, syncSkills } from "./skills.js";
import * as store from "./store.js";

const argv = process.argv.slice(2), cmd = argv[0];
const opt = (k: string) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined);
const pack = loadPack(opt("--pack") ?? "pack.yaml");
useOntology(toOntology(pack));
const tenant = opt("--tenant") ?? process.env.TENANT_ID ?? tenantFor(pack.name), embedder = openEmbedder() ?? undefined;
const app = pool(APP_URL), show = (x: unknown) => console.log(JSON.stringify(x, null, 2));

try {
  switch (cmd) {
    case "learn": show(await store.learn(app, tenant, { extractor: extractorFromEnv(), embedder, log: () => {} })); break;
    case "maintain": show(await store.maintain(app, tenant, { embedder, tools: TOOL_NAMES })); break;
    case "skills": show(await syncSkills(app, tenant, loadSkills(fileURLToPath(new URL("../../skills/", import.meta.url))), { embedder })); break;
    case "list": {
      const c = await app.connect();
      try {
        const rows = await withTenant(c, tenant, async () => (await c.query(
          "SELECT kind, status, support, statement FROM mem.record WHERE $1 OR status IN ('active', 'candidate') ORDER BY status, kind, support DESC, created_at", [argv.includes("--all")])).rows);
        for (const r of rows) console.log(`${r.status.padEnd(10)} ${r.kind.padEnd(10)} seen ${r.support}  ${r.statement}`);
        console.log(`${rows.length} memories`);
      } finally { c.release(); }
      break;
    }
    case "erase": {
      const owner = pool(OWNER_URL), reason = opt("--reason") ?? "erasure request", record = opt("--record"), subject = opt("--subject");
      try {
        if (!record && !subject) throw new Error("give --record <id> or --subject <person>");
        show(record ? await store.eraseRecord(owner, tenant, record, reason) : await store.eraseSubject(owner, tenant, subject!, reason));
      } finally { await owner.end(); }
      break;
    }
    default: console.log("usage: npm run memory -- learn | maintain | list [--all] | erase --record <id> | --subject <person> | skills");
  }
} finally { await app.end(); }
