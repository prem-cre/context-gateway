import { readFileSync } from "node:fs";
import pg from "pg";
import { OWNER_URL } from "../src/db.js";

/** Creates (or recreates) an example database next to the gateway's own, with a login that can only read it. */
export async function seedExample(db: "example_support_desk" | "example_clinic", file: string): Promise<string> {
  const at = (name: string) => { const u = new URL(OWNER_URL); u.pathname = `/${name}`; return u.toString(); };
  const admin = new pg.Client({ connectionString: OWNER_URL });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${db}`);
    await admin.query("DO $$ BEGIN CREATE ROLE example_reader LOGIN PASSWORD 'reader_dev_pw'; EXCEPTION WHEN duplicate_object THEN NULL; END $$");
  } finally { await admin.end(); }
  const c = new pg.Client({ connectionString: at(db) });
  await c.connect();
  try {
    await c.query(readFileSync(file, "utf8"));
    for (const { s } of (await c.query("SELECT nspname AS s FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'")).rows)
      await c.query(`GRANT USAGE ON SCHEMA "${s}" TO example_reader; GRANT SELECT ON ALL TABLES IN SCHEMA "${s}" TO example_reader`);
  } finally { await c.end(); }
  const u = new URL(at(db)); u.username = "example_reader"; u.password = "reader_dev_pw";
  return u.toString();
}
