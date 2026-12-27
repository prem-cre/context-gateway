import http from "node:http";
import https from "node:https";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { Gateway } from "./gateway.js";
import { InvalidRequest } from "./errors.js";
import { signToken, verifyToken } from "./token.js";
import { ONTOLOGY } from "./ontology.js";
import { ContextRouter } from "./context.js";
import { advise } from "./decide/policy.js";

/**
 * The gateway as an MCP server (Streamable HTTP, JSON responses).
 *
 * Who is asking: the bearer is a signed person token (token.ts), so every tool call runs with that person's rights.
 * For local use, `dev` names one fixed bearer and the person it stands for.
 */
export type McpIdentity = { tenantId: string; subject: string; actor?: string };
export type McpOpts = { gateway: Gateway; secret: string; dev?: { bearer: string; identity: McpIdentity }; tls?: { key: Buffer; cert: Buffer } };

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const FIELDS = { type: "array", items: { type: "string" }, description: "Optional. Only these properties of each record (keeps results small). Without it, long text is clipped when there are many records." };
const SCOPE = { type: "object", description: "Optional. Limit the walk to clusters: {\"clusters\": [\"domain/cluster\"]}.", properties: { clusters: { type: "array", items: { type: "string" } } } };
const STEPS = {
  type: "array", description: "1 to 4 hops. Each step follows one link name from the ontology; where filters the records reached on live properties, e.g. {\"status\":\"active\",\"pending_days\":{\"gt\":7}}; dates compare as YYYY-MM-DD text, e.g. {\"created_at\":{\"gte\":\"2026-03-01\",\"lte\":\"2026-03-31\"}}.",
  items: { type: "object", properties: { link: { type: "string" }, where: { type: "object" } }, required: ["link"] },
};

// Plain JSON Schema: no additionalProperties (some models' function declarations reject it).
const spec = (types: string[]) => {
  const type = types.length ? { type: "string", enum: types } : { type: "string" };
  return [
  { name: "get_context", description: "START HERE for any question about the organisation's records, people or documents. Ask the question in plain words. The gateway decides what to look up (records, counts, dates, links between records, documents, records related in meaning) and returns ONE numbered evidence package with 'No ...' findings stated explicitly. Answer only from it and cite the [n] markers. advice.action says what to do next: 'answer' means the package is enough, so do not call get_context again; 'drill_down' names the tools for what is missing. Read-only.",
    inputSchema: { type: "object", properties: { question: { type: "string", description: "The question, in the user's own words." }, focus_id: { type: "string", description: "Optional. Id of the record the person is looking at, from an earlier result." } }, required: ["question"] } },
  { name: "orient", description: "With no id: the ontology, i.e. the record types that exist, how many of each, their properties, and the link names. With an id: that record's links and how many of each. Read-only.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "A record id from find_records or a previous result." } } } },
  { name: "find_records", description: "Find records by name or code. Returns ids to use with the other tools. Read-only.",
    inputSchema: { type: "object", properties: { text: { type: "string" }, type, limit: { type: "integer" }, match: { type: "string", enum: ["all", "any"], description: "all = every word must match; default tries all words, then any word." }, fields: FIELDS }, required: ["text"] } },
  { name: "list_records", description: "All records of one type that match a filter, with an exact total, optionally grouped or sorted. Use it for questions with no starting record, e.g. how many open tickets by priority. Read-only.",
    inputSchema: { type: "object", properties: { type, where: { type: "object", description: "Property filters, e.g. {\"status\":\"open\",\"total\":{\"gt\":100}}. Operators: eq, ne, gt, gte, lt, lte, in." }, group_by: { type: "string" }, order_by: { type: "string" }, direction: { type: "string", enum: ["asc", "desc"] }, limit: { type: "integer" }, fields: FIELDS }, required: ["type"] } },
  { name: "find_similar", description: "Find records that mean the same as the text even when they use other words. Unavailable when no embedding model is set up. Read-only.",
    inputSchema: { type: "object", properties: { text: { type: "string", description: "What the records should be about, in plain words." }, type, limit: { type: "integer" }, fields: FIELDS }, required: ["text"] } },
  { name: "search_documents", description: "Search what documents say: passages found by words and by meaning, best first, each with its document title and page. Give subject_id to search only one record's documents. Read-only.",
    inputSchema: { type: "object", properties: { text: { type: "string", description: "The question or the words to look for." }, subject_id: { type: "string", description: "Optional. Id of the record whose documents to search." }, limit: { type: "integer" } }, required: ["text"] } },
  { name: "read_record", description: "Read one record's properties by id. Read-only.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  { name: "traverse", description: "Walk links from a record and return the records reached, with their properties and the path taken. Reports withheld and complete. Read-only.",
    inputSchema: { type: "object", properties: { start: { type: "string" }, steps: STEPS, scope: SCOPE, fields: FIELDS }, required: ["start", "steps"] } },
  { name: "aggregate", description: "Count or sum a property over the records a walk reaches, optionally grouped. Reports withheld and complete. Read-only.",
    inputSchema: { type: "object", properties: { start: { type: "string" }, steps: STEPS, fn: { type: "string", enum: ["count", "sum"] }, field: { type: "string" }, group_by: { type: "string" }, scope: SCOPE }, required: ["start", "steps", "fn"] } },
  { name: "get_metric", description: "A governed number for one record, computed by the definition its owner approved (see metrics in orient). Prefer it over adding up records yourself. Read-only.",
    inputSchema: { type: "object", properties: { metric: { type: "string" }, id: { type: "string", description: "The record to measure." } }, required: ["metric", "id"] } },
  { name: "recall_memory", description: "What the gateway has learned that helps with a question: this person's stated preferences and vocabulary, plus lessons from earlier graded runs. get_context already includes these as [m1], [m2] ... Hints, never facts. Read-only.",
    inputSchema: { type: "object", properties: { text: { type: "string", description: "The question or topic, in plain words." }, limit: { type: "integer" } }, required: ["text"] } },
  ];
};
/** The tools, with the type names of the ontology being served. */
export const tools = () => spec(Object.keys(ONTOLOGY.types));
export const TOOL_NAMES = spec([]).map((t) => t.name);

const BUDGET = 90_000; // bytes of JSON per result; the result is sent twice (text and structured)

/** Keeps a result inside the budget: selects fields, clips long text when many records, then drops records from the end and says so. */
export function fitResult<T extends object>(input: T, fields?: unknown, budget = BUDGET): T {
  const body = input as T & Record<string, any>;
  const key = Array.isArray(body.results) ? "results" : Array.isArray(body.matches) ? "matches" : null;
  if (!key) return body;
  const total = (body[key] as any[]).length;
  const want = Array.isArray(fields) ? new Set(fields.filter((f): f is string => typeof f === "string")) : null;
  let items = (body[key] as any[]).map((n) => {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(n.properties ?? {})) {
      if (want && want.size && !want.has(k)) continue;
      props[k] = !want?.size && total > 25 && typeof v === "string" && v.length > 200 ? v.slice(0, 200) + "…" : v;
    }
    return { ...n, properties: props };
  });
  const make = (list: any[]) => ({ ...body, [key]: list, ...(list.length < total ? { total, returned: list.length, omitted: total - list.length } : {}) });
  while (items.length > 1 && JSON.stringify(make(items)).length > budget) items = items.slice(0, Math.max(1, Math.floor(items.length * 0.8)));
  return make(items) as T;
}

/** The agent should see the record types this organisation really has, not every type the ontology knows. */
function presentOverview<T extends object>(input: T): T {
  const body = input as T & { counts?: Record<string, number>; ontology?: any };
  const have = body.counts && Object.keys(body.counts).length ? new Set(Object.keys(body.counts)) : null;
  if (!have || !body.ontology) return body;
  const types = Object.fromEntries(Object.entries(body.ontology.types as Record<string, unknown>).filter(([t]) => have.has(t)));
  const links = Object.fromEntries(Object.entries(body.ontology.links as Record<string, { from: string; to: string }>).filter(([, l]) => have.has(l.from) && have.has(l.to)));
  return { ...body, ontology: { ...body.ontology, types, links } };
}

export async function callTool(o: { gateway: Gateway; secret: string; identity: McpIdentity }, name: string, a: Record<string, unknown>) {
  const { tenantId, subject, actor } = o.identity;
  const token = signToken({ tenantId, subject, actor: actor ?? "agent.mcp", purpose: "general_lookup", ttlSeconds: 60 }, o.secret);
  const g = o.gateway;
  switch (name) {
    case "orient": return presentOverview(await g.orient(token, typeof a.id === "string" ? a.id : undefined));
    case "get_context": {
      if (typeof a.question !== "string" || !a.question.trim() || a.question.length > 1000) throw new InvalidRequest("bad_question");
      const router = new ContextRouter({ gateway: g, token: () => signToken({ tenantId, subject, actor: actor ?? "agent.mcp", purpose: "general_lookup", ttlSeconds: 60 }, o.secret) });
      const pkg = await router.get(a.question, { focus: typeof a.focus_id === "string" ? a.focus_id : undefined });
      if (pkg.context.length > 60_000) { pkg.context = pkg.context.slice(0, 60_000) + "\n… (clipped)"; pkg.coverage.notes.push("context clipped to fit the result size limit"); pkg.coverage.complete = false; }
      pkg.advice = advise(a.question, pkg);   // answer now, or drill down with which tools (decision layer, no model call)
      return pkg;
    }
    case "find_records": return fitResult(await g.find(token, { text: a.text, type: a.type, limit: a.limit, match: a.match }), a.fields);
    case "find_similar": return fitResult(await g.similar(token, { text: a.text, type: a.type, limit: a.limit }), a.fields);
    case "list_records": return fitResult(await g.list(token, { type: a.type, where: a.where, groupBy: a.group_by, orderBy: a.order_by === undefined ? undefined : { prop: a.order_by, dir: a.direction }, limit: a.limit }), a.fields);
    case "get_metric": return g.metric(token, { id: String(a.metric ?? ""), scope: String(a.id ?? "") });
    case "search_documents": return fitResult(await g.searchDocuments(token, { text: a.text, subject: a.subject_id, limit: a.limit }));
    case "read_record": return g.readRecord(token, String(a.id ?? ""));
    case "traverse": return fitResult(await g.traverse(token, { start: a.start, steps: a.steps, scope: a.scope }), a.fields);
    case "aggregate": return g.aggregate(token, { start: a.start, steps: a.steps, fn: a.fn, field: a.field, groupBy: a.group_by, scope: a.scope });
    case "recall_memory": return g.recall(token, { text: a.text, limit: a.limit });
    default: throw new InvalidRequest("unknown_tool");
  }
}

const result = (structured: unknown, isError = false) => ({
  content: [{ type: "text", text: JSON.stringify(structured) }],
  ...(typeof structured === "object" && structured !== null && !Array.isArray(structured) ? { structuredContent: structured } : {}),
  isError,
});

/** The person behind the bearer, or null. A person token is checked in full; the dev bearer is compared in constant time. */
function identify(header: string | undefined, o: McpOpts): McpIdentity | null {
  const bearer = /^Bearer (.+)$/.exec(header ?? "")?.[1];
  if (!bearer) return null;
  const same = (x: string, y: string) => timingSafeEqual(createHash("sha256").update(x).digest(), createHash("sha256").update(y).digest());
  if (o.dev && same(bearer, o.dev.bearer)) return o.dev.identity;
  try { const c = verifyToken(bearer, o.secret); return { tenantId: c.tenantId, subject: c.subject, actor: c.actor }; } catch { return null; }
}

export function mcpServer(o: McpOpts) {
  const handler: http.RequestListener = async (req, res) => {
    const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      const payload = body === undefined ? "" : JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...headers });
      res.end(payload);
    };
    try {
      if (req.method === "GET" && req.url === "/health") return send(200, { status: "ok" });
      if (req.method !== "POST" || req.url?.split("?")[0] !== "/mcp") return send(404, {});
      const identity = identify(req.headers.authorization, o);
      if (!identity) return send(401, { error: "unauthorized" });
      const chunks: Buffer[] = [];
      for await (const c of req) { chunks.push(c as Buffer); if (Buffer.concat(chunks).length > 1_000_000) return send(413, {}); }
      const msg = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      const id = msg.id ?? null;
      const rpc = (r: unknown) => send(200, { jsonrpc: "2.0", id, result: r });
      const rpcError = (code: number, message: string) => send(200, { jsonrpc: "2.0", id, error: { code, message } });
      switch (msg.method) {
        case "initialize": {
          const asked = msg.params?.protocolVersion;
          return send(200, { jsonrpc: "2.0", id, result: {
            protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
            capabilities: { tools: {} }, serverInfo: { name: "context-gateway", version: "0.5" } } }, { "Mcp-Session-Id": randomUUID().replaceAll("-", "") });
        }
        case "notifications/initialized": res.writeHead(202, { "content-length": "0" }); return void res.end();
        case "ping": return rpc({});
        case "tools/list": return rpc({ tools: tools() });
        case "tools/call": {
          const name = String(msg.params?.name ?? "");
          if (!TOOL_NAMES.includes(name)) return rpcError(-32602, "unknown tool");
          try { return rpc(result(await callTool({ gateway: o.gateway, secret: o.secret, identity }, name, msg.params?.arguments ?? {}))); }
          catch (e) {
            // Bad arguments are a result the model can read and correct, not a protocol failure.
            if (e instanceof InvalidRequest) return rpc(result({ error: "invalid_request", detail: e.message }, true));
            console.error("tool failed", name, e);
            return rpc(result({ error: "unavailable" }, true));
          }
        }
        default: return rpcError(-32601, "method not found");
      }
    } catch (e) { console.error("mcp request failed", e); send(400, { error: "bad request" }); }
  };
  return o.tls ? https.createServer(o.tls, handler) : http.createServer(handler);
}
