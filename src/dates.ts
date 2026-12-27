// Reading dates out of questions. Pure: no database, no model.
// ---- dates: "created on 5 March", "completed in October", "due on 10 December", "started between 1 and 10 March" ----
export type DateOn = "created" | "completed" | "due" | "start";
/** An inclusive YYYY-MM-DD range on one kind of date of a record (company time zone). */
export type DateFilter = { on: DateOn; from: string; to: string };
const MON = "(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)";
const DATE_RE = new RegExp(`\\b(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}/\\d{1,2}/\\d{4}|\\d{1,2}(?:st|nd|rd|th)?(?:\\s+of)?\\s+${MON}\\b\\.?(?:,?\\s+\\d{4})?|${MON}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?|(?<=\\b(?:in|during)\\s+)${MON}(?:\\s+\\d{4})?|${MON}\\s+\\d{4})\\b`, "gi");
const REL_RE = /\b(?:(?:last|past|previous|next|coming)\s+\d{1,3}\s+days?|today|yesterday|tomorrow|(?:this|last|previous|past|next|coming)\s+(?:week|month|year))\b/gi;
// the word that says which date a question means; the date written after it belongs to it
const VERBS: [DateOn, RegExp][] = [
  ["created", /\b(created|raised|opened|added|logged|filed|placed|ordered|submitted|new|changed|happened|moved|reassigned)\b/g],
  ["completed", /\b(completed|finished|closed|done|resolved|delivered|shipped)\b/g],
  ["due", /\b(due|deadlines?)\b/g],
  ["start", /\b(start(?:ed|s|ing)?|began|begins?|kicked off)\b/g],
];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const isoDay = (y: number, m: number, d: number): string | null => { const x = new Date(Date.UTC(y, m - 1, d)); return x.getUTCMonth() === m - 1 && x.getUTCDate() === d ? x.toISOString().slice(0, 10) : null; };
const shift = (iso: string, days: number) => { const x = new Date(`${iso}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + days); return x.toISOString().slice(0, 10); };
const monthEnd = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
const pad = (n: number) => String(n).padStart(2, "0");
const dayGap = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`));
/** Today's date where the organisation is: set GATEWAY_TIMEZONE (an IANA name). */
export const todayIn = (tz = process.env.GATEWAY_TIMEZONE ?? "UTC") => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

/**
 * One written date to a day range. A date written without a year is, for things that already happened (created,
 * completed), the most recent one not in the future; for plans (due, start), the one nearest today.
 */
function parseDate(s: string, today: string, past: boolean): { from: string; to: string } | null {
  const w = s.toLowerCase().replace(/(\d)(st|nd|rd|th)\b/g, "$1").replace(/\bof\b|[,.]/g, " ").replace(/\s+/g, " ").trim();
  const ty = Number(today.slice(0, 4));
  const mon = (x: string) => MONTHS.indexOf(x.slice(0, 3)) + 1;
  const pick = (y: number | null, make: (y: number) => { from: string; to: string } | null) => {
    if (y !== null) return make(y);
    const options = [ty - 1, ty, ty + 1].map(make).filter(Boolean) as { from: string; to: string }[];
    if (past) return options.filter((o) => o.from <= today).at(-1) ?? null;
    return options.sort((a, b) => dayGap(a.from, today) - dayGap(b.from, today))[0] ?? null;
  };
  const day = (y: number | null, m: number, d: number) => pick(y, (yy) => { const r = isoDay(yy, m, d); return r ? { from: r, to: r } : null; });
  let m: RegExpMatchArray | null;
  if ((m = w.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) return day(+m[1], +m[2], +m[3]);
  if ((m = w.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) return day(+m[3], +m[2], +m[1]); // day/month/year
  if ((m = w.match(/^(\d{1,2}) ([a-z]+)(?: (\d{4}))?$/))) return day(m[3] ? +m[3] : null, mon(m[2]), +m[1]);
  if ((m = w.match(/^([a-z]+) (\d{1,2})(?: (\d{4}))?$/))) return day(m[3] ? +m[3] : null, mon(m[1]), +m[2]);
  if ((m = w.match(/^([a-z]+)(?: (\d{4}))?$/))) {
    const mm = mon(m[1]);
    return pick(m[2] ? +m[2] : null, (yy) => ({ from: `${yy}-${pad(mm)}-01`, to: monthEnd(yy, mm) }));
  }
  return null;
}

/** "last week", "next 10 days", "this month" to a day range. */
function relRange(s: string, today: string): { from: string; to: string } | null {
  const t = s.toLowerCase().replace(/\s+/g, " ");
  const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
  const y = +today.slice(0, 4), mm = +today.slice(5, 7);
  let m: RegExpMatchArray | null;
  if ((m = t.match(/^(?:last|past|previous) (\d{1,3}) days?$/))) return { from: shift(today, -Number(m[1])), to: today };
  if ((m = t.match(/^(?:next|coming) (\d{1,3}) days?$/))) return { from: today, to: shift(today, Number(m[1])) };
  if (t === "today") return { from: today, to: today };
  if (t === "yesterday") return { from: shift(today, -1), to: shift(today, -1) };
  if (t === "tomorrow") return { from: shift(today, 1), to: shift(today, 1) };
  if (/^(last|previous|past) week$/.test(t)) return { from: shift(today, -dow - 7), to: shift(today, -dow - 1) };
  if (t === "this week") return { from: shift(today, -dow), to: shift(today, 6 - dow) };
  if (/^(next|coming) week$/.test(t)) return { from: shift(today, 7 - dow), to: shift(today, 13 - dow) };
  if (/^(last|previous|past) month$/.test(t)) { const py = mm === 1 ? y - 1 : y, pm = mm === 1 ? 12 : mm - 1; return { from: `${py}-${pad(pm)}-01`, to: monthEnd(py, pm) }; }
  if (t === "this month") return { from: `${today.slice(0, 7)}-01`, to: monthEnd(y, mm) };
  if (/^(next|coming) month$/.test(t)) { const ny = mm === 12 ? y + 1 : y, nm = mm === 12 ? 1 : mm + 1; return { from: `${ny}-${pad(nm)}-01`, to: monthEnd(ny, nm) }; }
  if (t === "this year") return { from: `${y}-01-01`, to: `${y}-12-31` };
  if (/^(last|previous|past) year$/.test(t)) return { from: `${y - 1}-01-01`, to: `${y - 1}-12-31` };
  return null;
}

/**
 * Pure: every date filter a question asks for, and where in the text each was written (so those words are not read as
 * names, and a relative window used here is not also read as a due window). "Tasks created in March and completed in
 * October" gives two filters. For "due", relative windows ("due this week") stay with the due-days filter.
 */
export function dateFilters(question: string, today: string): { dates: DateFilter[]; spans: [number, number][] } {
  const t = question.toLowerCase().replace(/[–—]/g, "-");
  const verbs = VERBS.flatMap(([on, re]) => [...t.matchAll(re)].map((m) => ({ on, at: m.index ?? 0, end: (m.index ?? 0) + m[0].length }))).sort((a, b) => a.at - b.at);
  if (!verbs.length) return { dates: [], spans: [] };
  const exprs = [
    ...[...t.matchAll(DATE_RE)].map((m) => ({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length, text: m[0], rel: false })),
    ...[...t.matchAll(REL_RE)].map((m) => ({ at: m.index ?? 0, end: (m.index ?? 0) + m[0].length, text: m[0], rel: true })),
  ].sort((a, b) => a.at - b.at);
  const dates: DateFilter[] = [], spans: [number, number][] = [];
  verbs.forEach((v, i) => {
    if (dates.some((d) => d.on === v.on)) return;
    const stop = verbs[i + 1]?.at ?? t.length;
    const mine = exprs.filter((e) => e.at >= v.end && e.at < stop && !(v.on === "due" && e.rel));
    if (!mine.length) return;
    const past = v.on === "created" || v.on === "completed";
    const open = past ? today : "9999-12-31";
    const range = (e: typeof mine[number]) => (e.rel ? relRange(e.text, today) : parseDate(e.text, today, past));
    const first = range(mine[0]); if (!first) return;
    const before = t.slice(v.end, mine[0].at);
    let r: { from: string; to: string } = first;
    const second = mine[1] && /\b(between|from)\b/.test(t.slice(v.end, mine[1].at)) ? range(mine[1]) : null;
    const lone = before.match(/\b(?:between|from)\s+(\d{1,2})(?:st|nd|rd|th)?\s+(?:and|to|-)\s*$/);
    if (second) r = { from: first.from, to: second.to };
    else if (lone) { const f = isoDay(+first.from.slice(0, 4), +first.from.slice(5, 7), +lone[1]); if (f) r = { from: f, to: first.to }; }
    else if (/\b(since|from|on or after)\s*$/.test(before)) r = { from: first.from, to: open };
    else if (/\bafter\s*$/.test(before)) r = { from: shift(first.to, 1), to: open };
    else if (/\b(before|prior to)\s*$/.test(before)) r = { from: "0001-01-01", to: shift(first.from, -1) };
    else if (/\b(until|till|up to|on or before|by)\s*$/.test(before)) r = { from: "0001-01-01", to: first.to };
    // "created in the last 7 days" / "created this week" never reach past today
    if (past && r.to > today && r.to !== "9999-12-31") r = { ...r, to: today };
    dates.push({ on: v.on, ...r });
    for (const e of second ? mine.slice(0, 2) : mine.slice(0, 1)) spans.push([e.at, e.end]);
    if (lone) spans.push([v.end, mine[0].at]);
  });
  return { dates, spans };
}

/** Pure: the creation-date range a question asks for, or null. */
export function createdRange(question: string, today: string): { from: string; to: string } | null {
  const d = dateFilters(question, today).dates.find((x) => x.on === "created");
  return d ? { from: d.from, to: d.to } : null;
}

const DATE_VERB: Record<DateOn, string> = { created: "created", completed: "completed", due: "due", start: "starting" };
export const dateLabel = (d: DateFilter) => {
  const v = DATE_VERB[d.on];
  if (d.from === d.to) return `${v} on ${d.from}`;
  if (d.from === "0001-01-01") return `${v} on or before ${d.to}`;
  if (d.to === "9999-12-31") return `${v} on or after ${d.from}`;
  return `${v} ${d.from} to ${d.to}`;
};
