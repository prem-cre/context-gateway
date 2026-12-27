import type pg from "pg";
import type { ReadResult, Ref } from "./adapter.js";
import { InvalidRequest } from "./errors.js";
import { ONTOLOGY, resolveStep } from "./ontology.js";

export const MAX_STEPS = 4;
/** gt/gte/lt/lte compare numbers with numbers, and strings with strings (so ISO dates like "2026-03-05" compare correctly). */
export type Cond = string | number | boolean | null | { eq?: unknown; ne?: unknown; gt?: number | string; gte?: number | string; lt?: number | string; lte?: number | string; in?: unknown[] };
export type Where = Record<string, Cond>;
export type Step = { link: string; where?: Where };
export type Ident = { id: string; type: string; source_id: string };
export type ReadMany = (refs: Ref[], properties: boolean) => Promise<Map<string, ReadResult>>;
export type Node = { id: string; type: string; properties: Record<string, unknown>; path: string[] };
export type WalkResult = { nodes: Node[]; hops: { link: string; kept: number }[]; withheld: number; truncated: boolean };

const OPS = new Set(["eq", "ne", "gt", "gte", "lt", "lte", "in"]);

/** Shape checks only; needs no database. Throws InvalidRequest. */
export function parseSteps(input: unknown): Step[] {
  if (!Array.isArray(input) || input.length === 0) throw new InvalidRequest("no_steps");
  if (input.length > MAX_STEPS) throw new InvalidRequest("too_many_steps");
  return input.map((s: any) => {
    if (!s || typeof s.link !== "string") throw new InvalidRequest("bad_step");
    if (!resolveStep(s.link)) throw new InvalidRequest(`unknown_link:${s.link.slice(0, 40)}`);
    return { link: s.link, where: s.where === undefined ? undefined : parseWhere(s.where) };
  });
}
/** A filter's shape: property names to a value or to {eq, ne, gt, gte, lt, lte, in}. Throws InvalidRequest. */
export function parseWhere(where: unknown): Where {
  if (!where || typeof where !== "object" || Array.isArray(where)) throw new InvalidRequest("bad_filter");
  const plain = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);
  for (const cond of Object.values(where)) {
    if (cond !== null && typeof cond === "object") {
      const e = Object.entries(cond as object);
      if (Array.isArray(cond) || !e.length || e.some(([k, v]) => !OPS.has(k) || (k === "in" ? !Array.isArray(v) || !v.every(plain) : !plain(v)))) throw new InvalidRequest("bad_filter");
    } else if (!plain(cond)) throw new InvalidRequest("bad_filter");
  }
  return where as Where;
}

/** Checks each step follows from the previous node type and that filters name real properties. Returns the type after each step. */
export function checkChain(startType: string, steps: Step[]): string[] {
  let cur = startType;
  return steps.map((s) => {
    const r = resolveStep(s.link)!;
    if (r.from !== cur) throw new InvalidRequest(`step_mismatch:${s.link}`);
    cur = r.to;
    for (const k of Object.keys(s.where ?? {}))
      if (!ONTOLOGY.types[cur].props.includes(k)) throw new InvalidRequest(`unknown_property:${k.slice(0, 40)}`);
    return cur;
  });
}

/** "domain/cluster" strings, 1 to 50 of them. Throws InvalidRequest. */
export function parseScope(input: unknown): string[] | undefined {
  if (input === undefined || input === null) return undefined;
  const cl = (input as any)?.clusters;
  if (!Array.isArray(cl) || cl.length === 0 || cl.length > 50 || cl.some((x) => typeof x !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(x)))
    throw new InvalidRequest("bad_scope");
  return cl as string[];
}

export function matches(props: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([k, cond]) => {
    const v = props[k];
    if (cond === null || typeof cond !== "object") return v === cond;
    // a value of a different kind than the bound (a missing date, a number against a string) never matches
    const ord = (c: unknown, ok: (d: number) => boolean) => c === undefined
      || (typeof v === "number" && typeof c === "number" && ok(v - c))
      || (typeof v === "string" && typeof c === "string" && ok(v < c ? -1 : v > c ? 1 : 0));
    return (cond.eq === undefined || v === cond.eq) && (cond.ne === undefined || v !== cond.ne)
      && ord(cond.gt, (d) => d > 0) && ord(cond.gte, (d) => d >= 0) && ord(cond.lt, (d) => d < 0) && ord(cond.lte, (d) => d <= 0)
      && (cond.in === undefined || cond.in.includes(v));
  });
}

// One set-based query per hop for the whole frontier (not one query per node, and not one WITH RECURSIVE
// for the whole walk): permission has to be decided between hops, and only the module can decide it.
const OUT = `SELECT l.from_id AS parent, i.id, i.type, i.source_id FROM core.link l
  JOIN core.identity i ON i.tenant_id = l.tenant_id AND i.id = l.to_id
  WHERE l.type = $1 AND l.from_id = ANY($2::uuid[]) AND ($4::text[] IS NULL OR i.domain || '/' || i.cluster = ANY($4))
  ORDER BY i.id LIMIT $3`;
const IN = `SELECT l.to_id AS parent, i.id, i.type, i.source_id FROM core.link l
  JOIN core.identity i ON i.tenant_id = l.tenant_id AND i.id = l.from_id
  WHERE l.type = $1 AND l.to_id = ANY($2::uuid[]) AND ($4::text[] IS NULL OR i.domain || '/' || i.cluster = ANY($4))
  ORDER BY i.id LIMIT $3`;

/** Where neighbours come from: one set-based lookup per hop. Postgres link tables by default; the graph projection is another. */
export type Neighbours = (link: string, direction: "out" | "in", parentIds: string[], limit: number, scope?: string[]) =>
  Promise<{ parent: string; id: string; type: string; source_id: string }[]>;

export const sqlNeighbours = (c: pg.PoolClient): Neighbours => async (link, direction, parentIds, limit, scope) =>
  (await c.query(direction === "out" ? OUT : IN, [link, parentIds, limit, scope ?? null])).rows;

/**
 * Walks up to MAX_STEPS hops from `start` (already opened by the caller).
 * Every hop: find neighbours, ask the module whether the asker may open each one, drop the rest and
 * count them as withheld, apply the step's filter on live properties, continue only from what is left.
 * A node appears once, at its shortest depth, so cycles and shared neighbours do not repeat.
 * `scope` ("domain/cluster" strings) limits the walk to those clusters: where to look, never what may be seen.
 */
export async function walk(c: pg.PoolClient, readMany: ReadMany, start: Ident, steps: Step[], maxFanout: number, scope?: string[], neighbours: Neighbours = sqlNeighbours(c)): Promise<WalkResult> {
  checkChain(start.type, steps);
  const visited = new Set([start.id]);
  let frontier: { id: string; path: string[] }[] = [{ id: start.id, path: [start.id] }];
  let withheld = 0, truncated = false, nodes: Node[] = [];
  const hops: WalkResult["hops"] = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i], r = resolveStep(step.link)!, last = i === steps.length - 1;
    const kept: Node[] = [];
    if (frontier.length) {
      const rows = await neighbours(r.link, r.direction, frontier.map((f) => f.id), maxFanout + 1, scope);
      if (rows.length > maxFanout) { truncated = true; rows.length = maxFanout; }
      const parentPath = new Map(frontier.map((f) => [f.id, f.path]));
      const cand = new Map<string, { id: string; type: string; source_id: string; path: string[] }>();
      for (const row of rows) {
        if (visited.has(row.id) || cand.has(row.id)) continue;
        cand.set(row.id, { id: row.id, type: row.type, source_id: row.source_id, path: [...parentPath.get(row.parent)!, row.id] });
      }
      for (const id of cand.keys()) visited.add(id);
      const needProps = last || !!step.where; // intermediate hops only need to know "may open"
      const read = cand.size
        ? await readMany([...cand.values()].map((n) => ({ type: n.type, id: n.id, sourceId: n.source_id })), needProps)
        : new Map<string, ReadResult>();
      for (const n of cand.values()) {
        const res = read.get(n.id);
        if (!res || !res.ok) { withheld++; continue; }
        if (step.where && !matches(res.properties, step.where)) continue;
        kept.push({ id: n.id, type: n.type, properties: needProps ? res.properties : {}, path: n.path });
      }
    }
    hops.push({ link: step.link, kept: kept.length });
    frontier = kept.map((n) => ({ id: n.id, path: n.path }));
    if (last) nodes = kept;
  }
  return { nodes, hops, withheld, truncated };
}

const ORIENT = `SELECT 'out' AS dir, l.type AS link, i.id, i.type, i.source_id FROM core.link l
    JOIN core.identity i ON i.tenant_id = l.tenant_id AND i.id = l.to_id WHERE l.from_id = $1
  UNION ALL
  SELECT 'in', l.type, i.id, i.type, i.source_id FROM core.link l
    JOIN core.identity i ON i.tenant_id = l.tenant_id AND i.id = l.from_id WHERE l.to_id = $1
  LIMIT $2`;

/** What links does this record have, and how many of each can the asker open? */
export async function orientLinks(c: pg.PoolClient, readMany: ReadMany, id: string, maxFanout: number) {
  const rows = (await c.query(ORIENT, [id, maxFanout + 1])).rows;
  const truncated = rows.length > maxFanout;
  if (truncated) rows.length = maxFanout;
  const read = rows.length
    ? await readMany(rows.map((r) => ({ type: r.type, id: r.id, sourceId: r.source_id })), false)
    : new Map<string, ReadResult>();
  const groups = new Map<string, { link: string; direction: "out" | "in"; type: string; count: number }>();
  let withheld = 0;
  for (const r of rows) {
    if (!read.get(r.id)?.ok) { withheld++; continue; }
    const name = r.dir === "out" ? r.link : ONTOLOGY.links[r.link].inverse;
    const g = groups.get(name) ?? groups.set(name, { link: name, direction: r.dir, type: r.type, count: 0 }).get(name)!;
    g.count++;
  }
  return { links: [...groups.values()].sort((a, b) => a.link.localeCompare(b.link)), withheld, truncated };
}
