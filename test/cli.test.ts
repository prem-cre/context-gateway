import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyToken } from "../src/token.js";
import { seedExample } from "../examples/seed.js";
import { OWNER_URL, pool } from "../src/db.js";
import { wipe } from "./world.js";

const root = fileURLToPath(new URL("..", import.meta.url)), SECRET = "0123456789abcdef0123456789abcdef", dir = mkdtempSync(join(tmpdir(), "cgw-")), file = join(dir, "pack.yaml");
let env: NodeJS.ProcessEnv;
const cgw = (...args: string[]) => new Promise<{ code: number; out: string }>((ok) => execFile(process.execPath, ["--import", "tsx", "src/cli.ts", ...args, "--pack", file], { cwd: root, env }, (e, o, err) => ok({ code: e ? Number(e.code) : 0, out: o + err })));
before(async () => { env = { ...process.env, GATEWAY_SECRET: SECRET, CLINIC_DATABASE_URL: await seedExample("example_clinic", join(root, "examples/clinic/schema.sql")) }; });
after(async () => { rmSync(dir, { recursive: true }); const o = pool(OWNER_URL); await wipe(o); await o.end(); });

describe("cgw: from a database to an answer", () => {
  it("init drafts a pack and does not overwrite one", async () => {
    const r = await cgw("init", "--name", "my-clinic", "--url-env", "CLINIC_DATABASE_URL");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /4 record types and 4 links drafted/);
    const again = await cgw("init", "--url-env", "CLINIC_DATABASE_URL");
    assert.equal(again.code, 1);
    assert.match(again.out, /already exists/);
  });
  it("nothing is served until a person certifies it", async () => assert.match((await cgw("sync")).out, /no type in this pack is certified yet/));
  it("certify, sync and ask: still closed, because nobody has decided the access rules", async () => {
    assert.match((await cgw("certify", "--all")).out, /certified: /);
    assert.equal((await cgw("sync")).code, 0);
    const r = await cgw("ask", "How many patients are there?", "--as", "noor");
    assert.match(r.out, /3 matching record\(s\) or passage\(s\) are withheld/);
  });
  it("one access rule later the person sees their own patients", async () => {
    const text = readFileSync(file, "utf8"), at = text.indexOf("  patient:"), rule = `access: { sql: "t.\\"primaryDoctorId\\" IN (SELECT d.id FROM clinic.\\"Doctors\\" d WHERE d.login = :subject)" }`;
    assert.ok(at > 0);
    writeFileSync(file, text.slice(0, at) + text.slice(at).replace(/access: nobody.*/, rule));
    const r = await cgw("ask", "How many patients are there?", "--as", "noor");
    assert.match(r.out, /patients: 2\./);
  });
  it("token signs for one person", async () => {
    const t = (await cgw("token", "--as", "noor", "--hours", "1")).out.trim();
    assert.equal(verifyToken(t, SECRET).subject, "noor");
  });
  it("mistakes are explained", async () => {
    assert.match((await cgw("ask", "x")).out, /--as <person> is required/);
    assert.equal((await cgw("nonsense")).code, 2);
    writeFileSync(file, "name: x\ntypes: {}\n");
    assert.match((await cgw("check")).out, /at least one source is required/);
  });
});
