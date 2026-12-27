// What recall returns and how get_context shows it. No imports, so the router can use it without depending on the store.

export type HintKind = "procedure" | "pitfall" | "tool_card" | "discovery" | "preference" | "vocabulary";
export type Hint = {
  ref: string; id: string; kind: HintKind; scope: string; statement: string; appliesWhen: string | null; trust: string; support: number;
  via: string[]; cue: { intents?: string[]; target?: string | null; term?: string; means?: string }; relevance?: number;
};
export type RecallBody = { status: "ok"; profile: Hint[]; lessons: Hint[]; withheld: number; considered: number; chars: number };

/** Numbered lines the agent can cite ([m1], [m2] ...), under a plain note that memory never overrides the records. */
export function formatHints(r: Pick<RecallBody, "profile" | "lessons">): string {
  const all = [...r.profile, ...r.lessons];
  if (!all.length) return "";
  return ["Memory: hints, not facts. The records above are the facts and win; use these for how to answer and which route to take. Preferences are newest first; where two differ, the newer one wins.",
    ...all.map((h) => `[${h.ref}] (${h.kind}${h.support > 1 ? `, seen ${h.support} times` : ""}) ${h.statement}`)].join("\n");
}

/** The record names a vocabulary meaning points at: "the contracts CT-099 to CT-147, Apollo Phase 3" gives both parts. */
export function meaningNames(means: string): string[] {
  const parts = means.split(/[,;]|\s+[-–—]\s+/)
    .map((p) => p.replace(/^\s*(the|our|a|an|this|that|their|my|his|her)\s+/i, "").replace(/[.!?"“”']+$/g, "").trim())
    .filter((p) => p.length >= 3 && p.split(/\s+/).length <= 6);
  return [...new Set(parts)].slice(0, 2);
}
