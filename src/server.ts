import http from "node:http";
import type { Gateway } from "./gateway.js";
import { InvalidRequest } from "./errors.js";
import { AuthError } from "./token.js";

const json = (res: http.ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const ch of req) {
    n += (ch as Buffer).length;
    if (n > 64 * 1024) throw new InvalidRequest("body_too_large");
    chunks.push(ch as Buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString() || "null") ?? {}; } catch { throw new InvalidRequest("bad_json"); }
}

/** getGateway is a function so tests and the demo can swap the gateway between requests. */
export function createServer(getGateway: () => Gateway) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const p = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      const get = req.method === "GET", post = req.method === "POST";
      const known = (get && ((p[0] === "records" && p.length === 2) || (p[0] === "orient" && p.length <= 2) || (p[0] === "metrics" && p.length === 2)))
        || (post && p.length === 1 && (p[0] === "traverse" || p[0] === "aggregate" || p[0] === "runs"));
      if (!known) return json(res, 404, { error: "not_found" });
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      if (!token) return json(res, 401, { error: "unauthorized" });

      const gw = getGateway();
      const body = post ? await readJson(req) : undefined;
      const r =
        p[0] === "records" ? await gw.readRecord(token, p[1])
        : p[0] === "orient" ? await gw.orient(token, p[1])
        : p[0] === "metrics" ? await gw.metric(token, { id: p[1], scope: url.searchParams.get("scope") ?? "" })
        : p[0] === "traverse" ? await gw.traverse(token, body)
        : p[0] === "runs" ? await gw.recordRun(token, body)   // an agent runtime reports a finished run for the memory learner
        : await gw.aggregate(token, body);
      return json(res, r.status === "ok" ? 200 : r.status === "denied" ? 403 : 503, r);
    } catch (e) {
      if (e instanceof AuthError) return json(res, 401, { error: "unauthorized" });
      if (e instanceof InvalidRequest) return json(res, 400, { error: "invalid_request", message: e.message });
      console.error("request failed:", (e as Error).message); // internals stay in the log
      return json(res, 500, { error: "internal_error" });
    }
  });
}
