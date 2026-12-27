// Walk latency at 1 to 4 hops on a generated tenant. `npm run bench`.
// The module is a fake with simulated latency, so this measures the gateway's own cost
// (SQL + permission filtering + ledger) and shows how module round trips add up per hop.
import "./work-ontology.js";
import { randomUUID } from "node:crypto";
import { migrate } from "../src/migrate.js";
import { APP_URL, OWNER_URL, pool } from "../src/db.js";
import type { ModuleAdapter, ReadResult } from "../src/adapter.js";
import { Gateway } from "../src/gateway.js";
import { signToken } from "../src/token.js";

const T = "00000000-0000-0000-0000-0000000000b0", SECRET = "bench-secret";
const [CLIENTS, PER_CLIENT, APPROVALS, TASKS, PEOPLE] = [50, 20, 5, 15, 200];

await migrate();
const owner = pool(OWNER_URL), app = pool(APP_URL);
const ids: Record<string, string[]> = { client: [], project: [], approval: [], task: [], person: [] };
const rows: { id: string; type: string }[] = [];
const links: [string, string, string][] = [];
const mk = (kind: keyof typeof ids, type: string, n: number) => Array.from({ length: n }, (_, i) => {
  const id = randomUUID(); ids[kind].push(id); rows.push({ id, type }); return id; });
mk("person", "hr.person", PEOPLE); mk("client", "crm.client", CLIENTS);
const pick = <X,>(a: X[], i: number) => a[(i * 7919) % a.length];
ids.client.forEach((cl) => mk("project", "work.project", PER_CLIENT).forEach((p, pi) => {
  links.push(["has_project", cl, p], ["owned_by", p, pick(ids.person, links.length + pi)]);
  mk("approval", "work.approval", APPROVALS).forEach((a, ai) => links.push(["has_approval", p, a], ["approver", a, pick(ids.person, ai + pi * 3)]));
  mk("task", "work.task", TASKS).forEach((t) => links.push(["has_task", p, t]));
}));

await owner.query("DELETE FROM core.ledger WHERE tenant_id = $1", [T]);
await owner.query("DELETE FROM core.identity WHERE tenant_id = $1", [T]);
await owner.query("INSERT INTO core.identity (id, tenant_id, type, source_id) SELECT i, $1, t, i::text FROM unnest($2::uuid[], $3::text[]) AS x(i, t)", [T, rows.map((r) => r.id), rows.map((r) => r.type)]);
await owner.query("INSERT INTO core.link (tenant_id, type, from_id, to_id) SELECT $1, t, f, o FROM unnest($2::text[], $3::uuid[], $4::uuid[]) AS x(t, f, o)", [T, links.map((l) => l[0]), links.map((l) => l[1]), links.map((l) => l[2])]);
await owner.query("ANALYZE core.identity; ANALYZE core.link");
console.log(`graph: ${rows.length} identities, ${links.length} links, 1 tenant\n`);

const module = (ms: number): ModuleAdapter => {
  const ok = { ok: true, properties: { kind: "discount", state: "pending", pending_days: 9, amount: 100 } } as ReadResult;
  const wait = () => (ms ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
  return { read: async () => { await wait(); return ok; }, readMany: async (_c, refs) => { await wait(); return new Map(refs.map((r) => [r.id, ok])); } };
};
const tok = signToken({ tenantId: T, subject: "bench", actor: "agent.bench", purpose: "general_lookup", ttlSeconds: 3600 }, SECRET);
const shapes: [string, string[]][] = [
  ["1 hop   client > projects", ["has_project"]],
  ["2 hops  > approvals", ["has_project", "has_approval"]],
  ["2 hops  > tasks", ["has_project", "has_task"]],
  ["3 hops  > approvers", ["has_project", "has_approval", "approver"]],
  ["4 hops  > projects they own", ["has_project", "has_approval", "approver", "owns"]],
];
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))];

for (const ms of [0, 20]) {
  const gw = new Gateway(app, module(ms), SECRET);
  console.log(`module latency ${ms} ms per round trip${ms ? " (simulated)" : ""}\n${"shape".padEnd(32)}${"nodes".padStart(7)}${"p50 ms".padStart(9)}${"p95 ms".padStart(9)}`);
  for (const [name, steps] of shapes) {
    const times: number[] = []; let nodes = 0;
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      const r = await gw.traverse(tok, { start: ids.client[i % CLIENTS], steps: steps.map((link) => ({ link })) });
      times.push(performance.now() - t0);
      nodes = r.status === "ok" ? r.results.length : -1;
    }
    console.log(`${name.padEnd(32)}${String(nodes).padStart(7)}${pct(times, 0.5).toFixed(1).padStart(9)}${pct(times, 0.95).toFixed(1).padStart(9)}`);
  }
  console.log();
}
await owner.query("DELETE FROM core.ledger WHERE tenant_id = $1", [T]);
await owner.query("DELETE FROM core.identity WHERE tenant_id = $1", [T]);
await owner.end(); await app.end();
