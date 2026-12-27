// The whole path a new organisation takes, on two unrelated example databases: read the schema, draft, load, sync, ask.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { PostgresConnector } from "../src/connectors/postgres.js";
import { ContextRouter } from "../src/context.js";
import { APP_URL, OWNER_URL, pool } from "../src/db.js";
import { draftPack } from "../src/draft.js";
import { Gateway } from "../src/gateway.js";
import { mcpServer } from "../src/mcp.js";
import { migrate } from "../src/migrate.js";
import { useOntology } from "../src/ontology.js";
import { loadPack, parsePack, toOntology, type Pack } from "../src/pack.js";
import { indexDocuments, Sources, syncPack, tenantFor } from "../src/runtime.js";
import { signToken } from "../src/token.js";
import { seedExample } from "../examples/seed.js";
import { wipe } from "./world.js";

const SECRET = "plug-in-test-secret", TODAY = "2026-12-15";
const path = (p: string) => fileURLToPath(new URL(`../examples/${p}`, import.meta.url));
const owner = pool(OWNER_URL), app = pool(APP_URL);
let deskUrl: string, clinicUrl: string;
before(async () => {
  await migrate(); await wipe(owner);
  process.env.SOURCE_DATABASE_URL = deskUrl = await seedExample("example_support_desk", path("support-desk/schema.sql"));
  process.env.CLINIC_DATABASE_URL = clinicUrl = await seedExample("example_clinic", path("clinic/schema.sql"));
});
after(async () => { await wipe(owner); await owner.end(); await app.end(); });

type Live = { pack: Pack; tenantId: string; sources: Sources; gateway: Gateway; token: (who: string) => string; ask: (who: string, q: string) => Promise<any> };
async function open(dir: string): Promise<Live> {
  const pack = loadPack(path(`${dir}/pack.yaml`)), tenantId = tenantFor(pack.name);
  useOntology(toOntology(pack));
  const sources = await Sources.open(pack), gateway = new Gateway(app, sources, SECRET, { metrics: sources });
  await syncPack({ app, sources, tenantId });
  await indexDocuments({ app, sources, tenantId, embedder: null });
  const token = (who: string) => signToken({ tenantId, subject: who, actor: "agent.test", purpose: "general_lookup" }, SECRET);
  return { pack, tenantId, sources, gateway, token, ask: (who, q) => new ContextRouter({ gateway, token: () => token(who) }).get(q, { today: TODAY }) };
}
const labels = (p: any, type?: string) => p.evidence.filter((e: any) => !type || e.type === type).map((e: any) => e.label);
const admin = async (url: string, sql: string) => { const u = new URL(OWNER_URL); u.pathname = new URL(url).pathname; const c = new pg.Client({ connectionString: u.toString() }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } };
const MAYA = "maya@shop.example", TOM = "tom@shop.example", IVO = "ivo@shop.example";

describe("drafting from a real database", () => {
  const draft = async (url: string) => { const con = new PostgresConnector(pool(url), { types: {}, links: {} } as any, "main"); try { return draftPack(await con.introspect(), { name: "x", source: "main", urlEnv: "X" }); } finally { await con.close(); } };
  it("finds the types and links of both databases, with undeclared keys confirmed in the data", async () => {
    const desk = await draft(deskUrl), clinic = await draft(clinicUrl);
    assert.deepEqual(Object.keys(parsePack(desk.yaml).types).sort(), ["customer", "order", "product", "team", "ticket", "ticket_comment", "user"]);
    assert.deepEqual(parsePack(desk.yaml).links.ticket_order?.via, { table: "tickets", from: "id", to: "order_id", where: undefined, source: "main" });
    assert.deepEqual(Object.keys(parsePack(clinic.yaml).types).sort(), ["appointment", "doctor", "patient", "prescription"]);
    assert.deepEqual([desk.report.guessed, clinic.report.guessed], [1, 1]);
    assert.ok(!/password_hash|ssn/i.test(desk.yaml + clinic.yaml));
  });
});

describe("support desk", () => {
  let x: Live;
  before(async () => { x = await open("support-desk"); });
  after(() => x.sources.close());

  it("the same question gives each person their own answer, and says what was held back", async () => {
    const q = "How many open tickets are there by priority?", maya = await x.ask(MAYA, q), tom = await x.ask(TOM, q), nobody = await x.ask("stranger@else.example", q);
    assert.deepEqual([maya.aggregates[0].total, maya.aggregates[0].groups, maya.coverage.complete], [6, { high: 2, urgent: 2, low: 1, normal: 1 }, true]);
    assert.deepEqual([tom.aggregates[0].total, tom.coverage.withheld, tom.coverage.complete], [3, 3, false]);
    assert.deepEqual([nobody.aggregates[0].total, nobody.evidence.length], [0, 0]);
  });
  it("comments follow the ticket they belong to", async () => {
    assert.deepEqual(labels(await x.ask(MAYA, "What are the comments on T-4?"), "ticket_comment"), ["Courier says the depot is flooded and parcels are delayed."]);
    const tom = await x.ask(TOM, "What are the comments on T-4?");
    assert.deepEqual([tom.evidence.length, tom.abstain?.reason], [0, "no_matching_records"]);
    const all: any = await x.gateway.list(x.token(TOM), { type: "ticket_comment" });
    assert.deepEqual([all.total, all.withheld], [2, 3]);
  });
  it("a chain is followed to its end in both directions", async () => {
    assert.deepEqual(labels(await x.ask(MAYA, "What is holding up T-7?")).slice(1), ["Refund for the damaged grinder", "Grinder arrived with a cracked hopper"]);
    assert.deepEqual(labels(await x.ask(MAYA, "What is held up by T-1?")).slice(1), ["Refund for the damaged grinder", "Goodwill credit after the refund"]);
  });
  it("counts per linked record, ranks by a number, and reads dates", async () => {
    assert.deepEqual((await x.ask(MAYA, "Which customer has the most open tickets?")).aggregates[1].groups, { "Birch & Co": 3, "Juniper Studio": 1, "Old Mill Bakery": 1, "Redwood Labs": 1 });
    assert.equal(labels(await x.ask(MAYA, "What is the biggest order?"))[0], "SO-1006");
    assert.deepEqual(labels(await x.ask(MAYA, "Which orders were placed in October 2026?")).sort(), ["SO-1001", "SO-1002"]);
    assert.equal((await x.ask(MAYA, "Which tickets are overdue?")).aggregates[0].total, 3);
  });
  it("a topic with a date keeps the date condition", async () => {
    assert.equal((await x.ask(MAYA, "tickets opened in December 2026 about the grinder")).evidence.length, 2);
    assert.deepEqual(labels(await x.ask(MAYA, "tickets opened before December 2026 about the grinder"), "ticket"), []);
  });
  it("a name nobody has is said to be missing", async () => {
    const p = await x.ask(MAYA, "How is the Zorbo account doing?");
    assert.match(p.context, /No record named "Zorbo"/);
    assert.equal(p.coverage.complete, false);
  });
  it("the knowledge tree answers from documents, and a closed document is counted but never shown", async () => {
    const q = "What do our policies say about damaged items?";
    assert.match((await x.ask(TOM, q)).context, /From the document "Refund policy".*Damaged items/);
    await owner.query("UPDATE core.document SET acl_groups = '{}' WHERE tenant_id = $1 AND title = 'Refund policy'", [x.tenantId]);
    try {
      const r: any = await x.gateway.searchDocuments(x.token(TOM), { text: "damaged items refund" });
      assert.ok(r.withheld > 0 && !JSON.stringify(r.passages).includes("Refund policy"), JSON.stringify(r));
    } finally { await owner.query("UPDATE core.document SET acl_groups = '{*}' WHERE tenant_id = $1 AND title = 'Refund policy'", [x.tenantId]); }
  });
  it("a document kept in a table follows the access of the record it is about", async () => {
    x.pack.documents.push({ name: "notes", kind: "note", access: "nobody", source: "main", table: "ticket_comments", id: "id", title: "id", text: "body", subject: { type: "ticket", column: "ticket_id" } });
    await indexDocuments({ app, sources: x.sources, tenantId: x.tenantId, embedder: null });
    const find = async (who: string) => { const r: any = await x.gateway.searchDocuments(x.token(who), { text: "depot flooded" }); return [r.passages.length, r.withheld]; };
    assert.deepEqual([await find(MAYA), await find(IVO), await find(TOM)], [[1, 0], [1, 0], [0, 1]]);
    x.pack.documents.pop();
    assert.equal((await indexDocuments({ app, sources: x.sources, tenantId: x.tenantId, embedder: null })).removed, 5);
  });
  it("a metric is computed by its own definition, for a record the person may open", async () => {
    const id = (await x.ask(MAYA, "Tell me about Old Mill Bakery")).evidence[0].id;
    assert.equal((await x.gateway.metric(x.token(MAYA), { id: "lifetime_value", scope: id }) as any).metric.value, 0, "the only order was cancelled");
    assert.notEqual((await x.gateway.metric(x.token("stranger@else.example"), { id: "lifetime_value", scope: id })).status, "ok");
  });
  it("a second system joins the same graph through a connector, with its own access rules", async () => {
    const q = "What contract does Birch & Co have?";
    assert.deepEqual(labels(await x.ask(MAYA, q), "contract"), ["Birch & Co service contract"]);
    const ivo = await x.ask(IVO, q);
    assert.deepEqual([labels(ivo, "contract"), ivo.coverage.withheld], [[], 1]);
    assert.deepEqual(labels(await x.ask(IVO, "Which contracts are there?"), "contract"), ["Juniper Studio service contract"]);
  });
  it("a closed type stays closed even when its connector would open it", async () => {
    const was = x.pack.types.contract.access;
    x.pack.types.contract.access = "nobody";
    try {
      const r: any = await x.gateway.list(x.token(MAYA), { type: "contract" });
      assert.deepEqual([r.total, r.withheld], [0, 3]);
      assert.equal((await x.gateway.find(x.token(MAYA), { text: "Birch service contract", type: "contract" }) as any).matches.length, 0);
    } finally { x.pack.types.contract.access = was; }
  });
  it("text in a question or a person's id never becomes SQL", async () => {
    const bad = "' OR true --";
    assert.equal(((await x.gateway.list(x.token(bad), { type: "ticket" })) as any).total, 0);
    assert.equal(((await x.gateway.list(x.token(MAYA), { type: "ticket", where: { status: bad } })) as any).total, 0);
    await assert.rejects(x.gateway.list(x.token(MAYA), { type: "ticket", where: { 'status" OR true --': "x" } }), /unknown_property/);
    assert.equal(((await x.gateway.find(x.token(MAYA), { text: "%_%" })) as any).matches.length, 0);
  });
  it("a changed row is read live; a deleted row leaves the graph at the next sync", async () => {
    await admin(deskUrl, "UPDATE tickets SET status = 'resolved' WHERE code = 'T-6'");
    assert.equal((await x.ask(MAYA, "How many open tickets are there?")).aggregates[0].total, 5, "no sync needed");
    await admin(deskUrl, "DELETE FROM ticket_comments WHERE id = 5; DELETE FROM tickets WHERE code = 'T-6'");
    const r = await syncPack({ app, sources: x.sources, tenantId: x.tenantId });
    assert.equal(r.removed.records, 2);
    assert.ok(r.removed.links >= 0);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM core.identity WHERE tenant_id = $1 AND type = 'ticket'", [x.tenantId])).rows[0].n, 8);
  });
  it("a source that suddenly returns nothing does not empty the graph", async () => {
    x.pack.types.product.where = "false";
    try { await assert.rejects(syncPack({ app, sources: x.sources, tenantId: x.tenantId }), /product: the source returned no records but 4 are known/); }
    finally { x.pack.types.product.where = undefined; }
  });
  it("over MCP, a person's own signed token decides what comes back", async () => {
    const server = mcpServer({ gateway: x.gateway, secret: SECRET });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
      const list = async (bearer: string) => { const r = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_records", arguments: { type: "contract" } } }) }); return [r.status, r.status === 200 ? ((await r.json()) as any).result.structuredContent.total : null]; };
      assert.deepEqual(await list(x.token(MAYA)), [200, 3]);
      assert.deepEqual(await list(x.token(IVO)), [200, 1]);
      assert.deepEqual(await list("dev"), [401, null], "no fixed bearer unless it was asked for");
      assert.deepEqual(await list(signToken({ tenantId: x.tenantId, subject: MAYA, actor: "a", purpose: "general_lookup" }, "another-secret")), [401, null]);
    } finally { server.close(); }
  });
});

describe("clinic: the same code, another world", () => {
  let x: Live;
  before(async () => { x = await open("clinic"); });
  after(() => x.sources.close());
  it("a doctor sees their own patients and what belongs to them", async () => {
    assert.deepEqual(labels(await x.ask("noor", "Tell me about Alice Moreau"), "prescription"), ["Bisoprolol 2.5 mg"]);
    assert.equal((await x.ask("noor", "Tell me about Chloe Tan")).evidence.length, 0);
    const p = await x.ask("noor", "Which repeat prescriptions are there?");
    assert.ok(p.aggregates[0].total === 2);
  });
  it("one organisation's gateway data is invisible to another", async () => {
    const other = signToken({ tenantId: tenantFor("support-desk"), subject: "noor", actor: "a", purpose: "general_lookup" }, SECRET);
    const id = (await owner.query("SELECT id FROM core.identity WHERE tenant_id = $1 AND type = 'patient' LIMIT 1", [x.tenantId])).rows[0].id;
    assert.notEqual((await x.gateway.readRecord(other, id)).status, "ok");
  });
});
