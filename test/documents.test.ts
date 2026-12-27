import assert from "node:assert/strict";
import { describe as suite, it } from "node:test";
import { chunk, fileText, pdfPages, renderFields } from "../src/documents.js";
import { toStore, vectorLiteral } from "../src/embed.js";
import { makePdf } from "./pdf-fixture.js";

suite("knowledge tree: reading documents (no database)", () => {
  it("extracts PDF text page by page", async () => {
    const pages = await pdfPages(makePdf(["Site inspection report\nTrench walls soft on the north side", "Page two: shoring before re-laying"]));
    assert.equal(pages.length, 2);
    assert.match(pages[0], /Trench walls soft/);
    assert.match(pages[1], /shoring before re-laying/);
  });
  it("reads text files and refuses types it cannot read", async () => {
    assert.deepEqual(await fileText(new TextEncoder().encode("hello"), "note.txt"), ["hello"]);
    assert.equal(await fileText(new Uint8Array([1, 2, 3]), "photo.jpg", "image/jpeg"), null);
  });
  it("renders a generated document's stored fields as lines, leaving out contact details", () => {
    const text = renderFields({ buyer: { name: "Jordan Lee", email: "x@example.com", phone: "900" }, unit: { number: "CT-029", area: "6900 sqft" },
      schedule: [{ name: "On booking", share: "10%", amount: "₹2,03,15,000.00" }, { name: "Plinth", share: "15%" }], setting: { footer: null } });
    assert.match(text, /Buyer: Name: Jordan Lee/);
    assert.match(text, /Unit: Number: CT-029; Area: 6900 sqft/);
    assert.match(text, /1\. Name: On booking; Share: 10%; Amount: ₹2,03,15,000\.00/);
    assert.ok(!/example\.com|Phone|Setting/.test(text));
  });
  it("splits long text into passages at line or sentence ends, never longer than the size", () => {
    const parts = chunk(Array.from({ length: 40 }, (_, i) => `Sentence number ${i} about the drain trench.`).join(" "), 200);
    assert.ok(parts.length > 5);
    assert.ok(parts.every((p) => p.length <= 200));
    assert.ok(parts.every((p) => /\.$/.test(p)), "each passage ends at a sentence end");
  });
  it("pads small-model vectors to the stored width without changing them", () => {
    const v = toStore([0.6, 0.8]);
    assert.equal(v.length, 1024);
    assert.deepEqual(v.slice(0, 2), [0.6, 0.8]);
    assert.ok(v.slice(2).every((x) => x === 0));
    assert.ok(vectorLiteral([0.5]).startsWith("[0.500000,0.000000"));
  });
});
