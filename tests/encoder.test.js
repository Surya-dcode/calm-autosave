import { test } from "node:test";
import assert from "node:assert/strict";

import { createIncrementalEncoder } from "../src/encoder.js";
import { addStroke, makeDocument, makeStroke, mulberry32 } from "../demo/sample-doc.js";

async function text(blob) {
  return Buffer.from(await blob.arrayBuffer()).toString("utf8");
}

async function bytesEqual(blob, value) {
  const a = Buffer.from(await blob.arrayBuffer());
  const b = Buffer.from(JSON.stringify(value), "utf8");
  return a.equals(b);
}

test("the body is byte-for-byte JSON.stringify of the whole document", async () => {
  const enc = createIncrementalEncoder();
  let doc = makeDocument({ pages: 12, strokes: 5, pointsPerStroke: 20, seed: 3 });
  assert.ok(await bytesEqual(enc.encode(doc), doc));

  const random = mulberry32(9);
  for (let i = 0; i < 20; i += 1) {
    doc = addStroke(doc, Math.floor(random() * 12), makeStroke(random, { points: 10 }));
    const blob = enc.encode(doc);
    assert.ok(await bytesEqual(blob, doc), `mismatch after edit ${i}`);
    assert.equal(blob.type, "application/json");
  }
});

test("only changed pages are encoded again", () => {
  const enc = createIncrementalEncoder();
  let doc = makeDocument({ pages: 50, strokes: 3, pointsPerStroke: 10 });

  enc.encode(doc);
  assert.deepEqual(
    { encoded: enc.lastStats.encoded, reused: enc.lastStats.reused },
    { encoded: 50, reused: 0 },
  );

  enc.encode(doc);
  assert.equal(enc.lastStats.encoded, 0);
  assert.equal(enc.lastStats.reused, 50);

  const random = mulberry32(1);
  doc = addStroke(doc, 7, makeStroke(random, { points: 5 }));
  doc = addStroke(doc, 31, makeStroke(random, { points: 5 }));
  enc.encode(doc);
  assert.equal(enc.lastStats.encoded, 2);
  assert.equal(enc.lastStats.reused, 48);

  // A top-level change (title, savedAt) re-encodes no pages.
  doc = { ...doc, title: "Renamed", savedAt: "2026-02-01T00:00:00.000Z" };
  enc.encode(doc);
  assert.equal(enc.lastStats.encoded, 0);
  assert.deepEqual(enc.totals, { encoded: 52, reused: 148 });
});

test("pages are encoded with JSON.stringify exactly once each (counted by toJSON calls)", async () => {
  const enc = createIncrementalEncoder();
  const calls = new Map();
  const page = (id) => ({
    id,
    toJSON() {
      calls.set(id, (calls.get(id) ?? 0) + 1);
      return { id, strokes: [] };
    },
  });
  let doc = { title: "t", pages: [page("a"), page("b"), page("c")] };
  enc.encode(doc);
  enc.encode(doc);
  doc = { ...doc, pages: [doc.pages[0], page("b"), doc.pages[2]] };
  const body = await text(enc.encode(doc));
  assert.equal(body, '{"title":"t","pages":[{"id":"a","strokes":[]},{"id":"b","strokes":[]},{"id":"c","strokes":[]}]}');
  assert.deepEqual(Object.fromEntries(calls), { a: 1, b: 2, c: 1 });
});

test("matches JSON.stringify on awkward values", async () => {
  const enc = createIncrementalEncoder();
  const sparse = [{ a: 1 }];
  sparse[3] = { b: 2 };
  const docs = [
    { pages: [] },
    { a: 1, pages: [{ x: 1 }], z: 2 }, // pages in the middle
    { pages: [{ x: 1 }], skip: undefined, fn() {}, n: null, nan: NaN, inf: -Infinity },
    { pages: [null, 1, "two", true, undefined, () => 1, Symbol("s"), [1, [2]]] },
    { pages: sparse },
    { pages: [{ text: "café \u{1F600}   \ud800 \"quoted\" \\ \n\t" }] },
    { pages: [{ when: new Date(Date.UTC(2026, 0, 2)) }] },
    { pages: [{ toJSON: () => undefined }] },
    { "é": 1, "": 2, 10: "numeric key first", pages: [{}] },
    { pages: [{ nested: { deep: [{ x: -0, y: 1e21, z: 0.1 + 0.2 }] } }] },
  ];
  for (const doc of docs) {
    assert.ok(await bytesEqual(enc.encode(doc), doc), JSON.stringify(doc));
  }
});

test("falls back to one JSON.stringify when the document cannot be split", async () => {
  const enc = createIncrementalEncoder();
  const cases = [
    { title: "no pages array" },
    { pages: "not an array" },
    [1, 2, 3],
    { pages: [{ a: 1 }], toJSON: () => ({ replaced: true }) },
    "just a string",
    null,
  ];
  for (const doc of cases) {
    assert.equal(await text(enc.encode(doc)), JSON.stringify(doc));
  }
});

test("a custom sections key works", async () => {
  const enc = createIncrementalEncoder({ sectionsKey: "slides" });
  const doc = { deck: "d", slides: [{ n: 1 }, { n: 2 }], pages: [{ ignored: true }] };
  assert.ok(await bytesEqual(enc.encode(doc), doc));
  assert.equal(enc.lastStats.encoded, 2);
});

test("a page mutated in place is stale until invalidated", async () => {
  const enc = createIncrementalEncoder();
  const doc = { pages: [{ n: 1 }] };
  enc.encode(doc);
  doc.pages[0].n = 2; // breaks the immutability rule
  assert.equal(await text(enc.encode(doc)), '{"pages":[{"n":1}]}');
  enc.invalidate(doc.pages[0]);
  assert.equal(await text(enc.encode(doc)), '{"pages":[{"n":2}]}');
});
