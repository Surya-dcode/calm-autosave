import { test } from "node:test";
import assert from "node:assert/strict";

import { createAutosave } from "../src/scheduler.js";
import { createFakeClock, createFakeSave } from "./helpers/fake-clock.js";

function setup(options = {}) {
  const { latencyMs = 300, ...rest } = options;
  const clock = createFakeClock();
  const save = createFakeSave(clock, { latencyMs });
  const env = { doc: { title: "Notes", savedAt: null, pages: [] } };
  const events = [];
  const saver = createAutosave({
    getSnapshot: () => env.doc,
    save,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    random: () => 0,
    onEvent: (e) => events.push({ ...e, state: saver.getState() }),
    ...rest,
  });
  return { clock, save, saver, events, env };
}

// One pen stroke: the app commits the edit before it ends the gesture.
async function stroke({ saver, clock }, durationMs) {
  saver.gestureStart();
  const startedAt = clock.now();
  await clock.advance(durationMs);
  saver.edit();
  saver.gestureEnd();
  return [startedAt, clock.now()];
}

function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

test("an idle document is never saved", async () => {
  const env = setup();
  await env.clock.advance(30 * 60_000);
  assert.equal(env.save.calls.length, 0);
  assert.equal(env.saver.getState().status, "saved");
  assert.equal(env.clock.pendingTimers, 0);
});

test("a save that writes a saved-at stamp does not schedule another save", async () => {
  const env = setup();
  // The app records the save time in the document, but does not call edit().
  const save = env.save;
  env.saver.dispose();
  const saver = createAutosave({
    getSnapshot: () => env.doc,
    save: async (snapshot, ctx) => {
      await save(snapshot, ctx);
      env.doc = { ...env.doc, savedAt: env.clock.now() };
    },
    now: env.clock.now,
    setTimer: env.clock.setTimer,
    clearTimer: env.clock.clearTimer,
  });
  saver.edit();
  await env.clock.advance(30 * 60_000);
  assert.equal(save.calls.length, 1);
  assert.notEqual(env.doc.savedAt, null);
  assert.equal(saver.getState().status, "saved");
});

test("a 5 s pause saves once, at the end of the pause", async () => {
  const env = setup();
  await stroke(env, 600);
  await env.clock.advance(400);
  await stroke(env, 600);
  await env.clock.advance(400);
  const [, lastEnd] = await stroke(env, 600);

  await env.clock.advance(4999);
  assert.equal(env.save.calls.length, 0);
  await env.clock.advance(1);
  assert.equal(env.save.calls.length, 1);
  assert.equal(env.save.calls[0].at, lastEnd + 5000);
  assert.equal(env.save.calls[0].reason, "idle");
  assert.equal(env.save.calls[0].revision, 3);

  await env.clock.advance(10 * 60_000);
  assert.equal(env.save.calls.length, 1);
  assert.equal(env.saver.getState().status, "saved");
});

test("2 s pauses between strokes do not trigger a save", async () => {
  const env = setup();
  for (let i = 0; i < 15; i += 1) {
    await stroke(env, 800);
    await env.clock.advance(2000);
  }
  // 42 s of work, under the 60 s cap, and no pause reached 5 s.
  assert.equal(env.save.calls.length, 0);
  assert.equal(env.saver.getState().status, "unsaved");
});

test("continuous work saves about every 60 s, never during a stroke", async () => {
  const env = setup();
  const random = seeded(7);
  const strokes = [];
  const t0 = env.clock.now();
  let longestStroke = 0;
  while (env.clock.now() - t0 < 10 * 60_000) {
    const duration = 300 + Math.round(random() * 1200);
    longestStroke = Math.max(longestStroke, duration);
    strokes.push(await stroke(env, duration));
    await env.clock.advance(200 + Math.round(random() * 2800));
  }

  const starts = env.events.filter((e) => e.type === "save-start");
  assert.ok(starts.length >= 9 && starts.length <= 10, `saves: ${starts.length}`);
  for (const s of starts) {
    const inside = strokes.some(([a, b]) => s.at > a && s.at < b);
    assert.equal(inside, false, `save at ${s.at} landed inside a stroke`);
    assert.equal(s.state.inGesture, false);
    assert.equal(s.reason, "max-unsaved");
    // The oldest unsaved edit is at most 60 s plus one stroke old.
    assert.ok(s.at - s.state.dirtySince <= 60_000 + longestStroke);
  }
  for (let i = 1; i < starts.length; i += 1) {
    assert.ok(starts[i].at - starts[i - 1].at >= 60_000, "saved more often than every 60 s");
  }
});

test("a stroke blocks the idle save until it ends", async () => {
  const env = setup();
  env.saver.edit();
  env.saver.gestureStart();
  await env.clock.advance(20_000);
  assert.equal(env.save.calls.length, 0);
  env.saver.gestureEnd();
  await env.clock.advance(0);
  // The end of a stroke counts as activity, so the 5 s idle wait starts over.
  assert.equal(env.save.calls.length, 0);
  await env.clock.advance(5000);
  assert.equal(env.save.calls.length, 1);
});

test("a gesture whose end event never arrives stops blocking after maxGestureMs", async () => {
  const env = setup({ maxGestureMs: 30_000 });
  env.saver.edit();
  const t0 = env.clock.now();
  env.saver.gestureStart();
  await env.clock.advance(31_000);
  assert.equal(env.save.calls.length, 1);
  assert.equal(env.save.calls[0].at, t0 + 30_000);
});

test("saves requested during a save collapse into one follow-up with the newest revision", async () => {
  const env = setup({ latencyMs: 3000 });
  env.saver.edit();
  assert.equal(env.saver.flush(), true);
  assert.equal(env.save.calls.length, 1);

  await env.clock.advance(500);
  env.saver.edit();
  env.saver.flush();
  await env.clock.advance(500);
  env.saver.edit();
  env.saver.flush();
  env.saver.edit();
  env.saver.flush();
  assert.equal(env.save.calls.length, 1, "a second save started while one was in flight");
  assert.equal(env.events.filter((e) => e.type === "coalesced").length, 3);

  await env.clock.advance(2000); // first save finishes, follow-up starts at once
  assert.equal(env.save.calls.length, 2);
  assert.equal(env.save.calls[1].revision, 4);
  await env.clock.advance(60_000);
  assert.equal(env.save.calls.length, 2);
  assert.equal(env.save.maxInFlight(), 1);
  assert.equal(env.saver.getState().savedRevision, 4);
  assert.equal(env.saver.getState().status, "saved");
});

test("an edit made during a save keeps the document dirty and is saved later", async () => {
  const env = setup({ latencyMs: 1000 });
  env.saver.edit();
  await env.clock.advance(5000);
  assert.equal(env.save.calls.length, 1);
  await env.clock.advance(500);
  env.saver.edit();
  const editAt = env.clock.now();
  await env.clock.advance(500);
  assert.equal(env.saver.getState().status, "unsaved");
  assert.equal(env.saver.getState().dirtySince, editAt);
  await env.clock.advance(5000);
  assert.equal(env.save.calls.length, 2);
  assert.equal(env.save.calls[1].at, editAt + 5000);
  assert.equal(env.save.calls[1].revision, 2);
});

test("a failed save is retried with exponential backoff", async () => {
  const env = setup({ latencyMs: 300, retry: { baseMs: 1000, jitter: 0.5 } });
  const boom = new Error("HTTP 503");
  env.save.willReturn(boom, boom, boom, "ok");
  env.saver.edit();
  const t0 = env.clock.now();
  await env.clock.advance(5000 + 300);
  assert.equal(env.saver.getState().status, "error");
  assert.equal(env.saver.getState().failures, 1);

  // An edit during the backoff wait does not start an early save.
  await env.clock.advance(200);
  env.saver.edit();
  await env.clock.advance(60_000);

  const at = env.save.calls.map((c) => c.at - t0);
  // random() is 0, so each delay is the full exponential value.
  assert.deepEqual(at, [5000, 5000 + 300 + 1000, 6300 + 300 + 2000, 8600 + 300 + 4000]);
  assert.equal(env.save.calls[1].revision, 2, "the retry did not carry the newest revision");
  assert.equal(env.saver.getState().status, "saved");
  assert.equal(env.saver.getState().failures, 0);
});

test("backoff jitter shortens the delay by up to the jitter share", async () => {
  const env = setup({ latencyMs: 0, random: () => 1, retry: { baseMs: 1000, jitter: 0.5 } });
  env.save.willReturn(new Error("x"), new Error("x"), "ok");
  env.saver.edit();
  const t0 = env.clock.now();
  await env.clock.advance(60_000);
  assert.deepEqual(
    env.save.calls.map((c) => c.at - t0),
    [5000, 5500, 6500],
  );
});

test("an offline failure reports offline and retries at once when the network returns", async () => {
  const env = setup({ latencyMs: 100 });
  const offline = new Error("Failed to fetch");
  offline.offline = true;
  env.save.willReturn(offline);
  env.saver.edit();
  await env.clock.advance(5100);
  assert.equal(env.saver.getState().status, "offline");
  env.saver.retryNow();
  assert.equal(env.save.calls.length, 2);
  await env.clock.advance(100);
  assert.equal(env.saver.getState().status, "saved");
});

test("a non-retryable failure waits for the next edit", async () => {
  const env = setup({ latencyMs: 100 });
  const bad = new Error("HTTP 400");
  bad.retryable = false;
  env.save.willReturn(bad);
  env.saver.edit();
  await env.clock.advance(10 * 60_000);
  assert.equal(env.save.calls.length, 1);
  assert.equal(env.saver.getState().status, "error");
  env.saver.edit();
  await env.clock.advance(5000);
  assert.equal(env.save.calls.length, 2);
});

test("a timer that fires late saves on its first run, using the wall clock", async () => {
  const env = setup();
  // Throttle like a hidden Chrome tab: timers run on the next whole minute.
  env.clock.setTimerDelay((due) => Math.ceil(due / 60_000) * 60_000);
  env.saver.edit();
  const editAt = env.clock.now();
  const expected = Math.ceil((editAt + 5000) / 60_000) * 60_000;
  await env.clock.advance(3 * 60_000);
  assert.equal(env.save.calls.length, 1);
  assert.equal(env.save.calls[0].at, expected);
});

test("a laptop that slept past the deadline saves as soon as it wakes", async () => {
  const env = setup();
  env.saver.edit();
  env.clock.jump(20 * 60_000); // no timer ran while asleep
  assert.equal(env.save.calls.length, 0);
  await env.clock.advance(0);
  assert.equal(env.save.calls.length, 1);
});

test("a timer that fires early waits for the real deadline", async () => {
  const env = setup();
  let early = true;
  env.clock.setTimerDelay((due) => {
    if (!early) return due;
    early = false;
    return due - 3000;
  });
  env.saver.edit();
  const editAt = env.clock.now();
  await env.clock.advance(2500);
  assert.equal(env.save.calls.length, 0);
  await env.clock.advance(5000);
  assert.equal(env.save.calls.length, 1);
  assert.equal(env.save.calls[0].at, editAt + 5000);
});

test("flush saves at once, even mid-gesture, and does nothing on a clean document", async () => {
  const env = setup();
  assert.equal(env.saver.flush(), false);
  env.saver.edit();
  env.saver.gestureStart();
  assert.equal(env.saver.flush({ reason: "manual" }), true);
  assert.equal(env.save.calls.length, 1);
  assert.equal(env.save.calls[0].reason, "manual");
});

test("status moves through unsaved, saving and saved", async () => {
  const states = [];
  const env = setup({ latencyMs: 300, onChange: (s) => states.push(s.status) });
  env.saver.edit();
  await env.clock.advance(6000);
  const compact = states.filter((s, i) => s !== states[i - 1]);
  assert.deepEqual(compact, ["unsaved", "saving", "saved"]);
});

test("dispose cancels pending work", async () => {
  const env = setup();
  env.saver.edit();
  env.saver.dispose();
  await env.clock.advance(10 * 60_000);
  assert.equal(env.save.calls.length, 0);
});
