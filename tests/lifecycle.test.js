import { test } from "node:test";
import assert from "node:assert/strict";

import { createAutosave } from "../src/scheduler.js";
import { attachLifecycle } from "../src/lifecycle.js";
import { createFakeClock, createFakeSave } from "./helpers/fake-clock.js";

function setup({ latencyMs = 300, writeDraft = null } = {}) {
  const clock = createFakeClock();
  const save = createFakeSave(clock, { latencyMs });
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const win = new EventTarget();
  const saver = createAutosave({
    getSnapshot: () => ({ pages: [] }),
    save,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    random: () => 0,
    writeDraft,
  });
  const detach = attachLifecycle(saver, { document: doc, window: win });
  const hide = () => {
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  const show = () => {
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  return { clock, save, saver, doc, win, detach, hide, show };
}

test("hiding the tab saves immediately with keepalive, even mid-stroke", () => {
  const env = setup();
  env.saver.edit();
  env.saver.gestureStart();
  env.hide();
  assert.equal(env.save.calls.length, 1);
  assert.equal(env.save.calls[0].reason, "hidden");
  assert.equal(env.save.calls[0].keepalive, true);
});

test("hiding a tab with nothing unsaved does not save", async () => {
  const env = setup();
  env.hide();
  env.show();
  env.win.dispatchEvent(new Event("pagehide"));
  await env.clock.advance(60_000);
  assert.equal(env.save.calls.length, 0);
});

test("showing the tab does not save", () => {
  const env = setup();
  env.saver.edit();
  env.show();
  assert.equal(env.save.calls.length, 0);
});

test("pagehide saves immediately with keepalive", () => {
  const env = setup();
  env.saver.edit();
  env.win.dispatchEvent(new Event("pagehide"));
  assert.equal(env.save.calls.length, 1);
  assert.equal(env.save.calls[0].reason, "pagehide");
  assert.equal(env.save.calls[0].keepalive, true);
});

test("hiding during a save queues one follow-up and writes a local draft", async () => {
  const drafts = [];
  const env = setup({ latencyMs: 1000, writeDraft: (snap, info) => drafts.push(info) });
  env.saver.edit();
  env.saver.flush();
  env.saver.edit();
  env.hide();
  env.win.dispatchEvent(new Event("pagehide"));
  assert.equal(env.save.calls.length, 1);
  assert.deepEqual(
    drafts.map((d) => d.reason),
    ["busy-at-exit", "busy-at-exit"],
  );
  await env.clock.advance(1000);
  assert.equal(env.save.calls.length, 2);
  assert.equal(env.save.calls[1].keepalive, true);
  assert.equal(env.save.calls[1].revision, 2);
});

test("coming back online skips the backoff wait", async () => {
  const env = setup({ latencyMs: 100 });
  const err = new Error("Failed to fetch");
  err.offline = true;
  env.save.willReturn(err);
  env.saver.edit();
  await env.clock.advance(5100);
  assert.equal(env.saver.getState().status, "offline");
  env.win.dispatchEvent(new Event("online"));
  assert.equal(env.save.calls.length, 2);
});

test("detach removes the listeners", () => {
  const env = setup();
  env.detach();
  env.saver.edit();
  env.hide();
  env.win.dispatchEvent(new Event("pagehide"));
  assert.equal(env.save.calls.length, 0);
});
