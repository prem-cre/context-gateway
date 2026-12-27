import type pg from "pg";
import type { Claims } from "./token.js";

export type Outcome = "allowed" | "denied" | "error";

/** Appends to the current tenant's hash chain. Must run in the same transaction as the read it records. */
export async function appendLedger(
  c: pg.PoolClient, claims: Claims, operation: string, target: string | null,
  outcome: Outcome, reason: string | null, domain: string, cluster: string,
): Promise<number> {
  const r = await c.query("SELECT core.ledger_append($1,$2,$3,$4,$5,$6,$7,$8,$9) AS seq",
    [claims.subject, claims.actor, claims.purpose, operation, target, outcome, reason, domain, cluster]);
  return Number(r.rows[0].seq);
}
