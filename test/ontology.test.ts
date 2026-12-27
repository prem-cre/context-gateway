import "./work-ontology.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ONTOLOGY, SNAPSHOT, resolveStep, snapshotOf } from "../src/ontology.js";

describe("ontology", () => {
  it("every link joins two defined types", () => {
    for (const [name, l] of Object.entries(ONTOLOGY.links)) {
      assert.ok(ONTOLOGY.types[l.from], `${name}: unknown from-type ${l.from}`);
      assert.ok(ONTOLOGY.types[l.to], `${name}: unknown to-type ${l.to}`);
    }
  });
  it("forward and inverse names are all distinct", () => {
    const names = Object.entries(ONTOLOGY.links).flatMap(([n, l]) => [n, l.inverse]);
    assert.equal(new Set(names).size, names.length);
  });
  it("resolves a forward step and its inverse", () => {
    assert.deepEqual(resolveStep("has_project"), { link: "has_project", direction: "out", from: "crm.client", to: "work.project" });
    assert.deepEqual(resolveStep("for_client"), { link: "has_project", direction: "in", from: "work.project", to: "crm.client" });
    assert.equal(resolveStep("nope"), undefined);
  });
  it("has a stable snapshot hash that changes when the ontology changes", () => {
    assert.match(SNAPSHOT, /^[0-9a-f]{64}$/);
    assert.equal(snapshotOf(ONTOLOGY), SNAPSHOT);
    const changed = structuredClone(ONTOLOGY);
    changed.types["work.project"].props.push("budget");
    assert.notEqual(snapshotOf(changed), SNAPSHOT);
  });
});
