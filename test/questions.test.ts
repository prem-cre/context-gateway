import "./work-ontology.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { analyse, pathsBetween, whereOf } from "../src/context.js";
import { createdRange } from "../src/dates.js";
import type { Ontology } from "../src/ontology.js";

const TODAY = "2026-11-21"; // a Saturday
describe("dates in questions", () => {
  it("reads a creation date written in words, with or without a year", () => {
    assert.deepEqual(createdRange("List all tasks created on 7 November 2026", TODAY), { from: "2026-11-07", to: "2026-11-07" });
    assert.deepEqual(createdRange("tasks created on the 5th of March", TODAY), { from: "2026-03-05", to: "2026-03-05" });
    assert.deepEqual(createdRange("tasks created on March 5", TODAY), { from: "2026-03-05", to: "2026-03-05" });
    assert.deepEqual(createdRange("tasks created on 2026-11-07", TODAY), { from: "2026-11-07", to: "2026-11-07" });
    assert.deepEqual(createdRange("tasks created on 07/11/2026", TODAY), { from: "2026-11-07", to: "2026-11-07" }, "day/month/year");
  });
  it("puts a date without a year in the past, never the future", () => {
    assert.deepEqual(createdRange("tasks raised on 5 December", TODAY), { from: "2025-12-05", to: "2025-12-05" });
  });
  it("reads ranges and open-ended dates", () => {
    assert.deepEqual(createdRange("tasks created between 1 and 10 March 2026", TODAY), { from: "2026-03-01", to: "2026-03-10" });
    assert.deepEqual(createdRange("tasks created between 1 March and 15 April", TODAY), { from: "2026-03-01", to: "2026-04-15" });
    assert.deepEqual(createdRange("tasks created since 10 November", TODAY), { from: "2026-11-10", to: TODAY });
    assert.deepEqual(createdRange("tasks created after 10 November", TODAY), { from: "2026-11-11", to: TODAY });
    assert.deepEqual(createdRange("tasks created before 1 January 2025", TODAY), { from: "0001-01-01", to: "2024-12-31" });
    assert.deepEqual(createdRange("tasks created in March", TODAY), { from: "2026-03-01", to: "2026-03-31" });
  });
  it("reads relative creation dates", () => {
    assert.deepEqual(createdRange("tasks created today", TODAY), { from: TODAY, to: TODAY });
    assert.deepEqual(createdRange("what was added yesterday", TODAY), { from: "2026-11-20", to: "2026-11-20" });
    assert.deepEqual(createdRange("new tasks this week", TODAY), { from: "2026-11-16", to: TODAY });
    assert.deepEqual(createdRange("tasks created last week", TODAY), { from: "2026-11-09", to: "2026-11-15" });
    assert.deepEqual(createdRange("tasks created last month", TODAY), { from: "2026-10-01", to: "2026-10-31" });
    assert.deepEqual(createdRange("tasks created in the last 10 days", TODAY), { from: "2026-11-11", to: TODAY });
  });
  it("is not about creation unless the question says so", () => {
    assert.equal(createdRange("tasks due this week", TODAY), null);
    assert.equal(createdRange("What is the status of the Lighthouse project?", TODAY), null);
  });
});

describe("reading a question against the ontology", () => {
  const read = (q: string) => analyse(q, TODAY);
  it("type names and synonyms are the nouns, known values are the filters", () => {
    const a = read("Which urgent tasks are in progress?");
    assert.deepEqual([a.target, a.filters.values], ["work.task", { priority: ["urgent"], status: ["in_progress"] }]);
    assert.equal(read("List every employee").target, "hr.person");
    assert.equal(read("tasks that are not urgent").filters.values, undefined, "a negated value is not a filter for it");
  });
  it("groups by a property or by a linked type", () => {
    assert.deepEqual(read("How many tasks by priority?").groupBy, { prop: "priority" });
    const a = read("Which project has the most open tasks?");
    assert.deepEqual([a.target, a.groupBy], ["work.task", { type: "work.project" }]);
  });
  it("a date written in the question is a filter, not a name", () => {
    const a = read("List all tasks created on 7 November 2026");
    assert.deepEqual([a.filters.dates, a.phrases, a.entityText], [[{ on: "created", from: "2026-11-07", to: "2026-11-07" }], [], ""]);
    assert.deepEqual(whereOf(a, TODAY).where, { created_at: { gte: "2026-11-07", lt: "2026-11-08" } });
  });
  it("overdue means past its due date and not completed", () => assert.deepEqual(whereOf(read("Which tasks are overdue?"), TODAY).where, { due_date: { lt: TODAY }, completed_at: null }));
  it("a condition the type cannot answer is reported, never dropped in silence", () => {
    const w = whereOf(read("Which projects were created in March 2026?"), TODAY);
    assert.deepEqual([w.where, w.ignored], [{}, ['project has no "created" date']]);
  });
  it("names are found as written", () => assert.deepEqual(read("How is Atlas doing compared with Borealis Phase 2?").phrases, ["Atlas", "Borealis Phase 2"]));
  it("finds the shortest way between two types, in either direction", () => {
    assert.deepEqual(pathsBetween("crm.client", "work.approval"), [["has_project", "has_approval"]]);
    assert.deepEqual(pathsBetween("work.approval", "crm.client"), [["approval_of", "for_client"]]);
  });
  it("knows no business words of its own: another ontology changes what the same words mean", () => {
    const o: Ontology = { version: "x", types: { vessel: { module: "m", props: ["name"], label: "name" }, port: { module: "m", props: ["name"], label: "name" } }, links: { docked_at: { from: "vessel", to: "port", inverse: "berths" } }, metrics: {} };
    assert.deepEqual(pathsBetween("port", "vessel", o), [["berths"]]);
    assert.equal(read("How many vessels are there?").target, null);
  });
});
