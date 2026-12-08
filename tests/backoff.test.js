import { test } from "node:test";
import assert from "node:assert/strict";

import { backoffDelay } from "../src/backoff.js";

test("delays double up to the maximum", () => {
  const delays = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => backoffDelay(n, { random: () => 0 }));
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
});

test("jitter stays between half and all of the exponential delay", () => {
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const full = Math.min(60_000, 1000 * 2 ** (attempt - 1));
    for (const r of [0, 0.25, 0.5, 0.999]) {
      const d = backoffDelay(attempt, { random: () => r });
      assert.ok(d >= full / 2 && d <= full, `attempt ${attempt}, r ${r}: ${d}`);
    }
  }
});

test("options change the schedule", () => {
  assert.equal(backoffDelay(3, { baseMs: 500, factor: 3, jitter: 0 }), 4500);
  assert.equal(backoffDelay(0, { random: () => 0 }), 1000);
});
