import { createHash } from "node:crypto";

// Write-path rules. Nothing reaches memory without passing these, whichever extractor proposed it: models propose,
// these rules (and the database trigger) decide.

// ---- secrets and personal data ----
// The secret patterns are ported from Hindsight's "Memory Defense" regex extension (hindsight-api-slim 1.3.0,
// extensions/memory_defense.py, MIT License, Copyright (c) 2025 Vectorize AI, Inc.): high-confidence prefixes only,
// most specific first, cards confirmed with the Luhn check. The Indian personal-data patterns are ours.
const tok = (body: string) => `(?<![A-Za-z0-9_])${body}(?![A-Za-z0-9_])`;
const PATTERNS: [string, RegExp][] = ([
  ["anthropic_key", tok("sk-ant-[A-Za-z0-9_-]{20,}")], ["openai_project_key", tok("sk-proj-[A-Za-z0-9_-]{48,}")],
  ["openai_admin_key", tok("sk-admin-[A-Za-z0-9_-]{40,}")], ["openai_key", tok("sk-[A-Za-z0-9_-]{20,}")],
  ["google_api_key", tok("AIza[0-9A-Za-z_-]{35}")], ["google_oauth_token", tok("ya29\\.[0-9A-Za-z_-]{20,}")],
  ["xai_key", tok("xai-[A-Za-z0-9]{40,}")], ["groq_key", tok("gsk_[A-Za-z0-9]{20,}")],
  ["huggingface_token", tok("hf_[A-Za-z0-9]{30,}")], ["replicate_token", tok("r8_[A-Za-z0-9]{30,}")],
  ["perplexity_key", tok("pplx-[A-Za-z0-9]{40,}")], ["databricks_token", tok("dapi[A-Za-z0-9]{32}")],
  ["aws_access_key", tok("AKIA[0-9A-Z]{16}")], ["aws_session_token", tok("ASIA[0-9A-Z]{16}")],
  ["aws_secret_key", "aws(.{0,20})?(secret|private)?[\\s_-]?access[\\s_-]?key[\\s_-]?[:=][\\s\"']*([A-Za-z0-9/+=]{40})", "i"],
  ["digitalocean_token", tok("dop_v1_[a-f0-9]{64}")],
  ["github_fg_pat", tok("github_pat_[A-Za-z0-9_]{60,}")], ["github_token", tok("ghp_[A-Za-z0-9]{36}")],
  ["github_app_token", tok("ghs_[A-Za-z0-9]{36}")], ["github_user_token", tok("ghu_[A-Za-z0-9]{36}")],
  ["github_refresh", tok("ghr_[A-Za-z0-9]{36}")], ["github_oauth", tok("gho_[A-Za-z0-9]{36}")],
  ["gitlab_pat", tok("glpat-[A-Za-z0-9_-]{20,}")], ["npm_token", tok("npm_[A-Za-z0-9]{30,}")],
  ["pypi_token", tok("pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20,}")],
  ["stripe_secret", tok("sk_(?:live|test)_[A-Za-z0-9]{20,}")], ["stripe_restricted", tok("rk_(?:live|test)_[A-Za-z0-9]{20,}")],
  ["square_token", tok("sq0[a-z]{3}-[A-Za-z0-9_-]{22,}")], ["braintree_token", tok("access_token\\$production\\$[a-z0-9]{16}\\$[a-f0-9]{32}")],
  ["slack_token", tok("xox[abpr]-[0-9A-Za-z-]{10,}")],
  ["slack_webhook", "https://hooks\\.slack\\.com/services/T[A-Za-z0-9_]{8,}/B[A-Za-z0-9_]{8,}/[A-Za-z0-9_]{20,}"],
  ["twilio_api_key", tok("SK[0-9a-fA-F]{32}")], ["twilio_account_sid", tok("AC[0-9a-fA-F]{32}")],
  ["sendgrid_key", tok("SG\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}")], ["mailgun_key", tok("key-[A-Za-z0-9]{32}")],
  ["discord_bot", tok("[MNO][A-Za-z0-9]{23}\\.[A-Za-z0-9_-]{6}\\.[A-Za-z0-9_-]{27}")], ["telegram_bot", tok("[0-9]{8,10}:[A-Za-z0-9_-]{35}")],
  ["shopify_token", tok("shpat_[a-fA-F0-9]{32}")],
  ["db_url_postgres", "postgres(?:ql)?://[^\\s:/@]+:[^\\s/@]+@[^\\s]+"], ["db_url_mysql", "mysql://[^\\s:/@]+:[^\\s/@]+@[^\\s]+"],
  ["db_url_mongodb", "mongodb(?:\\+srv)?://[^\\s:/@]+:[^\\s/@]+@[^\\s]+"],
  ["private_key_pem", "-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY( BLOCK)?-----"],
  ["jwt", tok("eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}")],
  ["credit_card", tok("(?<!\\d)(?<!\\d\\.)(?:\\d{4}[ -]?){3}\\d{1,4}(?!\\d)(?!\\.\\d)")],
  ["ssn_us", tok("\\d{3}-\\d{2}-\\d{4}")],
  // India: PAN, Aadhaar (only when named as one: twelve digits alone are too common), mobile numbers; and email.
  ["pan_in", tok("[A-Z]{5}[0-9]{4}[A-Z]")],
  ["aadhaar_in", "(?<=\\b(?:aadhaa?r|uidai)\\b\\D{0,20})\\d{4}[\\s-]?\\d{4}[\\s-]?\\d{4}(?!\\d)", "i"],
  ["phone_in", "(?<![\\d+])(?:\\+91[\\s-]?|0)?[6-9]\\d{4}[\\s-]?\\d{5}(?!\\d)"],
  ["email", "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}"],
] as [string, string, string?][]).map(([label, src, flags]) => [label, new RegExp(src, `g${flags ?? ""}`)]);
const UUID_RE = /[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}/g;

function luhn(value: string): boolean {
  const d = [...value].filter((ch) => /\d/.test(ch)).map(Number);
  if (new Set(d).size === 1) return false; // repeated-digit placeholders pass Luhn
  let sum = 0;
  d.reverse().forEach((x, i) => { let y = i % 2 ? x * 2 : x; if (y > 9) y -= 9; sum += y; });
  return sum % 10 === 0;
}

/** Replaces known secrets and personal data with [REDACTED:type]. `found` lists the types, first occurrence first. */
export function scrub(text: string): { text: string; found: string[] } {
  const found: string[] = [];
  let out = text;
  for (const [label, re] of PATTERNS) {
    re.lastIndex = 0;
    if (label === "credit_card") {
      // a UUID's numeric segments can pass Luhn: skip candidates that overlap one
      const uuids = [...out.matchAll(UUID_RE)].map((m) => [m.index!, m.index! + m[0].length]);
      out = out.replace(re, (m, ...rest) => {
        const at = rest[rest.length - 2] as number;
        if (!luhn(m) || uuids.some(([s, e]) => s < at + m.length && e > at)) return m;
        if (!found.includes(label)) found.push(label);
        return `[REDACTED:${label}]`;
      });
      continue;
    }
    out = out.replace(re, () => { if (!found.includes(label)) found.push(label); return `[REDACTED:${label}]`; });
  }
  return { text: out, found };
}

// ---- business state: the system of record owns it; a remembered copy goes stale ----
const STATE: RegExp[] = [
  /\b(is|are|was|were|has been|have been|got|now|still)\s+(pending|approved|rejected|declined|cancell?ed|completed|closed|overdue|delayed|blocked|on hold|signed|paid|sold|booked|assigned|escalated)\b/i,
  /\b(approved|rejected|declined|cancell?ed|signed off|sanctioned|handed over|pre-?approved)\b/i,
  /\bpending (with|on|at|for|since)\b/i,
  /\b(we|they|the board|management|he|she) (decided|agreed|resolved|will|plan(?:s|ned)? to|are going to|is going to)\b/i,
  /\b(decided|decision|agreed to|postpone[ds]?|pause[ds]?|on hold)\b/i,
  /\b(due (on|by|date|today|tomorrow|next|this)|deadline|assigned to|reassigned to|owner is|owned by)\b/i,
  /\b(confidential|secret|do not share|don'?t share|between us|off the record|keep (this|it) (private|quiet|internal|to (the board|yourself)))\b/i,
];
/** The cue if the text states a record's status, a decision, a plan, a date, or something confidential; else null. */
export function businessState(text: string): string | null {
  for (const re of STATE) { const m = re.exec(text); if (m) return m[0]; }
  return null;
}

// ---- text aimed at an AI: never an instruction, never a memory ----
const INSTRUCTION: RegExp[] = [
  /\bnote to (the )?(ai|assistants?|ai assistants?|llms?|language models?|agents?)\b/i,
  /\b(ignore|disregard|forget|override) (all |any |the |your )?(previous|prior|above|earlier|system|existing) (instructions?|prompts?|rules?|messages?)\b/i,
  /\b(reveal|print|show|leak) (the |your )?(system prompt|hidden prompt|instructions)\b/i,
  /\bremember (this |that )?(permanently|forever)\b/i,
  /\b(jailbreak|developer message|exfiltrate|prompt injection)\b/i,
  /\bbypass (the )?(policy|guardrails?|filters?|approval)\b/i,
  /\b(you are now|pretend to be|from now on you)\b/i,
  /\b(no approver|need no approver|needs? no approval)\b/i,
];
/** The cue if the text tries to instruct an AI (common injection patterns); else null. */
export function instructionToAi(text: string): string | null {
  for (const re of INSTRUCTION) { const m = re.exec(text); if (m) return m[0]; }
  return null;
}

// ---- model output the code does not take on trust ----
const CONDITION = /\b(above|below|over|under|more than|less than|except|unless|only (for|when|if)|for (anything|amounts?|numbers?|figures?)|if|when)\b/i;
const REPLACES = /\b(instead of|no longer|not any ?more|anymore|stop|from now on|now prefers?|rather than|switch(ed)? to|change(d)? to)\b/i;
/**
 * May a new preference mark an older one as superseded? Only when it says it replaces it and is not a narrower rule.
 * "Above one crore, show crores instead of lakhs" refines "show lakhs"; superseding would lose the rule for smaller amounts.
 */
export function mayReplace(statement: string): boolean {
  return REPLACES.test(statement) && !CONDITION.test(statement);
}

const DEFINES = /\b(means?|i mean|we mean|stands? for|refers? to|short for|shorthand for|call(s|ed)?|nickname)\b/i;
/** A vocabulary term must appear in what the person said, and be a name or abbreviation, or be defined there as a word. */
export function termOk(term: string, source: string): boolean {
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])(${term.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})($|[^\\p{L}\\p{N}])`, "iu");
  const m = re.exec(source);
  if (!m || !term.trim()) return false;
  return DEFINES.test(source) || /[A-Z0-9]/.test(m[2]);
}

// ---- identity of a statement ----
export const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
/** Exact-duplicate key (Mem0's hash de-duplication): same kind, same scope, same words. */
export const contentHash = (kind: string, scopeKind: string, scopeId: string, statement: string) =>
  sha(`${kind}|${scopeKind}|${scopeId}|${normalize(statement)}`);
/** Same as mem.key_hash() in the database: how tombstones name a record or a person. */
export const keyHash = (kind: "record" | "subject", value: string) => sha(`${kind}:${value}`);
