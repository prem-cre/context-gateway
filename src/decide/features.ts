import { analyse } from "../context.js";
import { definesTerm, statesPreference } from "../memory/extract.js";

// What the decision layer knows about a message. Everything comes from the router's own analysis and the memory
// extractor's patterns: no second parser, no model call.

export type Features = {
  words: number; keys: number; names: number; clauses: number; intents: string[]; target: string | null;
  question: boolean; definition: boolean; preference: boolean; smalltalk: boolean;
  chain: boolean; aggregate: boolean; temporal: boolean; docs: boolean; textual: boolean; synthesis: boolean;
};

const DURABLE = /\b(always|never|from now on|going forward|in future|by default|every time|prefer|i like|i'd like|i would like)\b/i;
const REPLY = /\b(reply|respond|answer|write|talk|speak|keep (it|answers|replies))\b/i;
const SMALLTALK = /^\s*(hi|hello|hey|thanks|thank you|thx|ok(ay)?|great|cool|nice|got it|noted|sure|bye|good (morning|afternoon|evening|night))([\s,!.]+(thanks|thank you|got it|great|ok(ay)?|cool|noted|sure))*[\s!.]*$/i;
const WH = /\b(what|which|who|whom|whose|when|where|why|how)\b/gi;
const AUX_START = /^\s*(is|are|was|were|do|does|did|can|could|will|would|should|has|have|had)\b/i;
const CHAIN = /\b(held up|holding up|blocked by|blocking|blocks|depends on|dependenc\w*|chain)\b/i;
const TIME = /\b(yesterday|today|tomorrow|last (week|month|quarter|year)|this (week|month|quarter|year)|since|ago|recently|in (january|february|march|april|may|june|july|august|september|october|november|december))\b/i;
const TEXTUAL = /\b(said|says|discussed|mentioned|wrote|meetings?|transcripts?|comments?|notes?|conversations?)\b/i;
const SYNTHESIS = /\b(why|explain|compare|recommend|summari[sz]e|assess|evaluate|what caused|should we|pros and cons|trade-?offs?)\b/i;

export function featuresOf(text: string): Features {
  const a = analyse(text);
  const wh = (text.match(WH) ?? []).length;
  return {
    words: text.trim().split(/\s+/).filter(Boolean).length,
    keys: a.keys.length, names: a.phrases.filter((p) => !a.keys.includes(p.toUpperCase())).length,
    clauses: Math.max(1, wh + (AUX_START.test(text) ? 1 : 0)),
    intents: a.intents, target: a.target,
    question: /\?\s*$/.test(text.trim()) || wh > 0 || AUX_START.test(text),
    definition: definesTerm(text),
    preference: statesPreference(text) && (DURABLE.test(text) || REPLY.test(text)),
    smalltalk: SMALLTALK.test(text),
    chain: a.intents.includes("dependency") || CHAIN.test(text),
    aggregate: a.intents.includes("count") || !!a.groupBy || a.superlative || !!a.rank,
    temporal: (a.filters.dates?.length ?? 0) > 0 || !!a.filters.due || TIME.test(text),
    docs: a.docs, textual: a.intents.includes("text") || TEXTUAL.test(text), synthesis: SYNTHESIS.test(text),
  };
}

/** The numeric form the learned model reads. Order matches FEATURE_NAMES. */
export const FEATURE_NAMES = ["chain", "aggregate", "temporal", "docs", "textual", "synthesis", "clauses", "keys", "names", "words", "people", "approval", "list", "status"];
export function vectorOf(f: Features): number[] {
  const b = (x: boolean) => (x ? 1 : 0);
  return [b(f.chain), b(f.aggregate), b(f.temporal), b(f.docs), b(f.textual), b(f.synthesis), Math.min(f.clauses, 4) / 4, Math.min(f.keys, 3) / 3,
    Math.min(f.names, 3) / 3, Math.min(f.words, 60) / 60, b(f.intents.includes("people")), b(f.intents.includes("approval")), b(f.intents.includes("list")), b(f.intents.includes("status"))];
}
