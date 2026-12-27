// Small English helpers shared by the drafter (table names to type names) and the planner (type names to nouns).
const IRREGULAR: Record<string, string> = { people: "person", children: "child", men: "man", women: "woman", staff: "staff", data: "data", series: "series", status: "status", news: "news", addresses: "address", statuses: "status" };
const PLURAL = Object.fromEntries(Object.entries(IRREGULAR).filter(([p, s]) => p !== s && p !== "statuses").map(([p, s]) => [s, p]));

/** "customers" to "customer", "order_items" to "order_item", "categories" to "category". */
export function singular(name: string): string {
  const parts = name.split("_"), w = parts.pop()!;
  const s = IRREGULAR[w] ?? (/(ss|us|is)$/.test(w) ? w : /ies$/.test(w) && w.length > 4 ? w.slice(0, -3) + "y" : /(ches|shes|xes|sses|zes)$/.test(w) ? w.slice(0, -2) : /s$/.test(w) && w.length > 2 ? w.slice(0, -1) : w);
  return [...parts, s].join("_");
}
export function plural(name: string): string {
  const parts = name.split("_"), w = parts.pop()!;
  const p = PLURAL[w] ?? (IRREGULAR[w] === w ? w : /[^aeiou]y$/.test(w) ? w.slice(0, -1) + "ies" : /(s|x|z|ch|sh)$/.test(w) ? w + "es" : w + "s");
  return [...parts, p].join("_");
}
/** "createdAt" and "Created At" to "created_at". */
export const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
/** "ticket_comment" or "crm.ticket_comment" to "ticket comment". */
export const human = (s: string) => s.replace(/^.*\./, "").replace(/_/g, " ");
export const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
