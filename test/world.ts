import "./work-ontology.js";
import assert from "node:assert/strict";
import type pg from "pg";
import { FakeSource } from "../src/adapter.js";
import { applySyncEvents, type SyncEvent } from "../src/sync.js";
import { signToken } from "../src/token.js";

export const A = "00000000-0000-0000-0000-00000000000a";
export const B = "00000000-0000-0000-0000-00000000000b";
export const SECRET = "world-test-secret";

type E = { key: string; tenant: string; type: string; sourceId: string; props: Record<string, unknown>; cluster?: string };
const ent = (key: string, type: string, props: Record<string, unknown>, tenant = A, sourceId = key, cluster = "default"): E =>
  ({ key, tenant, type, sourceId, props, cluster });

const approval = (key: string, kind: string, days: number, amount: number) =>
  ent(key, "work.approval", { kind, state: "pending", pending_days: days, amount });

// Tenant A: Acme and its projects, approvals, contract and people. Tenant B has its own "acme" with the same source id.
const ENTS: E[] = [
  ent("acme", "crm.client", { name: "Acme", segment: "enterprise" }),
  ent("atlas", "work.project", { name: "Atlas", status: "active" }, A, "atlas", "south"),
  ent("borealis", "work.project", { name: "Borealis", status: "active" }),
  ent("cobalt", "work.project", { name: "Cobalt", status: "closed" }),
  approval("ap1", "discount", 9, 14000), approval("ap2", "discount", 3, 5000), approval("ap3", "discount", 12, 8000),
  approval("ap4", "discount", 20, 2000), approval("ap5", "travel", 30, 100),
  ent("msa", "legal.contract", { parties: "Acme / Us", discount_cap: 10 }),
  ent("ravi", "hr.person", { name: "Ravi", role: "delivery lead" }),
  ent("priya", "hr.person", { name: "Priya", role: "account manager" }),
  ent("t1", "work.task", { title: "API migration", state: "blocked" }),
  ent("t2", "work.task", { title: "Load test", state: "open" }),
  ent("acme_b", "crm.client", { name: "Acme B" }, B, "acme"),
  ent("zeta", "work.project", { name: "Zeta", status: "active" }, B),
];
const LINKS: [string, string, string][] = [
  ["has_project", "acme", "atlas"], ["has_project", "acme", "borealis"], ["has_project", "acme", "cobalt"],
  ["has_approval", "atlas", "ap1"], ["has_approval", "atlas", "ap2"], ["has_approval", "borealis", "ap3"],
  ["has_approval", "cobalt", "ap4"], ["has_approval", "borealis", "ap5"],
  ["has_contract", "acme", "msa"], ["governed_by", "atlas", "msa"], ["governed_by", "borealis", "msa"], ["governed_by", "cobalt", "msa"],
  ["owned_by", "atlas", "ravi"], ["owned_by", "borealis", "priya"],
  ["has_task", "atlas", "t1"], ["has_task", "atlas", "t2"],
  ["has_project", "acme_b", "zeta"],
];

// Children before parents. Owner-side test cleanup; partitions and the cluster partitions stay in place.
const WIPE = ["cache.event", "cache.entry", "mem.about", "mem.record", "mem.tombstone", "mem.learner_state", "cg.question_answer", "cg.question", "cg.anchor",
  "cg.participant", "cg.decision", "cg.commitment", "cg.thread", "cg.moment", "cg.rollup_week", "cg.run_grade", "cg.agent_run", "cg.episode",
  "core.passage", "core.section", "core.document", "core.cluster_summary", "core.cluster", "core.domain",
  "core.link", "core.identity", "core.ledger"];
export async function wipe(owner: pg.Pool) { for (const t of WIPE) await owner.query(`DELETE FROM ${t}`); }

export async function buildWorld(owner: pg.Pool, app: pg.Pool) {
  await wipe(owner);
  const by = new Map(ENTS.map((e) => [e.key, e]));
  const events: SyncEvent[] = [
    ...ENTS.map((e): SyncEvent => ({ kind: "identity.upsert", tenantId: e.tenant, type: e.type, sourceId: e.sourceId, cluster: e.cluster })),
    ...LINKS.map(([link, f, t]): SyncEvent => ({
      kind: "link.add", tenantId: by.get(f)!.tenant, link,
      from: { type: by.get(f)!.type, sourceId: by.get(f)!.sourceId },
      to: { type: by.get(t)!.type, sourceId: by.get(t)!.sourceId },
    })),
  ];
  const res = await applySyncEvents(app, events);
  assert.deepEqual(res.rejected, [], "world fixture must apply cleanly");
  const rows = (await owner.query("SELECT id, tenant_id, type, source_id FROM core.identity")).rows;
  const ids: Record<string, string> = {};
  for (const e of ENTS) ids[e.key] = rows.find((r) => r.tenant_id === e.tenant && r.type === e.type && r.source_id === e.sourceId).id;
  const source = new FakeSource(ENTS.map((e) => ({ tenantId: e.tenant, type: e.type, sourceId: e.sourceId, properties: e.props, readers: ["*"] })));
  return { ids, source, events };
}

export const tok = (tenantId: string, subject: string) =>
  signToken({ tenantId, subject, actor: "agent.test", purpose: "general_lookup" }, SECRET);
