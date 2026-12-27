import type pg from "pg";
import { withTenant } from "../db.js";
import { vectorLiteral, type Embedder, type Reranker } from "../embed.js";
import { analyse } from "../context.js";
import { ONTOLOGY, resolveStep } from "../ontology.js";
import type { ReadMany } from "../walk.js";
import { InvalidRequest } from "../errors.js";
import { appendLedger } from "../ledger.js";
import type { Claims } from "../token.js";
import { businessState, contentHash, instructionToAi, keyHash, mayReplace, normalize, scrub, termOk } from "./guard.js";
import { mayHoldMemory, type Extractor } from "./extract.js";
import type { Hint, RecallBody } from "./hints.js";
import { lessonsFromRuns, type Citations, type Cue, type GradedRun, type GradeSource, type MemoryKind, type Outcome, type PromotionRule, type Proposal, type RunStep } from "./lessons.js";

// The memory store: run traces in, memories out, on the gateway's own Postgres. Every function here runs inside a
// transaction that already has the tenant set (row-level security scopes every statement), except learn(), which
// opens its own short transactions so a slow model call never holds one open.

export const KINDS: MemoryKind[] = ["procedure", "pitfall", "tool_card", "discovery", "preference", "vocabulary"];
/** A memory not used for this long expires; every verified use pushes the date out again (GitHub Copilot's rule). */
export const EXPIRY_DAYS = 90;
/**
 * When an unused memory expires: pinned (a person marked it important) never; reviewed by a person after a year; backed
 * by three or more runs or used ten or more times after half a year; otherwise after 90 days. Every use starts it again.
 * Expiry only fades a memory: pinned ones still go stale, are superseded and are erased.
 */
const expires = (pinned = "pinned") => `CASE WHEN ${pinned} THEN NULL WHEN trust_tier = 'reviewed' THEN now() + interval '365 days'
  WHEN support >= 3 OR use_count >= 10 THEN now() + interval '180 days' ELSE now() + interval '${EXPIRY_DAYS} days' END`;
const refreshed = `CASE WHEN pinned THEN NULL ELSE greatest(coalesce(valid_until, now()), ${expires("false")}) END`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---- run traces (the context graph's agent_run episodes) ----

export type RunStepInput = RunStep & { output?: string };
export type RunInput = {
  question: string; answer?: string; steps: RunStepInput[]; about: string[]; at?: string;
  turns?: number; tokens?: number; outcome?: Outcome; gradeSource?: GradeSource; feedback?: string;
  /** What the runtime decided for this run (route, model tier, tools offered, budget, blocked calls): decision-model training data. */
  decisions?: Record<string, unknown>;
};

/** Shape checks for a run reported by an agent runtime. Throws InvalidRequest. */
export function parseRun(input: unknown): RunInput {
  const r = input as any;
  if (!r || typeof r !== "object" || Array.isArray(r)) throw new InvalidRequest("bad_run");
  if (typeof r.question !== "string" || !r.question.trim() || r.question.length > 4000) throw new InvalidRequest("bad_question");
  const steps = r.steps ?? [];
  if (!Array.isArray(steps) || steps.length > 100) throw new InvalidRequest("bad_steps");
  const ids = (v: unknown, n: number) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && UUID.test(x)).slice(0, n) : []);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : undefined);
  return {
    question: r.question,
    answer: typeof r.answer === "string" ? r.answer : undefined,
    steps: steps.map((s: any) => {
      if (!s || typeof s.tool !== "string" || !/^[\w.:-]{1,64}$/.test(s.tool)) throw new InvalidRequest("bad_step");
      return {
        tool: s.tool, args: s.args && typeof s.args === "object" && !Array.isArray(s.args) ? s.args : undefined,
        ok: typeof s.ok === "boolean" ? s.ok : !s.error, error: typeof s.error === "string" ? s.error : undefined,
        records: ids(s.records, 200), output: typeof s.output === "string" ? s.output : undefined,
      };
    }),
    about: ids(r.about, 50),
    at: typeof r.at === "string" && !Number.isNaN(Date.parse(r.at)) ? new Date(r.at).toISOString() : undefined,
    turns: num(r.turns), tokens: num(r.tokens),
    outcome: ["correct", "wrong", "partial"].includes(r.outcome) ? r.outcome : undefined,
    gradeSource: ["eval", "check", "person"].includes(r.gradeSource) ? r.gradeSource : undefined,
    feedback: typeof r.feedback === "string" ? r.feedback.slice(0, 1000) : undefined,
    decisions: r.decisions && typeof r.decisions === "object" && !Array.isArray(r.decisions) && JSON.stringify(r.decisions).length <= 8000 ? r.decisions : undefined,
  };
}

/** Arguments are kept small and scrubbed: strings clipped, secrets and personal data redacted, nesting limited. */
function cleanArgs(args: Record<string, unknown>): Record<string, unknown> {
  const walk = (v: unknown, depth: number): unknown =>
    typeof v === "string" ? scrub(v.slice(0, 500)).text
    : typeof v === "number" || typeof v === "boolean" || v === null ? v
    : Array.isArray(v) ? (depth < 4 ? v.slice(0, 20).map((x) => walk(x, depth + 1)) : undefined)
    : v && typeof v === "object" && depth < 4 ? Object.fromEntries(Object.entries(v).slice(0, 20).map(([k, x]) => [k.slice(0, 60), walk(x, depth + 1)]))
    : undefined;
  const out = walk(args, 0) as Record<string, unknown>;
  return JSON.stringify(out).length > 4000 ? { truncated: true } : out;
}

/**
 * Records one agent run as a context-graph episode (kind agent_run) with its trace, the records it was about (anchor
 * role 'subject') and the records its tools returned ('evidence'), and its grade if it came with one. Tool output text
 * is scanned for instructions aimed at an AI (flagged) and then dropped: it is never stored.
 */
export async function recordRun(c: pg.PoolClient, tenantId: string, who: { subject: string; actor: string; purpose?: string }, run: RunInput): Promise<{ id: string; flags: string[] }> {
  const flags = new Set<string>();
  const steps = run.steps.map((s) => {
    if (s.output && instructionToAi(s.output)) flags.add("instruction_in_tool_output");
    const error = s.error ? scrub(s.error).text.slice(0, 300) : undefined;
    return { tool: s.tool, ...(s.args ? { args: cleanArgs(s.args) } : {}), ok: s.ok, ...(error ? { error } : {}), ...(s.records?.length ? { records: s.records } : {}) };
  });
  const q = scrub(run.question), a = run.answer ? scrub(run.answer.slice(0, 4000)) : null;
  if (q.found.length || a?.found.length) flags.add("personal_data_redacted");
  const id = (await c.query(
    `INSERT INTO cg.episode (tenant_id, kind, occurred_at, channel, source_artifact, visibility)
     VALUES ($1, 'agent_run', $2, $3, 'gateway:record_run', 'attendees') RETURNING id`, [tenantId, run.at ?? new Date().toISOString(), who.actor])).rows[0].id as string;
  await c.query(
    `INSERT INTO cg.agent_run (tenant_id, episode_id, subject, actor, purpose, question, answer, steps, turns, tokens, flags, decisions, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12::jsonb, clock_timestamp())`,
    [tenantId, id, who.subject, who.actor, who.purpose ?? null, q.text, a?.text ?? null, JSON.stringify(steps), run.turns ?? null, run.tokens ?? null, [...flags], JSON.stringify(run.decisions ?? {})]);
  const evidence = [...new Set(run.steps.flatMap((s) => s.records ?? []))].filter((x) => !run.about.includes(x)).slice(0, 200);
  await c.query(
    `INSERT INTO cg.anchor (tenant_id, episode_id, identity_id, role)
     SELECT $1, $2, x.id, x.role FROM unnest($3::uuid[], $4::text[]) AS x(id, role)
      WHERE EXISTS (SELECT 1 FROM core.identity i WHERE i.id = x.id) ON CONFLICT DO NOTHING`,
    [tenantId, id, [...run.about, ...evidence], [...run.about.map(() => "subject"), ...evidence.map(() => "evidence")]]);
  if (run.outcome && run.gradeSource) await gradeRun(c, tenantId, id, { outcome: run.outcome, source: run.gradeSource, by: who.actor, feedback: run.feedback });
  return { id, flags: [...flags] };
}

/** A grade is appended, never edited; the latest one counts. */
export async function gradeRun(c: pg.PoolClient, tenantId: string, runId: string, g: { outcome: Outcome; source: GradeSource; by: string; feedback?: string }) {
  await c.query(
    `INSERT INTO cg.run_grade (tenant_id, episode_id, outcome, source, graded_by, feedback, graded_at) VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())`,
    [tenantId, runId, g.outcome, g.source, g.by, g.feedback ? scrub(g.feedback).text : null]);
}

// ---- proposals: add-only, exact duplicates merged, tombstones respected, then the promotion rules ----

export type ProposeResult = { id: string | null; action: "inserted" | "merged" | "refused"; reason?: string; status?: string; promoted?: boolean; superseded?: number };

async function insertAbout(c: pg.PoolClient, tenantId: string, memoryId: string, about: string[]) {
  if (about.length) await c.query("INSERT INTO mem.about (tenant_id, memory_id, identity_id) SELECT $1, $2, x FROM unnest($3::uuid[]) x ON CONFLICT DO NOTHING", [tenantId, memoryId, about]);
}

/**
 * "Models propose, rules promote." A memory enters as a candidate (the database refuses anything else) and moves on only
 * by a rule: owner_stated (a person said it about themselves), ground_truth (every supporting run was checked against
 * ground truth) or person (someone reviewed it). Nothing is overwritten: an identical memory gains evidence and support;
 * a replaced one is marked superseded and points to its replacement.
 */
export async function propose(c: pg.PoolClient, tenantId: string, p: Proposal, o: { embedder?: Embedder } = {}): Promise<ProposeResult> {
  if (!KINDS.includes(p.kind)) return { id: null, action: "refused", reason: "kind" };
  const clean = (s?: string) => (s === undefined ? undefined : scrub(s).text.slice(0, 1000));
  const statement = clean(p.statement)!, appliesWhen = clean(p.appliesWhen), cause = clean(p.cause), fix = clean(p.fix);
  const hash = contentHash(p.kind, p.scope.kind, p.agent ? `${p.scope.id}@${p.agent}` : p.scope.id, statement);

  // an erased record is never cited again; an erased person or memory is not relearned from data older than the erasure
  const oldest = Math.min(...p.evidence.map((e) => Date.parse(e.at)).filter(Number.isFinite), Date.now());
  const keys: [string, string][] = [...p.about.map((id): [string, string] => ["record", keyHash("record", id)]),
    ...(p.scope.kind === "user" ? [["subject", keyHash("subject", p.scope.id)] as [string, string]] : []), ["content", hash]];
  const stones = (await c.query("SELECT key_kind, erased_at FROM mem.tombstone WHERE (key_kind, key_hash) IN (SELECT * FROM unnest($1::text[], $2::text[]))",
    [keys.map((k) => k[0]), keys.map((k) => k[1])])).rows;
  for (const s of stones) if (s.key_kind === "record" || new Date(s.erased_at).getTime() > oldest) return { id: null, action: "refused", reason: `tombstone:${s.key_kind}` };

  const dup = (await c.query(
    `SELECT r.id, r.status, r.evidence, (SELECT coalesce(array_agg(a.identity_id), '{}') FROM mem.about a WHERE a.memory_id = r.id) AS about
       FROM mem.record r WHERE r.content_hash = $1 AND r.status NOT IN ('archived', 'superseded') FOR UPDATE`, [hash])).rows[0];
  if (dup) {
    const have = new Set((dup.evidence as { run?: string }[]).map((e) => e?.run));
    const fresh = p.evidence.filter((e) => !have.has(e.run));
    if (fresh.length) {
      await c.query("UPDATE mem.record SET evidence = $2::jsonb, support = support + $3, updated_at = now() WHERE id = $1",
        [dup.id, JSON.stringify([...dup.evidence, ...fresh].slice(-50)), fresh.length]);
      // the same lesson, standing on a run that touched fewer records: it may cite only that run's records
      if (p.about.length < (dup.about as string[]).length) { await c.query("DELETE FROM mem.about WHERE memory_id = $1", [dup.id]); await insertAbout(c, tenantId, dup.id, p.about); }
    }
    const status = p.rule && dup.status === "candidate" ? await promote(c, dup.id, p.rule) : dup.status;
    return { id: dup.id, action: "merged", status, promoted: status !== dup.status };
  }

  let embedding: number[] | null = null;
  if (o.embedder) try { embedding = (await o.embedder.embed([`${statement}${appliesWhen ? ` ${appliesWhen}` : ""}`], "record"))[0]; } catch { embedding = null; }
  const id = (await c.query(
    `INSERT INTO mem.record (tenant_id, kind, scope_kind, scope_id, statement, applies_when, cause, fix, evidence, content_hash, support,
                             citations, cue, source, extractor, prompt_hash, embedding, embedding_model, agent)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12::jsonb, $13::jsonb, $14, $15, $16, $17::vector, $18, $19) RETURNING id`,
    [tenantId, p.kind, p.scope.kind, p.scope.id, statement, appliesWhen ?? null, cause ?? null, fix ?? null, JSON.stringify(p.evidence.slice(-50)), hash,
      Math.max(1, p.evidence.length), JSON.stringify(p.citations), JSON.stringify(p.cue), p.source, p.extractor, p.promptHash ?? null,
      embedding ? vectorLiteral(embedding) : null, embedding ? o.embedder!.model : null, p.agent ?? null])).rows[0].id as string;
  await insertAbout(c, tenantId, id, p.about);
  const status = p.rule ? await promote(c, id, p.rule) : "candidate";
  let superseded = 0;
  if (status === "active" && p.supersedes?.length)
    superseded = (await c.query(
      `UPDATE mem.record SET status = 'superseded', superseded_by = $1
        WHERE id = ANY($2::uuid[]) AND id <> $1 AND status = 'active' AND kind = $3 AND scope_kind = $4 AND scope_id = $5`,
      [id, p.supersedes.filter((x) => UUID.test(x)), p.kind, p.scope.kind, p.scope.id])).rowCount ?? 0;
  return { id, action: "inserted", status, promoted: status !== "candidate", superseded };
}

/** candidate -> verified -> active, by a named rule. A person's review marks the memory 'reviewed'. Returns the status. */
export async function promote(c: pg.PoolClient, id: string, rule: PromotionRule): Promise<string> {
  const trust = rule === "person" ? "reviewed" : "verified";
  const cur = (await c.query("SELECT status FROM mem.record WHERE id = $1", [id])).rows[0]?.status as string | undefined;
  if (!cur) return "missing";
  if (cur === "candidate") await c.query("UPDATE mem.record SET status = 'verified', trust_tier = $2 WHERE id = $1", [id, trust]);
  if (cur === "candidate" || cur === "verified") {
    await c.query(`UPDATE mem.record SET status = 'active', trust_tier = $2, valid_until = ${expires()} WHERE id = $1`, [id, trust]);
    return "active";
  }
  if (rule === "person" && cur === "active") await c.query("UPDATE mem.record SET trust_tier = 'reviewed' WHERE id = $1", [id]);
  return cur;
}

/** A person marks a memory important (it never fades) or takes the mark off (it fades again from today). */
export async function pin(c: pg.PoolClient, id: string, on: boolean): Promise<boolean> {
  const r = await c.query(`UPDATE mem.record SET pinned = $2, valid_until = ${expires("$2::boolean")} WHERE id = $1 AND status IN ('candidate', 'verified', 'active', 'stale')`, [id, on]);
  return (r.rowCount ?? 0) > 0;
}

/** A person rejects a memory: it is archived, never deleted (erasure is a separate, owner-side path). */
export async function archive(c: pg.PoolClient, id: string): Promise<string> {
  const r = await c.query("UPDATE mem.record SET status = 'archived' WHERE id = $1 AND status <> 'archived' RETURNING status", [id]);
  return r.rows[0]?.status ?? "unchanged";
}

// ---- the background learner ----

/** agentScoped: agents whose users' preferences stay with that agent (the rest apply to every agent the person uses). */
export type LearnOpts = { extractor: Extractor; embedder?: Embedder; kindsByActor?: Record<string, MemoryKind[]>; agentScoped?: string[]; batch?: number; log?: (s: string) => void };
export type LearnReport = {
  runs: number; graded: number; lessons: number; inserted: number; merged: number; refused: number; promoted: number; superseded: number;
  statements: { seen: number; extracted: number; calls: number; tokensIn: number; tokensOut: number; fallbacks: number };
  discarded: { business_state: number; instruction: number; kind_not_allowed: number; not_a_term: number }; skipped?: string;
};
type RunRow = { id: string; subject: string; actor: string; question: string; steps: RunStep[]; turns: number | null; tokens: number | null; flags: string[];
  recorded_at: Date; occurred_at: Date; about: string[]; outcome?: Outcome; source?: GradeSource };

const RUN_COLS = `r.episode_id AS id, r.subject, r.actor, r.question, r.steps, r.turns, r.tokens, r.flags, r.recorded_at, e.occurred_at,
  (SELECT coalesce(array_agg(a.identity_id ORDER BY a.identity_id), '{}') FROM cg.anchor a WHERE a.episode_id = r.episode_id AND a.role = 'subject') AS about`;
const GRADED = `SELECT ${RUN_COLS}, g.outcome, g.source FROM cg.agent_run r JOIN cg.episode e ON e.tenant_id = r.tenant_id AND e.id = r.episode_id
  JOIN LATERAL (SELECT x.outcome, x.source FROM cg.run_grade x WHERE x.episode_id = r.episode_id ORDER BY x.graded_at DESC LIMIT 1) g ON true`;
const LEARNER: Claims = { tenantId: "", subject: "gateway.learner", actor: "gateway.learner", purpose: "memory_learning", iat: 0, exp: 0, jti: "" };

const toGraded = (r: RunRow): GradedRun => ({ id: r.id, at: r.occurred_at.toISOString(), subject: r.subject, actor: r.actor, question: r.question, steps: r.steps,
  outcome: r.outcome!, gradeSource: r.source!, about: r.about, turns: r.turns, tokens: r.tokens, flags: r.flags });

/**
 * Reads the run traces recorded (or graded) since the last pass and turns them into memories:
 *  1. what each person said: a cheap gate, then the extractor, then the gates (business state, instructions, kinds)
 *  2. graded runs: the deterministic lesson learner (procedures and pitfalls, from successes and failures)
 * One learner per tenant at a time (advisory lock). Each run's writes are their own short transaction; the model call
 * happens outside any transaction. Writes one ledger row per pass.
 */
export async function learn(app: pg.Pool, tenantId: string, o: LearnOpts): Promise<LearnReport> {
  const rep: LearnReport = { runs: 0, graded: 0, lessons: 0, inserted: 0, merged: 0, refused: 0, promoted: 0, superseded: 0,
    statements: { seen: 0, extracted: 0, calls: 0, tokensIn: 0, tokensOut: 0, fallbacks: 0 }, discarded: { business_state: 0, instruction: 0, kind_not_allowed: 0, not_a_term: 0 } };
  const log = o.log ?? (() => {});
  const tx = async <T,>(fn: (c: pg.PoolClient) => Promise<T>) => { const c = await app.connect(); try { return await withTenant(c, tenantId, () => fn(c)); } finally { c.release(); } };
  const allowed = (actor: string, kind: MemoryKind) => (o.kindsByActor?.[actor] ?? KINDS).includes(kind);
  const count = (r: ProposeResult) => {
    if (r.action === "inserted") rep.inserted++; else if (r.action === "merged") rep.merged++; else rep.refused++;
    if (r.promoted) rep.promoted++;
    rep.superseded += r.superseded ?? 0;
  };
  const lock = await app.connect();
  try {
    if (!(await lock.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [`mem.learn:${tenantId}`])).rows[0].ok)
      return { ...rep, skipped: "another learner is running for this tenant" };
    try {
      const batch = o.batch ?? 500;
      const read = await tx(async (c) => {
        const wm = "coalesce((SELECT watermark FROM mem.learner_state), '-infinity'::timestamptz)";
        const fresh = (await c.query(`SELECT ${RUN_COLS} FROM cg.agent_run r JOIN cg.episode e ON e.tenant_id = r.tenant_id AND e.id = r.episode_id
          WHERE r.recorded_at > ${wm} ORDER BY r.recorded_at LIMIT $1`, [batch])).rows as RunRow[];
        const grades = (await c.query(`SELECT id, episode_id FROM cg.run_grade WHERE graded_at > ${wm}`)).rows as { id: string; episode_id: string }[];
        const ids = [...new Set([...fresh.map((r) => r.id), ...grades.map((g) => g.episode_id)])];
        const graded = ids.length ? (await c.query(`${GRADED} WHERE r.episode_id = ANY($1::uuid[])`, [ids])).rows as RunRow[] : [];
        const reference = (await c.query(`${GRADED} WHERE NOT (r.episode_id = ANY($1::uuid[])) AND e.occurred_at > now() - interval '90 days'
          ORDER BY e.occurred_at DESC LIMIT 1000`, [ids])).rows as RunRow[];
        return { fresh, graded, reference, gradeIds: grades.map((g) => g.id) };
      });
      rep.runs = read.fresh.length; rep.graded = read.graded.length;

      // 1. statements, in the order they were said, so a later statement can refine an earlier one
      for (const r of [...read.fresh].sort((x, y) => x.occurred_at.getTime() - y.occurred_at.getTime() || x.recorded_at.getTime() - y.recorded_at.getTime())) {
        if (!mayHoldMemory(r.question)) continue;
        rep.statements.seen++;
        const existing = await tx(async (c) => (await c.query(
          `SELECT id, kind, statement FROM mem.record WHERE scope_kind = 'user' AND scope_id = $1 AND status = 'active' AND kind IN ('preference', 'vocabulary')
            ORDER BY created_at LIMIT 30`, [r.subject])).rows as { id: string; kind: string; statement: string }[]);
        const x = await o.extractor.extract(r.question, existing);
        rep.statements.calls += x.calls; rep.statements.tokensIn += x.tokensIn; rep.statements.tokensOut += x.tokensOut;
        if (x.fallback) rep.statements.fallbacks++;
        const proposals: Proposal[] = [];
        for (const it of x.items) {
          const text = [it.statement, it.term, it.means].filter(Boolean).join(" ");
          if (instructionToAi(text)) { rep.discarded.instruction++; continue; }
          if (businessState(text)) { rep.discarded.business_state++; continue; }
          if (!allowed(r.actor, it.kind)) { rep.discarded.kind_not_allowed++; continue; }
          if (it.kind === "vocabulary" && !termOk(it.term ?? "", r.question)) { rep.discarded.not_a_term++; continue; }
          rep.statements.extracted++;
          proposals.push({ kind: it.kind, statement: it.statement, scope: { kind: "user", id: r.subject }, ...(o.agentScoped?.includes(r.actor) && it.kind === "preference" ? { agent: r.actor } : {}),
            about: it.kind === "vocabulary" ? r.about : [],   // a preference is about the person; vocabulary cites the records it names
            citations: {}, cue: it.kind === "vocabulary" ? { term: it.term, means: it.means } : {},
            evidence: [{ run: r.id, at: r.occurred_at.toISOString(), source: "statement" }], source: "statement",
            extractor: x.extractor, promptHash: o.extractor.promptHash, rule: "owner_stated",
            supersedes: it.supersedes?.length && mayReplace(it.statement) ? it.supersedes : undefined });
        }
        if (proposals.length) await tx(async (c) => { for (const p of proposals) count(await propose(c, tenantId, p, { embedder: o.embedder })); });
      }

      // 2. lessons from graded runs, contrasted with earlier graded runs
      const lessons = lessonsFromRuns(read.graded.map(toGraded), read.reference.map(toGraded), tenantId)
        .filter((p) => { const actor = read.graded.find((g) => g.id === p.evidence[0]?.run)?.actor ?? ""; if (allowed(actor, p.kind)) return true; rep.discarded.kind_not_allowed++; return false; });
      rep.lessons = lessons.length;
      if (lessons.length) await tx(async (c) => { for (const p of lessons) count(await propose(c, tenantId, p, { embedder: o.embedder })); });

      // 3. move the watermark (not past runs a full batch left unread) and record the pass in the ledger. The new mark is
      // computed in SQL: timestamps carry microseconds, which a JavaScript Date would round away.
      await tx(async (c) => {
        await c.query(`INSERT INTO mem.learner_state (tenant_id, watermark, runs_seen, updated_at)
          SELECT $1, x.m, $4, now() FROM (SELECT greatest((SELECT max(recorded_at) FROM cg.agent_run WHERE episode_id = ANY($2::uuid[])),
                                                          (SELECT max(graded_at) FROM cg.run_grade WHERE id = ANY($3::uuid[]))) AS m) x WHERE x.m IS NOT NULL
          ON CONFLICT (tenant_id) DO UPDATE SET watermark = greatest(mem.learner_state.watermark, EXCLUDED.watermark), runs_seen = mem.learner_state.runs_seen + EXCLUDED.runs_seen, updated_at = now()`,
          [tenantId, read.fresh.map((r) => r.id), read.fresh.length === batch ? [] : read.gradeIds, read.fresh.length]);
        await appendLedger(c, { ...LEARNER, tenantId }, "memory_learn", null, "allowed",
          `runs=${rep.runs};graded=${rep.graded};inserted=${rep.inserted};merged=${rep.merged};promoted=${rep.promoted};refused=${rep.refused};discarded=${Object.values(rep.discarded).reduce((a, b) => a + b, 0)};calls=${rep.statements.calls}`,
          "default", "default");
      });
      log(`learned: ${JSON.stringify(rep)}`);
      return rep;
    } finally { await lock.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [`mem.learn:${tenantId}`]); }
  } finally { lock.release(); }
}

// ---- the read path: no model call; scope, citations and the reader's current rights re-checked on every call ----

export { formatHints, type Hint, type RecallBody } from "./hints.js";
export type RecallQuery = { text: string; vector?: number[] | null; about?: string[]; limit?: number };
export type RecallOpts = { embedder?: Embedder; reranker?: Reranker; tools?: string[]; budgetChars?: number; kinds?: MemoryKind[] };
type Row = { id: string; kind: MemoryKind; scope_kind: string; scope_id: string; statement: string; applies_when: string | null; trust_tier: string; support: number; cue: Cue; citations: Citations; about: string[]; pinned: boolean; use_count: number };

export const BUDGET_CHARS = 8000;    // about 2K tokens of hints per call
const ROW = `r.id, r.kind, r.scope_kind, r.scope_id, r.statement, r.applies_when, r.trust_tier, r.support, r.cue, r.citations, r.pinned, r.use_count,
  (SELECT coalesce(array_agg(a.identity_id), '{}') FROM mem.about a WHERE a.memory_id = r.id) AS about`;
// what this reader may see at all: live, not expired, in a scope that includes them, of a kind their agent may use
const VISIBLE = `r.status = 'active' AND (r.valid_until IS NULL OR r.valid_until > now()) AND r.kind = ANY($3::text[])
  AND ((r.scope_kind = 'user' AND r.scope_id = $1) OR r.scope_kind IN ('tenant', 'company') OR (r.scope_kind = 'agent' AND r.scope_id = $2))
  AND (r.agent IS NULL OR r.agent = $2)`;
const PROFILE = `(r.scope_kind = 'user' AND r.kind IN ('preference', 'vocabulary'))`;
const mentions = (text: string, term: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "iu").test(text);

/**
 * A long profile is compressed by selection, never by rewriting (rewrites lose detail): the five pinned or most used
 * preferences always, plus the ones the question touches. Up to eight preferences are sent whole.
 */
const PROFILE_WHOLE = 8, PROFILE_CORE = 5;
function selectProfile(rows: Row[], question: string): Row[] {
  const prefs = rows.filter((r) => r.kind === "preference");
  if (prefs.length <= PROFILE_WHOLE) return rows;
  const q = new Set(normalize(question).split(" ").filter((w) => w.length > 3));
  const touches = (r: Row) => normalize(r.statement).split(" ").some((w) => w.length > 3 && q.has(w));
  const core = [...prefs].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.use_count - a.use_count).slice(0, PROFILE_CORE);
  const keep = new Set([...core, ...prefs.filter(touches)].map((r) => r.id));
  return rows.filter((r) => r.kind !== "preference" || keep.has(r.id));
}

/** Citations still hold: every link and record type is in the ontology, every tool is one this agent is offered. */
function citationsHold(ct: Citations, tools?: string[]): boolean {
  return (ct.links ?? []).every((l) => !!resolveStep(l)) && (ct.types ?? []).every((t) => !!ONTOLOGY.types[t])
    && (!tools || (ct.tools ?? []).every((t) => tools.includes(t)));
}

/**
 * What the agent gets for one question:
 *   profile  the person's preferences (always) and the vocabulary their question uses: small, stable, sent whole
 *   lessons  procedures and pitfalls found by words, by meaning, by the kind of question, and by the records it names,
 *            fused by rank, optionally re-ranked; meaning alone must clear the embedder's "related" bar
 * Then every hint is dropped unless the reader may open every record it cites, now, and its citations still hold.
 * The rest is cut to the budget; each hint shown counts a use and pushes its expiry out.
 */
export async function recall(c: pg.PoolClient, readMany: ReadMany, who: { subject: string; actor: string }, q: RecallQuery, o: RecallOpts = {}): Promise<RecallBody> {
  const base = [who.subject, who.actor, o.kinds ?? KINDS];
  const limit = Math.min(12, Math.max(1, q.limit ?? 6)), budget = o.budgetChars ?? BUDGET_CHARS;
  const profileRows = ((await c.query(`SELECT ${ROW} FROM mem.record r WHERE ${VISIBLE} AND ${PROFILE} ORDER BY r.created_at DESC LIMIT 60`, base)).rows as Row[])
    .filter((r) => r.kind === "preference" || (r.cue.term ? mentions(q.text, r.cue.term) : false));
  const profileSel = selectProfile(profileRows, q.text);

  // candidate lessons from four channels, fused by reciprocal rank
  const fused = new Map<string, { score: number; via: string[] }>();
  const add = (ids: string[], via: string) => ids.forEach((id, i) => {
    const f = fused.get(id) ?? fused.set(id, { score: 0, via: [] }).get(id)!;
    f.score += 1 / (60 + i + 1); if (!f.via.includes(via)) f.via.push(via);
  });
  const lessonsOnly = `${VISIBLE} AND NOT ${PROFILE}`;
  add((await c.query(`SELECT r.id FROM mem.record r,
      to_tsquery('simple', coalesce(nullif(array_to_string(array(SELECT quote_literal(lexeme) FROM unnest(to_tsvector('english', $4))), ' | '), ''), 'xnomatchx')) tq
     WHERE ${lessonsOnly} AND r.tsv @@ tq ORDER BY ts_rank(r.tsv, tq) DESC, r.support DESC LIMIT 30`, [...base, q.text])).rows.map((r) => r.id), "words");
  if (q.vector && o.embedder) {
    const near = (await c.query(`SELECT r.id, 1 - (r.embedding <=> $4::vector) AS sim FROM mem.record r
       WHERE ${lessonsOnly} AND r.embedding IS NOT NULL AND r.embedding_model = $5 ORDER BY r.embedding <=> $4::vector LIMIT 30`,
      [...base, vectorLiteral(q.vector), o.embedder.model])).rows as { id: string; sim: number }[];
    add(near.filter((r) => Number(r.sim) >= (o.embedder!.relatedAt ?? 0.68)).map((r) => r.id), "meaning");
  }
  const a = analyse(q.text);
  if (a.intents.length) add((await c.query(`SELECT r.id FROM mem.record r WHERE ${lessonsOnly}
      AND jsonb_typeof(r.cue->'intents') = 'array' AND jsonb_array_length(r.cue->'intents') > 0 AND (r.cue->'intents') <@ $4::jsonb
      AND (coalesce(r.cue->>'target', '') = '' OR r.cue->>'target' = $5) ORDER BY r.support DESC, r.created_at DESC LIMIT 20`,
    [...base, JSON.stringify(a.intents), a.target ?? ""])).rows.map((r) => r.id), "intent");
  if (q.about?.length) add((await c.query(`SELECT r.id FROM mem.record r WHERE ${lessonsOnly}
      AND EXISTS (SELECT 1 FROM mem.about m WHERE m.memory_id = r.id AND m.identity_id = ANY($4::uuid[])) ORDER BY r.support DESC LIMIT 20`,
    [...base, q.about])).rows.map((r) => r.id), "records");
  const lessonRows = fused.size ? (await c.query(`SELECT ${ROW} FROM mem.record r WHERE r.id = ANY($1::uuid[])`, [[...fused.keys()]])).rows as Row[] : [];

  // cite-and-recheck: every cited record must exist and be readable by this reader now; citations must still hold
  const cited = [...new Set([...profileSel, ...lessonRows].flatMap((r) => r.about))];
  const idents = cited.length ? (await c.query("SELECT id, type, source_id FROM core.identity WHERE id = ANY($1::uuid[])", [cited])).rows as { id: string; type: string; source_id: string }[] : [];
  const read = idents.length ? await readMany(idents.map((i) => ({ type: i.type, id: i.id, sourceId: i.source_id })), false) : new Map();
  const readable = new Set(idents.filter((i) => read.get(i.id)?.ok).map((i) => i.id));
  let withheld = 0;
  const allowed = (r: Row) => { const ok = r.about.every((id) => readable.has(id)) && citationsHold(r.citations, o.tools); if (!ok) withheld++; return ok; };
  const profile = profileSel.filter(allowed);
  let lessons = lessonRows.filter(allowed).map((r) => ({ r, ...fused.get(r.id)!, relevance: undefined as number | undefined }));
  if (o.reranker && lessons.length) {
    const rel = await o.reranker.score(q.text, lessons.map((x) => `${x.r.statement} ${x.r.applies_when ?? ""}`.slice(0, 1200)));
    lessons = lessons.map((x, i) => ({ ...x, relevance: Math.round(rel[i] * 100) / 100 }))
      .filter((x) => x.relevance! >= o.reranker!.threshold || x.via.length >= 2)
      .sort((x, y) => y.relevance! - x.relevance! || y.score - x.score);
  } else lessons.sort((x, y) => y.score - x.score || y.r.support - x.r.support);

  // the budget: the profile first (at most half), then lessons until the budget or the limit
  let chars = 0, n = 0;
  const hint = (r: Row, via: string[], relevance?: number): Hint => ({ ref: `m${++n}`, id: r.id, kind: r.kind, scope: r.scope_kind, statement: r.statement, appliesWhen: r.applies_when,
    trust: r.trust_tier, support: r.support, via, cue: r.cue, ...(relevance !== undefined ? { relevance } : {}) });
  const shownProfile: Hint[] = [], shownLessons: Hint[] = [];
  for (const r of profile) { if (chars + r.statement.length + 24 > budget / 2) break; chars += r.statement.length + 24; shownProfile.push(hint(r, ["profile"])); }
  for (const x of lessons) { if (shownLessons.length >= limit || chars + x.r.statement.length + 24 > budget) break; chars += x.r.statement.length + 24; shownLessons.push(hint(x.r, x.via, x.relevance)); }
  const shown = [...shownProfile, ...shownLessons].map((h) => h.id);
  if (shown.length) await c.query(`UPDATE mem.record SET use_count = use_count + 1, last_used_at = now(),
      valid_until = ${refreshed} WHERE id = ANY($1::uuid[])`, [shown]);
  return { status: "ok", profile: shownProfile, lessons: shownLessons, withheld, considered: profileRows.length + lessonRows.length, chars };
}

// ---- lifecycle: fading, staleness, merging near-duplicates, re-embedding; erasure (owner-side) ----

export type MaintainOpts = { embedder?: Embedder; tools?: string[]; mergeAt?: number };
export type MaintainReport = { expired: number; archivedCandidates: number; stale: number; restored: number; merged: number; reembedded: number };
/** Only lessons from runs merge by similarity. Preferences never do: "lakhs" and "crores" look alike and mean the opposite. */
const MERGE_KINDS: MemoryKind[] = ["procedure", "pitfall", "tool_card", "discovery"];
const TRUST: Record<string, number> = { reviewed: 2, verified: 1, proposed: 0 };

/**
 * The nightly pass. Fading is archiving: a memory unused past its expiry, or a candidate nobody confirmed in 30 days.
 * Staleness follows citations: a cited record removed, or a cited link, type or tool gone, makes a memory stale until
 * they are back. Near-duplicate lessons (same kind, scope and cue; very close in meaning) merge into the stronger one,
 * which keeps all the evidence; the other is superseded, never overwritten. Rows embedded by another model are re-embedded.
 */
export async function maintain(app: pg.Pool, tenantId: string, o: MaintainOpts = {}): Promise<MaintainReport> {
  const rep: MaintainReport = { expired: 0, archivedCandidates: 0, stale: 0, restored: 0, merged: 0, reembedded: 0 };
  const c = await app.connect();
  try {
    await withTenant(c, tenantId, async () => {
      rep.expired = (await c.query("UPDATE mem.record SET status = 'archived' WHERE status = 'active' AND NOT pinned AND valid_until < now()")).rowCount ?? 0;
      rep.archivedCandidates = (await c.query("UPDATE mem.record SET status = 'archived' WHERE status = 'candidate' AND created_at < now() - interval '30 days'")).rowCount ?? 0;

      const live = (await c.query(`SELECT r.id, r.status, r.citations, EXISTS (SELECT 1 FROM mem.about a WHERE a.memory_id = r.id
          AND NOT EXISTS (SELECT 1 FROM core.identity i WHERE i.id = a.identity_id)) AS missing FROM mem.record r WHERE r.status IN ('active', 'stale')`)).rows;
      for (const r of live) {
        const holds = !r.missing && citationsHold(r.citations, o.tools);
        if (r.status === "active" && !holds) { await c.query("UPDATE mem.record SET status = 'stale' WHERE id = $1", [r.id]); rep.stale++; }
        else if (r.status === "stale" && holds) {
          await c.query(`UPDATE mem.record SET status = 'active', valid_until = ${refreshed} WHERE id = $1`, [r.id]);
          rep.restored++;
        }
      }

      if (o.embedder) {
        const todo = (await c.query(`SELECT id, statement, applies_when FROM mem.record WHERE status IN ('candidate', 'active', 'stale')
            AND (embedding IS NULL OR embedding_model IS DISTINCT FROM $1) LIMIT 500`, [o.embedder.model])).rows as { id: string; statement: string; applies_when: string | null }[];
        for (let i = 0; i < todo.length; i += 32) {
          const part = todo.slice(i, i + 32);
          const vecs = await o.embedder.embed(part.map((r) => `${r.statement}${r.applies_when ? ` ${r.applies_when}` : ""}`), "record");
          for (const [k, r] of part.entries()) await c.query("UPDATE mem.record SET embedding = $2::vector, embedding_model = $3 WHERE id = $1", [r.id, vectorLiteral(vecs[k]), o.embedder.model]);
          rep.reembedded += part.length;
        }
      }

      const pairs = (await c.query(`SELECT a.id AS a, b.id AS b FROM mem.record a JOIN mem.record b ON b.tenant_id = a.tenant_id AND a.id < b.id
          AND b.kind = a.kind AND b.scope_kind = a.scope_kind AND b.scope_id = a.scope_id AND b.cue = a.cue AND b.embedding_model = a.embedding_model
        WHERE a.kind = ANY($1::text[]) AND a.status IN ('candidate', 'active') AND b.status IN ('candidate', 'active')
          AND a.embedding IS NOT NULL AND b.embedding IS NOT NULL AND 1 - (a.embedding <=> b.embedding) >= $2
        ORDER BY a.embedding <=> b.embedding`, [MERGE_KINDS, o.mergeAt ?? 0.93])).rows as { a: string; b: string }[];
      const gone = new Set<string>();
      for (const pr of pairs) {
        if (gone.has(pr.a) || gone.has(pr.b)) continue;
        const both = (await c.query("SELECT id, status, trust_tier, support, evidence, created_at FROM mem.record WHERE id = ANY($1::uuid[])", [[pr.a, pr.b]])).rows;
        if (both.length !== 2) continue;
        both.sort((x, y) => (y.status === "active" ? 1 : 0) - (x.status === "active" ? 1 : 0) || TRUST[y.trust_tier] - TRUST[x.trust_tier] || y.support - x.support || x.created_at - y.created_at);
        const [keep, drop] = both;
        const have = new Set((keep.evidence as { run?: string }[]).map((e) => e?.run));
        await c.query("UPDATE mem.record SET support = support + $2, evidence = $3::jsonb, updated_at = now() WHERE id = $1",
          [keep.id, drop.support, JSON.stringify([...keep.evidence, ...(drop.evidence as { run?: string }[]).filter((e) => !have.has(e?.run))].slice(-50))]);
        await c.query("UPDATE mem.record SET status = $2, superseded_by = $3 WHERE id = $1", [drop.id, drop.status === "active" ? "superseded" : "archived", keep.id]);
        gone.add(drop.id); rep.merged++;
      }
    });
  } finally { c.release(); }
  return rep;
}

/** Owner-side erasure (mem.erase_record): memories citing the record, runs that touched it, and what was learned from them. */
export async function eraseRecord(owner: pg.Pool, tenantId: string, identityId: string, reason: string): Promise<{ memories: number; runs: number }> {
  return (await owner.query("SELECT mem.erase_record($1, $2, $3) AS r", [tenantId, identityId, reason])).rows[0].r;
}
/** Owner-side erasure (mem.erase_subject): a person's memories, their runs, and what was learned from those runs. */
export async function eraseSubject(owner: pg.Pool, tenantId: string, subject: string, reason: string): Promise<{ memories: number; runs: number }> {
  return (await owner.query("SELECT mem.erase_subject($1, $2, $3) AS r", [tenantId, subject, reason])).rows[0].r;
}
