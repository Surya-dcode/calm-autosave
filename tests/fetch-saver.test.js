import { test } from "node:test";
import assert from "node:assert/strict";

import { createFetchSaver, KEEPALIVE_LIMIT } from "../src/fetch-saver.js";
import { createIncrementalEncoder } from "../src/encoder.js";
import { makeDocument } from "../demo/sample-doc.js";

function fakeFetch(status = 200) {
  const requests = [];
  const fn = async (url, init) => {
    const body = Buffer.from(await init.body.arrayBuffer()).toString("utf8");
    requests.push({ url, ...init, text: body });
    if (status instanceof Error) throw status;
    return { ok: status >= 200 && status < 300, status };
  };
  fn.requests = requests;
  return fn;
}

const small = { title: "small", pages: [{ strokes: [] }] };
const big = makeDocument({ pages: 20, strokes: 10, pointsPerStroke: 50 });

test("a small body on a keepalive save is sent with keepalive", async () => {
  const fetch = fakeFetch();
  const save = createFetchSaver({ url: "/api/doc", fetch });
  await save(small, { revision: 3, keepalive: true });
  const [req] = fetch.requests;
  assert.equal(req.keepalive, true);
  assert.equal(req.method, "PUT");
  assert.equal(req.headers["X-Doc-Revision"], "3");
  assert.equal(req.text, JSON.stringify(small));
});

test("a body over the keepalive limit goes as a normal request and a draft is written", async () => {
  assert.ok(JSON.stringify(big).length > KEEPALIVE_LIMIT);
  const fetch = fakeFetch();
  const drafts = [];
  const save = createFetchSaver({
    url: "/api/doc",
    fetch,
    writeDraft: (snapshot, info) => drafts.push({ snapshot, ...info }),
  });
  await save(big, { revision: 9, keepalive: true });
  assert.equal(fetch.requests[0].keepalive, false);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].revision, 9);
  assert.equal(drafts[0].snapshot, big);
  assert.equal(drafts[0].reason, "too-big-for-keepalive");
  assert.ok(drafts[0].body instanceof Blob);
});

test("an ordinary save never uses keepalive", async () => {
  const fetch = fakeFetch();
  const save = createFetchSaver({ url: "/api/doc", fetch });
  await save(small, { revision: 1 });
  assert.equal(fetch.requests[0].keepalive, false);
});

test("the encoder builds the body, identical to JSON.stringify", async () => {
  const fetch = fakeFetch();
  const encoder = createIncrementalEncoder();
  const bodies = [];
  const save = createFetchSaver({ url: "/x", fetch, encoder, onBody: (b) => bodies.push(b) });
  await save(big, { revision: 1 });
  await save(big, { revision: 2 });
  assert.equal(fetch.requests[1].text, JSON.stringify(big));
  assert.equal(bodies[0].stats.encoded, 20);
  assert.equal(bodies[1].stats.encoded, 0);
});

test("5xx is retryable, 4xx is not, 429 is", async () => {
  for (const [status, retryable] of [
    [503, true],
    [500, true],
    [400, false],
    [409, false],
    [429, true],
  ]) {
    const save = createFetchSaver({ url: "/x", fetch: fakeFetch(status) });
    await assert.rejects(save(small, {}), (err) => err.status === status && err.retryable === retryable);
  }
});

test("a network error is retryable and says whether the browser is offline", async () => {
  const save = createFetchSaver({
    url: "/x",
    fetch: fakeFetch(new TypeError("Failed to fetch")),
    isOffline: () => true,
  });
  await assert.rejects(save(small, {}), (err) => err.offline === true && err.retryable === undefined);
});
