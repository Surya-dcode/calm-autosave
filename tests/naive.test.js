// The failure modes of a plain 2 s debounce, side by side with the scheduler
// under the same scripted session. These tests pin down the problems the
// README describes.
import { test } from "node:test";
import assert from "node:assert/strict";

import { createAutosave } from "../src/scheduler.js";
import { createNaiveDebounce } from "../demo/naive-debounce.js";
import { createStore } from "../demo/store.js";
import { createFakeClock } from "./helpers/fake-clock.js";

function naiveSetup() {
  const clock = createFakeClock();
  const store = createStore({ savedAt: null, pages: [] });
  const saves = [];
  const naive = createNaiveDebounce({
    getSnapshot: store.get,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    save: () =>
      new Promise((resolve) => {
        saves.push(clock.now());
        clock.setTimer(() => {
          // The app records when it last saved. That is a store change too.
          store.set({ ...store.get(), savedAt: clock.now() }, "save");
          resolve();
        }, 300);
      }),
  });
  store.subscribe(() => naive.changed());
  return { clock, store, saves };
}

test("naive debounce wired to store changes keeps saving an idle document", async () => {
  const env = naiveSetup();
  env.store.set({ ...env.store.get(), pages: [{ strokes: [1] }] });
  await env.clock.advance(10 * 60_000);
  // One real edit, then a save every 2.3 s for ten minutes.
  assert.ok(env.saves.length > 250, `saves: ${env.saves.length}`);
});

test("the scheduler saves the same session once", async () => {
  const clock = createFakeClock();
  const store = createStore({ savedAt: null, pages: [] });
  const saves = [];
  const saver = createAutosave({
    getSnapshot: store.get,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    save: () =>
      new Promise((resolve) => {
        saves.push(clock.now());
        clock.setTimer(() => {
          store.set({ ...store.get(), savedAt: clock.now() }, "save");
          resolve();
        }, 300);
      }),
  });
  // Only user changes reach the scheduler.
  store.subscribe((_doc, source) => {
    if (source === "user") saver.edit();
  });
  store.set({ ...store.get(), pages: [{ strokes: [1] }] });
  await clock.advance(10 * 60_000);
  assert.equal(saves.length, 1);
});

test("naive debounce fires in a 2.2 s pause, as the next stroke starts", async () => {
  const env = naiveSetup();
  env.store.set({ ...env.store.get(), pages: [{ strokes: [1] }] });
  await env.clock.advance(2200);
  // The next stroke would start at 2200 ms; the save started at 2000 ms
  // and its JSON.stringify runs on the same thread as the stroke.
  assert.equal(env.saves.length, 1);
  assert.equal(env.saves[0], env.clock.now() - 200);
});
