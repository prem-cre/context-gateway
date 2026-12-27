import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { withTenant } from "../db.js";
import type { Embedder } from "../embed.js";
import { ONTOLOGY } from "../ontology.js";
import { propose } from "./store.js";

// Curated skills. A SKILL.md (frontmatter + steps, the Agent Skills format) is how a person writes and reviews a
// procedure, in git, like code. It is served from the same memory store as the lessons the learner writes: kind
// procedure, company scope, trust "reviewed".
// One store, one recall path, one permission check; no second skills system.

export type Skill = { name: string; description: string; appliesWhen?: string; intents: string[]; target?: string; tools: string[]; links: string[]; body: string; hash: string; file: string };

const list = (v?: string) => (v ?? "").replace(/^\[|\]$/g, "").split(",").map((x) => x.trim()).filter(Boolean);

export function parseSkill(text: string, file: string): Skill {
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/.exec(text.replace(/\r\n/g, "\n"));
  if (!m) throw new Error(`${file}: no frontmatter`);
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) { const kv = /^([a-z_]+):\s*(.*)$/.exec(line.trim()); if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, ""); }
  if (!meta.name || !meta.description) throw new Error(`${file}: name and description are required`);
  return { name: meta.name, description: meta.description, appliesWhen: meta.applies_when || undefined, intents: list(meta.intents), target: meta.target || undefined,
    tools: list(meta.tools), links: list(meta.links), body: m[2].trim(), hash: createHash("sha256").update(text).digest("hex"), file };
}

/** Every <dir>/<skill>/SKILL.md. */
export function loadSkills(dir: string): Skill[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "SKILL.md")))
    .map((d) => parseSkill(readFileSync(join(dir, d.name, "SKILL.md"), "utf8"), `${d.name}/SKILL.md`)).sort((a, b) => a.name.localeCompare(b.name));
}

const tag = (s: Skill) => `skill:${s.name}@${s.hash.slice(0, 12)}`;
/** What the agent reads: the description and the steps, kept short (hints share a 2K-token budget). */
const statementOf = (s: Skill) => `Curated skill "${s.name}": ${s.description} ${s.body.replace(/\s+/g, " ")}`.slice(0, 900);

/**
 * Makes memory match the skills folder for one tenant: a new skill is added, an edited one replaces its old version
 * (superseded, never overwritten), a deleted one is retired (archived). Unchanged skills are left alone.
 */
export async function syncSkills(app: pg.Pool, tenantId: string, skills: Skill[], o: { embedder?: Embedder }) {
  const out = { added: 0, unchanged: 0, replaced: 0, retired: 0 };
  const c = await app.connect();
  try {
    await withTenant(c, tenantId, async () => {
      const live = (await c.query("SELECT id, extractor FROM mem.record WHERE extractor LIKE 'skill:%' AND status IN ('candidate', 'verified', 'active', 'stale')")).rows as { id: string; extractor: string }[];
      for (const s of skills) {
        const mine = live.filter((r) => r.extractor.startsWith(`skill:${s.name}@`));
        if (mine.some((r) => r.extractor === tag(s))) { out.unchanged++; continue; }
        const r = await propose(c, tenantId, { kind: "procedure", statement: statementOf(s), appliesWhen: s.appliesWhen, scope: { kind: "tenant", id: tenantId }, about: [],
          citations: { tools: s.tools, links: s.links, types: s.target ? [s.target] : [], ontology: ONTOLOGY.version }, cue: { intents: [...s.intents].sort(), target: s.target ?? null },
          evidence: [{ run: tag(s), at: new Date().toISOString(), source: "person" }], source: "person", extractor: tag(s), rule: "person" }, { embedder: o.embedder });
        const old = mine.filter((m) => m.id !== r.id).map((m) => m.id);
        if (old.length) await c.query("UPDATE mem.record SET status = 'superseded', superseded_by = $1 WHERE id = ANY($2::uuid[]) AND status = 'active'", [r.id, old]);
        if (old.length) out.replaced++; else out.added++;
      }
      const names = new Set(skills.map((s) => s.name));
      const gone = live.filter((r) => !names.has(r.extractor.slice(6, r.extractor.lastIndexOf("@")))).map((r) => r.id);
      if (gone.length) out.retired = (await c.query("UPDATE mem.record SET status = 'archived' WHERE id = ANY($1::uuid[])", [gone])).rowCount ?? 0;
    });
  } finally { c.release(); }
  return out;
}
