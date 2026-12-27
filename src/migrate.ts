import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OWNER_URL, pool } from "./db.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");

export async function migrate(): Promise<string[]> {
  const p = pool(OWNER_URL);
  const applied: string[] = [];
  try {
    await p.query(
      "CREATE TABLE IF NOT EXISTS public.schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const done = new Set((await p.query("SELECT name FROM public.schema_migrations")).rows.map((r) => r.name));
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(f)) continue;
      const c = await p.connect();
      try {
        await c.query("BEGIN");
        await c.query(readFileSync(join(dir, f), "utf8"));
        await c.query("INSERT INTO public.schema_migrations (name) VALUES ($1)", [f]);
        await c.query("COMMIT");
        applied.push(f);
      } catch (e) {
        await c.query("ROLLBACK");
        throw new Error(`migration ${f} failed: ${(e as Error).message}`);
      } finally {
        c.release();
      }
    }
  } finally {
    await p.end();
  }
  return applied;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) { // not a URL compare: the project path contains a space
  migrate().then((a) => console.log(a.length ? `applied: ${a.join(", ")}` : "up to date"));
}
