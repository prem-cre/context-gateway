// cgw: the command line of the gateway. `npm run cgw -- help`
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { PostgresConnector } from "./connectors/postgres.js";
import { ContextRouter } from "./context.js";
import { APP_URL, pool } from "./db.js";
import { certify, draftPack } from "./draft.js";
import { openEmbedder } from "./embed.js";
import { Gateway } from "./gateway.js";
import { openGraph } from "./graph/engine.js";
import { mcpServer } from "./mcp.js";
import { migrate } from "./migrate.js";
import { ONTOLOGY, SNAPSHOT, useOntology } from "./ontology.js";
import { loadPack, PackError, toOntology, type Pack } from "./pack.js";
import { indexDocuments, Sources, syncPack, tenantFor } from "./runtime.js";
import { signToken } from "./token.js";
import { indexVectors } from "./vectors.js";

const HELP = `cgw: permission-checked company context for AI agents

  init      --url-env SOURCE_DATABASE_URL [--name my-company] [--schemas public,sales] [--out pack.yaml]
              read the database's schema and draft a pack (deterministic, no model call)
  check     [--pack pack.yaml]            find mistakes in a pack and say what is still open
  certify   <name ...> | --all            mark types and links as reviewed; only certified ones are served
  sync      [--allow-empty]               load ids and links, then documents and meaning vectors
  ask       "<question>" --as <person>    show the evidence package an agent would get
  token     --as <person> [--hours 8]     a signed token for one person, for an MCP client
  serve     [--port 8790] [--dev-as <person>]   the MCP server at /mcp

  Every command takes --pack (default pack.yaml) and --tenant (default: made from the pack's name).
  --drafts includes entries that are not certified yet (init, check and trying things out; not for real use).

Environment: OWNER_DATABASE_URL and APP_DATABASE_URL (the gateway's own database), GATEWAY_SECRET (signs person tokens),
the variables your pack names for its sources, EMBEDDINGS=local for meaning search, GRAPH_ENGINE=age|neo4j to use a graph engine.`;

const [cmd = "help", ...argv] = process.argv.slice(2);
const flag = (k: string) => argv.includes(`--${k}`);
const opt = (k: string) => { const i = argv.indexOf(`--${k}`), v = i < 0 ? undefined : argv[i + 1]; if (i >= 0 && (v === undefined || v.startsWith("--"))) throw new Error(`--${k} needs a value`); return v; };
const VALUED = new Set(["pack", "tenant", "url-env", "name", "schemas", "out", "as", "hours", "port", "dev-as"]);
const words = argv.filter((x, i) => !x.startsWith("--") && !(argv[i - 1]?.startsWith("--") && VALUED.has(argv[i - 1].slice(2))));
const file = () => opt("pack") ?? "pack.yaml";
const secret = () => { const s = process.env.GATEWAY_SECRET; if (!s || s.length < 32) throw new Error("set GATEWAY_SECRET to a random string of at least 32 characters (openssl rand -hex 32)"); return s; };
const person = (k = "as") => { const p = opt(k); if (!p) throw new Error(`--${k} <person> is required: the id your access rules compare with :subject`); return p; };

async function open(): Promise<{ pack: Pack; tenantId: string; sources: Sources }> {
  const pack = loadPack(file());
  useOntology(toOntology(pack, { drafts: flag("drafts") }));
  if (!Object.keys(ONTOLOGY.types).length) throw new Error("no type in this pack is certified yet. Review it, then run: cgw certify --all (or add --drafts to try it out)");
  return { pack, tenantId: opt("tenant") ?? process.env.TENANT_ID ?? tenantFor(pack.name), sources: await Sources.open(pack) };
}
const embedder = () => openEmbedder();
const gatewayFor = (sources: Sources, app: ReturnType<typeof pool>) => new Gateway(app, sources, secret(), { metrics: sources, embedder: embedder() ?? undefined, ...(process.env.GRAPH_ENGINE ? { graph: openGraph() } : {}) });

const commands: Record<string, () => Promise<void>> = {
  help: async () => console.log(HELP),

  init: async () => {
    const env = opt("url-env") ?? "SOURCE_DATABASE_URL", url = process.env[env], out = opt("out") ?? file();
    if (!url) throw new Error(`set ${env} to a connection string for the database to read (a read-only login is enough)`);
    if (existsSync(out)) throw new Error(`${out} already exists. Your edits are in it, so it is not overwritten: use --out for a new draft`);
    const empty = { types: {}, links: {}, metrics: {}, documents: [], sources: {} } as unknown as Pack, con = new PostgresConnector(pool(url), empty, "main");
    try {
      const { yaml, report: r } = draftPack(await con.introspect({ schemas: opt("schemas")?.split(",") }), { name: opt("name") ?? "my-company", source: "main", urlEnv: env });
      writeFileSync(out, yaml);
      console.log(`${out}: ${r.types} record types and ${r.links} links drafted${r.guessed ? ` (${r.guessed} of the links are not declared in the database; each was confirmed in the data)` : ""}.`);
      const say = (title: string, list: string[]) => { if (list.length) console.log(`\n${title}\n${list.map((x) => `  ${x}`).join("\n")}`); };
      say("Left out because the name looks like a secret:", r.hidden);
      say("Tables left out:", r.skipped);
      say("Columns that look like links but were not used:", r.unlinked);
      console.log(`\nNext: open ${out}, decide who may open each type (all ${r.closed} start closed), then run check and certify.`);
    } finally { await con.close(); }
  },

  check: async () => {
    const p = loadPack(file()), t = Object.entries(p.types), l = Object.entries(p.links), done = (x: [string, { status: string }][]) => x.filter(([, v]) => v.status === "certified").length;
    console.log(`${file()} is valid: ${done(t)} of ${t.length} types and ${done(l)} of ${l.length} links are certified, ${Object.keys(p.metrics).length} metrics, ${p.documents.length} document sets.`);
    const closed = t.filter(([, v]) => v.access === "nobody").map(([n]) => n), open = t.filter(([, v]) => v.access === "everyone").map(([n]) => n);
    if (closed.length) console.log(`Closed to everyone (access: nobody): ${closed.join(", ")}`);
    if (open.length) console.log(`Open to everyone in the organisation: ${open.join(", ")}`);
    const cut = l.filter(([, v]) => v.status === "certified" && [v.from, v.to].some((x) => p.types[x].status !== "certified")).map(([n]) => n);
    if (cut.length) console.log(`Certified links that are not served because one end is still a draft: ${cut.join(", ")}`);
  },

  certify: async () => {
    if (!words.length && !flag("all")) throw new Error("name the types and links to certify, or use --all");
    loadPack(file()); // never certify inside a broken file
    const doc = parseDocument(readFileSync(file(), "utf8")), all = [...Object.keys((doc.toJS().types ?? {})), ...Object.keys((doc.toJS().links ?? {}))];
    const unknown = words.filter((w) => !all.includes(w));
    if (unknown.length) throw new Error(`not in this pack: ${unknown.join(", ")}`);
    const done = certify(doc, flag("all") ? "all" : words);
    writeFileSync(file(), doc.toString({ lineWidth: 160, flowCollectionPadding: false }));
    console.log(done.length ? `certified: ${done.join(", ")}` : "nothing to do: already certified");
  },

  sync: async () => {
    const applied = await migrate();
    if (applied.length) console.log(`database: ${applied.length} migrations applied`);
    const { tenantId, sources } = await open(), app = pool(APP_URL);
    try {
      console.log("records and links");
      const r = await syncPack({ app, sources, tenantId, allowEmpty: flag("allow-empty"), log: console.log });
      if (Object.keys(r.rejected).length) console.log(`  not linked: ${Object.entries(r.rejected).map(([k, n]) => `${n} ${k.replace(/_/g, " ")}`).join(", ")}`);
      const e = embedder();
      if (sources.pack.documents.length) { console.log("documents"); const d = await indexDocuments({ app, sources, tenantId, embedder: e, log: console.log }); console.log(`  ${d.stored} stored, ${d.unchanged} unchanged, ${d.removed} removed${d.unreadable.length ? `, not readable: ${d.unreadable.join(", ")}` : ""}`); }
      if (e) { console.log("meaning index"); const v = await indexVectors({ app, tenantId, adapter: sources.indexer(), embedder: e }); console.log(`  ${v.embedded} embedded, ${v.unchanged} unchanged`); }
      if (process.env.GRAPH_ENGINE) {
        const g = openGraph(), c = await app.connect();
        try { await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]); const n = await g.project(c, tenantId); await c.query("COMMIT"); console.log(`graph engine\n  ${n.nodes} nodes, ${n.rels} links`); }
        finally { c.release(); await g.close(); }
      }
      console.log(`done in ${(r.ms / 1000).toFixed(1)} s`);
    } finally { await sources.close(); await app.end(); }
  },

  ask: async () => {
    if (!words[0]) throw new Error('usage: cgw ask "<question>" --as <person>');
    const subject = person(), { tenantId, sources } = await open(), app = pool(APP_URL);
    try {
      const gateway = gatewayFor(sources, app);
      const pkg = await new ContextRouter({ gateway, token: () => signToken({ tenantId, subject, actor: "cli", purpose: "general_lookup", ttlSeconds: 60 }, secret()) }).get(words.join(" "));
      console.log(pkg.context);
      console.log(`\nhow: ${pkg.plan.join("; ") || "nothing to look up"}\ncomplete: ${pkg.coverage.complete}${pkg.coverage.notes.length ? ` (${pkg.coverage.notes.join("; ")})` : ""}`);
    } finally { await sources.close(); await app.end(); if (process.env.GRAPH_ENGINE) process.exit(0); }
  },

  token: async () => {
    const pack = loadPack(file()), hours = Number(opt("hours") ?? 8);
    if (!(hours > 0 && hours <= 24)) throw new Error("--hours must be between 0 and 24");
    console.log(signToken({ tenantId: opt("tenant") ?? process.env.TENANT_ID ?? tenantFor(pack.name), subject: person(), actor: "agent.mcp", purpose: "general_lookup", ttlSeconds: Math.round(hours * 3600) }, secret()));
  },

  serve: async () => {
    const { tenantId, sources, pack } = await open(), app = pool(APP_URL), gateway = gatewayFor(sources, app), port = Number(opt("port") ?? 8790);
    const dev = opt("dev-as");
    // a fixed bearer is for one person on one machine, so that mode only listens locally
    const host = dev ? "127.0.0.1" : process.env.HOST ?? "0.0.0.0";
    mcpServer({ gateway, secret: secret(), ...(dev ? { dev: { bearer: "dev", identity: { tenantId, subject: dev } } } : {}) }).listen(port, host, () =>
      console.log(`${pack.name}: ${Object.keys(ONTOLOGY.types).length} types, ${Object.keys(ONTOLOGY.links).length} links, ontology ${SNAPSHOT.slice(0, 12)}\nMCP server on http://${dev ? "localhost" : host}:${port}/mcp${dev ? `\nDevelopment mode: the bearer "dev" acts as ${dev}` : ""}`));
  },
};

const run = Object.hasOwn(commands, cmd) ? commands[cmd] : undefined;
if (!run) { console.error(`unknown command "${cmd}"\n\n${HELP}`); process.exit(2); }
try { await run(); } catch (e) { console.error(e instanceof PackError ? e.message : `error: ${(e as Error).message}`); process.exit(1); }
