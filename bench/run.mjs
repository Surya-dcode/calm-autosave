// Benchmarks for calm-autosave. Two parts:
//
// 1. Encoding: JSON.stringify of a made-up 200-page whiteboard document
//    against the incremental encoder after one page changed.
// 2. A scripted drawing session on a fake clock, run through the scheduler
//    and through a plain 2 s debounce, counting when each one saves.
//
// Usage: node bench/run.mjs [--out bench/RESULTS.md] [--pages 200]

import { writeFileSync } from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";

import { createIncrementalEncoder } from "../src/encoder.js";
import { createAutosave } from "../src/scheduler.js";
import { createNaiveDebounce } from "../demo/naive-debounce.js";
import { createStore } from "../demo/store.js";
import { addStroke, makeDocument, makeStroke, mulberry32 } from "../demo/sample-doc.js";
import { createFakeClock } from "../tests/helpers/fake-clock.js";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const OUT = arg("--out", null);
const PAGES = Number(arg("--pages", 200));

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const ms = (x) => (x < 10 ? x.toFixed(2) : x.toFixed(1));
const mb = (bytes) => (bytes / 1e6).toFixed(1);

function time(fn) {
  const t0 = performance.now();
  const value = fn();
  return [performance.now() - t0, value];
}

async function encodingBench() {
  const doc0 = makeDocument({ pages: PAGES, strokes: 60, pointsPerStroke: 120, seed: 1 });
  const fullText = JSON.stringify(doc0);
  const bytes = Buffer.byteLength(fullText);
  const random = mulberry32(42);

  // Warm up the JIT on both paths.
  for (let i = 0; i < 3; i += 1) {
    JSON.stringify(doc0);
    createIncrementalEncoder().encode(doc0);
  }

  const RUNS = 15;
  const full = [];
  const fullBlob = [];
  for (let i = 0; i < RUNS; i += 1) {
    full.push(time(() => JSON.stringify(doc0))[0]);
    fullBlob.push(time(() => new Blob([JSON.stringify(doc0)], { type: "application/json" }))[0]);
  }

  const cold = [];
  for (let i = 0; i < 5; i += 1) {
    const enc = createIncrementalEncoder();
    cold.push(time(() => enc.encode(doc0))[0]);
  }

  const enc = createIncrementalEncoder();
  enc.encode(doc0);
  let doc = doc0;
  const warm = [];
  const warmStats = [];
  const WARM_RUNS = 50;
  for (let i = 0; i < WARM_RUNS; i += 1) {
    doc = addStroke(doc, Math.floor(random() * PAGES), makeStroke(random, { points: 120 }));
    const [t] = time(() => enc.encode(doc));
    warm.push(t);
    warmStats.push(enc.lastStats);
  }
  const unchanged = [];
  for (let i = 0; i < RUNS; i += 1) {
    doc = { ...doc, savedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() };
    unchanged.push(time(() => enc.encode(doc))[0]);
  }

  // The incremental body must equal JSON.stringify of the same document.
  const body = Buffer.from(await enc.encode(doc).arrayBuffer());
  const same = body.equals(Buffer.from(JSON.stringify(doc)));
  if (!same) throw new Error("incremental body differs from JSON.stringify");

  return {
    pages: PAGES,
    bytes,
    full: median(full),
    fullBlob: median(fullBlob),
    cold: median(cold),
    warm: median(warm),
    warmMax: Math.max(...warm),
    unchanged: median(unchanged),
    encodedPerWarm: median(warmStats.map((s) => s.encoded)),
    encodedCharsPerWarm: median(warmStats.map((s) => s.encodedChars)),
    runs: RUNS,
    warmRuns: WARM_RUNS,
    same,
  };
}

// A drawing session: 3 minutes of strokes with short pauses, an 8 s pause,
// 1 more minute of strokes, then 10 minutes of nothing.
function makeScript(seed = 5) {
  const random = mulberry32(seed);
  const steps = [];
  const work = (durationMs) => {
    let t = 0;
    while (t < durationMs) {
      const stroke = 300 + Math.round(random() * 1200);
      const pause = 250 + Math.round(random() * 2750);
      steps.push({ stroke, pause });
      t += stroke + pause;
    }
  };
  work(180_000);
  steps[steps.length - 1].pause = 8000;
  work(60_000);
  steps[steps.length - 1].pause = 10 * 60_000;
  return steps;
}

async function runSession(kind, script, encodeMs) {
  const clock = createFakeClock({ start: 0 });
  const store = createStore({ savedAt: null, edits: 0 });
  const LATENCY = 300;
  const editTimes = [];
  const strokes = [];
  const saves = [];
  let savedUpTo = 0;
  let maxWait = 0;
  let inFlight = 0;
  let maxInFlight = 0;

  const save = () => {
    const record = { at: clock.now(), includes: editTimes.length };
    saves.push(record);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise((resolve) => {
      clock.setTimer(() => {
        inFlight -= 1;
        const done = clock.now();
        for (let i = savedUpTo; i < record.includes; i += 1) {
          maxWait = Math.max(maxWait, done - editTimes[i]);
        }
        savedUpTo = Math.max(savedUpTo, record.includes);
        store.set({ ...store.get(), savedAt: done }, "save");
        resolve();
      }, LATENCY);
    });
  };

  let gestureStart = () => {};
  let gestureEnd = () => {};
  if (kind === "calm") {
    const saver = createAutosave({
      getSnapshot: store.get,
      save,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    store.subscribe((_doc, source) => source === "user" && saver.edit());
    gestureStart = saver.gestureStart;
    gestureEnd = saver.gestureEnd;
  } else {
    const naive = createNaiveDebounce({
      getSnapshot: store.get,
      save,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    const userOnly = kind === "naive-user-edits";
    store.subscribe((_doc, source) => (!userOnly || source === "user") && naive.changed());
  }

  for (const step of script) {
    const start = clock.now();
    gestureStart();
    await clock.advance(step.stroke);
    editTimes.push(clock.now());
    store.set({ ...store.get(), edits: store.get().edits + 1 }, "user");
    gestureEnd();
    strokes.push([start, clock.now()]);
    await clock.advance(step.pause);
  }

  const lastEdit = editTimes[editTimes.length - 1];
  const duringStroke = saves.filter((s) => strokes.some(([a, b]) => s.at > a && s.at < b)).length;
  // The save's encode blocks the thread for encodeMs from its start. Count
  // saves whose encode overlaps a stroke.
  const overlap = saves.filter((s) =>
    strokes.some(([a, b]) => s.at < b && s.at + encodeMs[kind] > a),
  ).length;
  return {
    kind,
    strokes: strokes.length,
    saves: saves.length,
    idleSaves: saves.filter((s) => s.at > lastEdit + 10_000).length,
    duringStroke,
    overlap,
    maxWait,
    maxInFlight,
    sessionMinutes: (clock.now() / 60_000).toFixed(1),
  };
}

const loadAtStart = os.loadavg()[0];
const enc = await encodingBench();
const script = makeScript();
const encodeMs = { calm: enc.warm, naive: enc.full, "naive-user-edits": enc.full };
const sessions = [];
for (const kind of ["naive", "naive-user-edits", "calm"]) {
  sessions.push(await runSession(kind, script, encodeMs));
}

const cpu = os.cpus()[0]?.model ?? "unknown CPU";
const lines = [];
lines.push("# Benchmark results", "");
lines.push(
  `Node ${process.version}, ${os.platform()} ${os.arch()}, ${cpu} (${os.cpus().length} cores, ` +
    `1-minute load average ${loadAtStart.toFixed(1)} when the run started). ` +
    "Produced by `node bench/run.mjs`. All data is made up (seeded).",
  "",
);
lines.push("## Encoding a large document", "");
lines.push(
  `Document: ${enc.pages} pages, 60 strokes per page, 120 points per stroke, ` +
    `${mb(enc.bytes)} MB of JSON. Times are medians.`,
  "",
);
lines.push("| What | Time |", "| --- | ---: |");
lines.push(`| \`JSON.stringify(doc)\` (${enc.runs} runs) | ${ms(enc.full)} ms |`);
lines.push(`| \`new Blob([JSON.stringify(doc)])\` (${enc.runs} runs) | ${ms(enc.fullBlob)} ms |`);
lines.push(`| Incremental, first save, every page encoded (5 runs) | ${ms(enc.cold)} ms |`);
lines.push(
  `| Incremental, one page changed (${enc.warmRuns} runs, max ${ms(enc.warmMax)} ms) | ${ms(enc.warm)} ms |`,
);
lines.push(`| Incremental, only a top-level field changed (${enc.runs} runs) | ${ms(enc.unchanged)} ms |`);
lines.push("");
lines.push(
  `With one page changed, the encoder stringified ${enc.encodedPerWarm} page ` +
    `(${(enc.encodedCharsPerWarm / 1000).toFixed(0)} KB) and reused ${enc.pages - enc.encodedPerWarm}. ` +
    `The final body was checked byte for byte against \`JSON.stringify\`: ${enc.same ? "equal" : "DIFFERENT"}.`,
  "",
);
lines.push("## A scripted drawing session", "");
lines.push(
  "Fake clock. 3 minutes of strokes (0.3 to 1.5 s each, pauses of 0.25 to 3 s), " +
    "an 8 s pause, 1 more minute of strokes, then 10 minutes idle. " +
    "Each save takes 300 ms and then writes a `savedAt` stamp into the document. " +
    `A save blocks the thread for its encode time: ${ms(enc.full)} ms for the debounce ` +
    `(full \`JSON.stringify\`), ${ms(enc.warm)} ms for the scheduler (incremental, one page changed).`,
  "",
);
lines.push(
  "| Autosave | Saves | Saves in the idle 10 min | Saves started mid-stroke | Saves whose encode overlaps a stroke | Longest wait for an edit to be saved | Max saves in flight |",
  "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
);
const names = {
  naive: "2 s debounce on every store change",
  "naive-user-edits": "2 s debounce on user edits only",
  calm: "calm-autosave defaults (5 s idle, 60 s cap)",
};
for (const s of sessions) {
  lines.push(
    `| ${names[s.kind]} | ${s.saves} | ${s.idleSaves} | ${s.duringStroke} | ${s.overlap} | ${(s.maxWait / 1000).toFixed(1)} s | ${s.maxInFlight} |`,
  );
}
lines.push("", `${sessions[0].strokes} strokes, ${sessions[0].sessionMinutes} minutes of fake time.`, "");

const text = lines.join("\n");
console.log(text);
if (OUT) writeFileSync(OUT, `${text}\n`);
