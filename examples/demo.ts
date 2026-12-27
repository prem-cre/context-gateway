// npm run demo: two made-up organisations on the same gateway code. Needs `docker compose up -d postgres`; no model, no API key.
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ContextRouter } from "../src/context.js";
import { APP_URL, pool } from "../src/db.js";
import { Gateway } from "../src/gateway.js";
import { migrate } from "../src/migrate.js";
import { useOntology } from "../src/ontology.js";
import { loadPack, toOntology } from "../src/pack.js";
import { indexDocuments, Sources, syncPack, tenantFor } from "../src/runtime.js";
import { signToken } from "../src/token.js";
import { seedExample } from "./seed.js";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url)), secret = randomBytes(32).toString("hex");
const EXAMPLES = [
  { title: "Support desk (a Postgres database and a contracts file)", dir: "support-desk", db: "example_support_desk", env: "SOURCE_DATABASE_URL", asks: [
    ["maya@shop.example", "How many open tickets are there by priority?"], ["tom@shop.example", "How many open tickets are there by priority?"],
    ["maya@shop.example", "What is holding up T-7?"], ["maya@shop.example", "What contract does Birch & Co have?"], ["tom@shop.example", "What contract does Birch & Co have?"],
    ["tom@shop.example", "What do our policies say about damaged items?"]] },
  { title: "Clinic (another database, another vocabulary, the same code)", dir: "clinic", db: "example_clinic", env: "CLINIC_DATABASE_URL", asks: [
    ["noor", "Tell me about Alice Moreau"], ["noor", "Tell me about Chloe Tan"], ["noor", "Which repeat prescriptions are there?"]] },
] as const;

await migrate();
const app = pool(APP_URL);
try {
  for (const x of EXAMPLES) {
    process.env[x.env] = await seedExample(x.db, here(`${x.dir}/schema.sql`));
    const pack = loadPack(here(`${x.dir}/pack.yaml`)), tenantId = tenantFor(pack.name);
    useOntology(toOntology(pack));
    const sources = await Sources.open(pack);
    try {
      const r = await syncPack({ app, sources, tenantId }), sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
      if (pack.documents.length) await indexDocuments({ app, sources, tenantId, embedder: null });
      console.log(`\n${"=".repeat(96)}\n${x.title}\n${sum(r.records)} records and ${sum(r.links)} links synced in ${r.ms} ms\n${"=".repeat(96)}`);
      const gateway = new Gateway(app, sources, secret, { metrics: sources });
      for (const [person, question] of x.asks) {
        const pkg = await new ContextRouter({ gateway, token: () => signToken({ tenantId, subject: person, actor: "demo", purpose: "general_lookup", ttlSeconds: 60 }, secret) }).get(question);
        console.log(`\n${person} asks: ${question}\n${pkg.context.split("\n").map((l) => `  ${l.length > 170 ? `${l.slice(0, 169)}…` : l}`).join("\n")}\n  complete: ${pkg.coverage.complete}`);
      }
    } finally { await sources.close(); }
  }
} finally { await app.end(); }
