import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { certify, draftPack } from "../src/draft.js";
import type { Catalog, CatalogColumn } from "../src/connectors/types.js";
import { loadPack, PackError, parsePack, toOntology } from "../src/pack.js";

const BASE = `
name: t
sources: { main: { kind: postgres, url_env: X } }
types:
  customer: { status: certified, table: customers, key: id, label: name, access: everyone, properties: { name: text } }
  order: { status: certified, table: orders, key: id, access: { inherit: order_customer }, properties: { total: number } }
links:
  order_customer: { status: certified, from: order, to: customer, inverse: orders, via: { table: orders, from: id, to: customer_id } }
`;
const problems = (text: string) => { try { parsePack(text); return []; } catch (e) { assert.ok(e instanceof PackError, String(e)); return e.problems; } };

describe("packs", () => {
  it("a valid pack becomes an ontology", () => {
    const o = toOntology(parsePack(BASE));
    assert.deepEqual([Object.keys(o.types), Object.keys(o.links)], [["customer", "order"], ["order_customer"]]);
    assert.deepEqual(o.types.order.numbers, ["total"]);
  });
  it("every problem is reported at once, in plain words", () => {
    const p = problems(BASE.replace("url_env: X", "url: postgres://u:p@h/db").replace("label: name", "label: nme").replace("table: orders, key: id, access", "table: orders; drop, key: id, access").replace("to: customer, inverse", "to: custmer, inverse"));
    for (const re of [/do not put a connection string in the pack/, /label names "nme"/, /table must be a table name/, /custmer/]) assert.ok(p.some((x) => re.test(x)), `${re}: ${p.join(" | ")}`);
  });
  it("a type with no access rule is closed, and an unknown rule is refused", () => {
    assert.equal(parsePack(BASE.replace("access: everyone, ", "")).types.customer.access, "nobody");
    assert.ok(problems(BASE.replace("access: everyone", "access: everybody")).some((x) => /access is nobody, everyone/.test(x)));
    assert.ok(problems(BASE.replace("access: everyone", "access: connector")).some((x) => /only for module sources/.test(x)));
  });
  it("access that inherits in a circle, or through a link kept elsewhere, is refused", () => {
    assert.ok(problems(BASE.replace("access: everyone", "access: { inherit: order_customer }")).some((x) => /can only inherit through a link stored in its own table/.test(x)));
    const loop = `${BASE}  order_parent: { from: order, to: order, inverse: children, via: { table: orders, from: id, to: parent_id } }\n`.replace("inherit: order_customer", "inherit: order_parent");
    assert.ok(problems(loop).some((x) => /circle/.test(x)));
  });
  it("drafts are not served, and a link is served only when both its ends are", () => {
    const p = parsePack(BASE.replace("customer: { status: certified", "customer: { status: draft"));
    assert.deepEqual([Object.keys(toOntology(p).types), Object.keys(toOntology(p).links)], [["order"], []]);
    assert.deepEqual(Object.keys(toOntology(p, { drafts: true }).types), ["customer", "order"]);
  });
  it("both example packs are valid", () => {
    for (const d of ["support-desk", "clinic"]) assert.ok(loadPack(fileURLToPath(new URL(`../examples/${d}/pack.yaml`, import.meta.url))).name);
  });
});

const col = (name: string, type: CatalogColumn["type"] = "text", extra: Partial<CatalogColumn> = {}): CatalogColumn => ({ name, type, dbType: type, nullable: true, ...extra });
const table = (name: string, columns: CatalogColumn[], key = ["id"]) => ({ name: `public.${name}`, schema: "public", table: name, key, columns: [col("id", "number"), ...columns], rows: 10 });
const fk = (t: string, column: string, ref: string, declared = true) => ({ table: `public.${t}`, column, refTable: `public.${ref}`, refColumn: "id", declared, evidence: declared ? "declared foreign key" : "10 of 10 values found" });
const CAT: Catalog = {
  tables: [table("authors", [col("full_name"), col("password_hash")]), table("books", [col("Title"), col("genre", "text", { values: ["crime", "poetry"] }), col("authorId", "number"), col("due_on", "date")]),
    table("tags", [col("name")]), { ...table("book_tags", [col("book_id", "number"), col("tag_id", "number")], ["book_id", "tag_id"]), columns: [col("book_id", "number"), col("tag_id", "number")] },
    { ...table("log", [col("line")], []) }, table("notes", [col("status", "text", { values: ["new"] }), col("body"), col("book_id", "number")])],
  fks: [fk("books", "authorId", "authors", false), fk("book_tags", "book_id", "books"), fk("book_tags", "tag_id", "tags"), fk("notes", "book_id", "books")], unlinked: [],
};

describe("drafting a pack from a catalog", () => {
  const { yaml, report } = draftPack(CAT, { name: "library", source: "main", urlEnv: "X" }), pack = parsePack(yaml);
  it("the draft is valid, starts closed and starts uncertified", () => {
    assert.deepEqual(Object.keys(pack.types), ["author", "book", "tag", "note"]);
    assert.ok(Object.values(pack.types).every((t) => t.access === "nobody" && t.status === "draft"));
    assert.deepEqual(toOntology(pack).types, {});
  });
  it("names, values, dates and labels come from the columns", () => {
    assert.equal(pack.types.book.label, "title");
    assert.equal(pack.types.book.properties.title.column, "Title");
    assert.deepEqual(pack.types.book.properties.genre.values, ["crime", "poetry"]);
    assert.deepEqual(pack.types.book.dates, { due: "due_on" });
    assert.equal(pack.types.note.label, "body", "a category column is not a name");
  });
  it("a column that looks like a secret never enters the draft", () => {
    assert.ok(!yaml.includes("password"));
    assert.deepEqual(report.hidden, ["public.authors.password_hash"]);
  });
  it("declared and guessed keys and join tables become links, with the evidence written beside them", () => {
    assert.deepEqual(Object.entries(pack.links).map(([n, l]) => [n, l.from, l.to]), [["book_author", "book", "author"], ["note_book", "note", "book"], ["book_tags", "book", "tag"]]);
    assert.equal(report.guessed, 1);
    assert.match(yaml, /# 10 of 10 values found\n\s+book_author:/);
  });
  it("a table without a primary key is left out, and the report says so", () => assert.match(report.skipped.join(), /log: it has no primary key/));
  it("the same catalog gives the same draft", () => assert.equal(draftPack(CAT, { name: "library", source: "main", urlEnv: "X" }).yaml, yaml));
  it("certify marks what was named and keeps the comments", () => {
    const doc = parseDocument(yaml);
    assert.deepEqual(certify(doc, ["book"]), ["book"]);
    assert.deepEqual(certify(doc, ["book"]), [], "already done");
    const text = doc.toString({ lineWidth: 160 });
    assert.deepEqual(Object.keys(toOntology(parsePack(text)).types), ["book"]);
    assert.match(text, /# 10 of 10 values found/);
  });
});
