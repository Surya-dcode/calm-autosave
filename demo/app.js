import {
  attachLifecycle,
  createAutosave,
  createFetchSaver,
  createIncrementalEncoder,
} from "../src/index.js";
import { createNaiveDebounce } from "./naive-debounce.js";
import { createStore } from "./store.js";
import { addStroke, makeDocument, makePage, mulberry32 } from "./sample-doc.js";
import { createFakeServer } from "./fake-server.js";
import { createTimeline } from "./timeline.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const num = (name, fallback) => {
  const v = Number(params.get(name));
  return params.has(name) && Number.isFinite(v) && v > 0 ? v : fallback;
};

const config = {
  mode: params.get("mode") === "naive" ? "naive" : "calm",
  pages: [20, 100, 200].includes(num("pages", 100)) ? num("pages", 100) : 100,
  idleMs: num("idle", 5) * 1000,
  capMs: num("cap", 60) * 1000,
};

const server = createFakeServer({ latencyMs: num("latency", 400) });
const timeline = createTimeline($("timeline"));
const canvas = $("canvas");
const ctx = canvas.getContext("2d");
const store = createStore({ pages: [] });

let pageIndex = 0;
let active = null;
let current = null; // the stroke being drawn
let gestureActive = false;

// Pages edited since the last save started, and pages in the save in flight.
let pendingPages = new Set();
let inFlightPages = new Set();

const stats = { saves: 0, midStroke: 0, longestTask: 0, longTasks: 0 };

// ---------- helpers ----------

const fmtMs = (v) => (v < 10 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`);
const fmtBytes = (b) =>
  b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : b >= 1e3 ? `${(b / 1e3).toFixed(0)} KB` : `${b} B`;
const clock = () => new Date().toTimeString().slice(0, 8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

function log(text, kind = "") {
  const li = document.createElement("li");
  li.textContent = `${clock()}  ${text}`;
  if (kind) li.className = kind;
  const list = $("log");
  list.prepend(li);
  while (list.children.length > 80) list.lastChild.remove();
}

function setText(id, text) {
  $(id).textContent = text;
}

// ---------- local draft (IndexedDB) ----------

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("calm-autosave-demo", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("drafts");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function draftOp(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("drafts", mode);
    const req = fn(tx.objectStore("drafts"));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
  });
}

let draftWritten = false;
function writeDraft(blob, info) {
  draftWritten = true;
  log(
    `body is ${fmtBytes(blob.size)}, over the 64 KiB keepalive limit: ` +
      `writing a local draft (${info.reason})`,
  );
  draftOp("readwrite", (s) =>
    s.put({ blob, revision: info.revision, at: Date.now(), pages: store.get().pages.length }, "draft"),
  ).catch((err) => log(`draft not written: ${err.message}`, "bad"));
}

function dropDraft() {
  if (!draftWritten) return;
  draftWritten = false;
  draftOp("readwrite", (s) => s.delete("draft")).catch(() => {});
}

async function checkDraft() {
  let draft;
  try {
    draft = await draftOp("readonly", (s) => s.get("draft"));
  } catch {
    return;
  }
  if (!draft) return;
  const when = new Date(draft.at).toLocaleTimeString();
  setText(
    "draft-text",
    `This browser has a local draft from ${when} (${draft.pages} pages, ${fmtBytes(draft.blob.size)}), ` +
      "written when the page was hidden or closed before a save finished.",
  );
  $("draft-banner").hidden = false;
  $("draft-restore").onclick = async () => {
    const doc = JSON.parse(await draft.blob.text());
    pageIndex = 0;
    store.set(doc, "user");
    renderPageList();
    renderPage();
    $("draft-banner").hidden = true;
    log("restored the local draft; it counts as an edit and will be saved");
  };
  $("draft-discard").onclick = () => {
    draftOp("readwrite", (s) => s.delete("draft")).catch(() => {});
    $("draft-banner").hidden = true;
  };
}

// ---------- autosave modes ----------

function onSaveStarted(reason, keepalive) {
  stats.saves += 1;
  if (gestureActive) stats.midStroke += 1;
  inFlightPages = new Set([...inFlightPages, ...pendingPages]);
  pendingPages = new Set();
  renderPageDots();
  setText("s-reason", reason + (keepalive ? " (keepalive)" : ""));
  setText("s-count", String(stats.saves));
  setText("j-mid", String(stats.midStroke));
  return timeline.saveStart(performance.now(), { reason });
}

function onSaveFinished(record, ok) {
  timeline.saveEnd(record, performance.now(), ok);
  if (ok) {
    inFlightPages = new Set();
    dropDraft();
  } else {
    pendingPages = new Set([...pendingPages, ...inFlightPages]);
    inFlightPages = new Set();
  }
  renderPageDots();
}

function showBody({ bytes, encodeMs, encoded, sections }) {
  setText("s-encode", fmtMs(encodeMs));
  setText("s-bytes", fmtBytes(bytes));
  setText("s-pages", encoded === null ? `all ${sections}` : `${encoded} of ${sections}`);
}

function startCalm() {
  const encoder = createIncrementalEncoder();
  let record = null;
  const send = createFetchSaver({
    url: "/api/doc",
    fetch: server.fetch,
    encoder,
    isOffline: () => server.offline,
    writeDraft: (snapshot, info) => writeDraft(info.body, info),
    onBody: (b) => {
      showBody({
        bytes: b.bytes,
        encodeMs: b.encodeMs,
        encoded: b.stats.encoded,
        sections: b.stats.sections,
      });
      log(
        `  encoded ${b.stats.encoded} of ${b.stats.sections} pages in ${fmtMs(b.encodeMs)}, ` +
          `body ${fmtBytes(b.bytes)}${b.keepalive ? ", keepalive" : ""}`,
      );
    },
  });
  const me = {
    mode: "calm",
    status: () => saver.getState(),
  };
  const saver = createAutosave({
    getSnapshot: () => store.get(),
    save: async (snapshot, context) => {
      const response = await send(snapshot, context);
      // Recording the save time changes the document, but not through
      // edit(), so it does not schedule another save.
      store.set({ ...store.get(), savedAt: new Date().toISOString() }, "save");
      return response;
    },
    idleMs: config.idleMs,
    maxUnsavedMs: config.capMs,
    retry: { baseMs: 1000, maxMs: 30_000 },
    writeDraft: (snapshot, info) => writeDraft(encoder.encode(snapshot), info),
    onEvent: (e) => {
      if (active !== me) return;
      if (e.type === "save-start") {
        record = onSaveStarted(e.reason, e.keepalive);
        log(`save #${stats.saves} started: ${e.reason}, revision ${e.saveRevision}`);
      } else if (e.type === "save-ok") {
        onSaveFinished(record, true);
        log(`save of revision ${e.saveRevision} done`, "ok");
      } else if (e.type === "save-error") {
        onSaveFinished(record, false);
        const why = e.error && e.error.message ? e.error.message : String(e.error);
        log(
          `save failed (${why})` +
            (e.retryInMs === null ? ", not retrying" : `, retry ${e.attempt} in ${(e.retryInMs / 1000).toFixed(1)} s`),
          "bad",
        );
      } else if (e.type === "coalesced") {
        log(`save requested during a save (${e.reason}): one follow-up queued`);
      }
    },
  });
  me.saver = saver;
  me.gestureStart = saver.gestureStart;
  me.gestureEnd = saver.gestureEnd;
  me.hidden = () => {
    if (!saver.flush({ reason: "hidden", keepalive: true })) log("tab hidden: nothing unsaved");
  };
  me.saveNow = () => {
    if (!saver.flush({ reason: "manual" })) log("nothing to save");
  };
  me.online = () => saver.retryNow();
  const unsubscribe = store.subscribe((_doc, source) => {
    if (source === "user") saver.edit();
    // A freshly loaded document is what the server already has. Encoding it
    // once now, while nobody is drawing, fills the cache so the first save
    // only encodes the pages edited since.
    if (source === "load") primeEncoder();
  });
  const primeEncoder = () => {
    const t0 = performance.now();
    encoder.encode(store.get());
    log(`filled the encoder cache (${store.get().pages.length} pages) in ${fmtMs(performance.now() - t0)}`);
  };
  primeEncoder();
  const detach = attachLifecycle(saver);
  me.dispose = () => {
    unsubscribe();
    detach();
    saver.dispose();
  };
  return me;
}

function startNaive() {
  let userRevision = 0;
  let savedRevision = 0;
  let inFlight = 0;
  let lastFailed = false;
  let record = null;
  const me = {
    mode: "naive",
    status() {
      if (inFlight > 0) return { status: "saving" };
      if (userRevision > savedRevision) return { status: lastFailed ? "error" : "unsaved" };
      return { status: "saved" };
    },
  };
  const naive = createNaiveDebounce({
    getSnapshot: () => store.get(),
    delayMs: 2000,
    save: async (body) => {
      const revision = userRevision;
      inFlight += 1;
      try {
        const res = await server.fetch("/api/doc", {
          method: "PUT",
          body,
          headers: { "Content-Type": "application/json", "X-Doc-Revision": String(revision) },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        savedRevision = Math.max(savedRevision, revision);
        lastFailed = false;
        // This store change is what makes the debounce fire again.
        store.set({ ...store.get(), savedAt: new Date().toISOString() }, "save");
      } catch (err) {
        lastFailed = true;
        throw err;
      } finally {
        inFlight -= 1;
      }
    },
    onEvent: (e) => {
      if (active !== me) return;
      if (e.type === "save-start") {
        record = onSaveStarted("2 s since last change", false);
        showBody({
          bytes: e.bytes,
          encodeMs: e.encodeMs,
          encoded: null,
          sections: store.get().pages.length,
        });
        log(
          `save #${stats.saves} started: debounce${gestureActive ? ", MID-STROKE" : ""}; ` +
            `JSON.stringify took ${fmtMs(e.encodeMs)}, body ${fmtBytes(e.bytes)}`,
          gestureActive ? "bad" : "",
        );
      } else if (e.type === "save-ok") {
        onSaveFinished(record, true);
        log("save done (the savedAt stamp it wrote will trigger another one)", "ok");
      } else if (e.type === "save-error") {
        onSaveFinished(record, false);
        log(`save failed (${e.error.message}); nothing retries it`, "bad");
      }
    },
  });
  me.gestureStart = () => {};
  me.gestureEnd = () => {};
  me.hidden = () => log("tab hidden: the debounce does not listen for this");
  me.saveNow = () => naive.changed();
  me.online = () => {};
  const unsubscribe = store.subscribe((_doc, source) => {
    if (source === "user") userRevision += 1;
    naive.changed();
  });
  me.dispose = () => {
    unsubscribe();
    naive.dispose();
  };
  return me;
}

function setMode(mode) {
  if (active) active.dispose();
  config.mode = mode;
  document.body.dataset.mode = mode;
  for (const b of document.querySelectorAll(".mode button")) {
    b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
  }
  pendingPages = new Set();
  inFlightPages = new Set();
  resetStats();
  active = mode === "calm" ? startCalm() : startNaive();
  log(
    mode === "calm"
      ? `calm scheduler: save after ${config.idleMs / 1000} s idle, at most ${config.capMs / 1000} s unsaved, never mid-stroke`
      : "naive: save 2 s after any change to the document, full JSON.stringify",
  );
  renderPageDots();
  renderStatus();
}

// ---------- status ----------

const STATUS_TEXT = {
  saved: "Saved",
  saving: "Saving",
  unsaved: "Unsaved changes",
  offline: "Offline",
  error: "Save failed",
};

function renderStatus() {
  if (!active) return;
  const state = active.status();
  let text = STATUS_TEXT[state.status];
  if ((state.status === "error" || state.status === "offline") && state.nextRetryAt) {
    const s = Math.max(0, Math.ceil((state.nextRetryAt - Date.now()) / 1000));
    text += `, retry in ${s} s`;
  }
  const pill = $("pill");
  pill.dataset.status = state.status;
  if (pill.textContent !== text) pill.textContent = text;

  const stored = server.stored;
  setText(
    "server-state",
    stored
      ? `Has revision ${stored.revision} (${fmtBytes(stored.bytes)}), ${new Date(stored.at).toLocaleTimeString()}. ${server.requests} requests.`
      : `Nothing stored yet. ${server.requests} requests.`,
  );
}

function resetStats() {
  Object.assign(stats, { saves: 0, midStroke: 0, longestTask: 0, longTasks: 0 });
  for (const id of ["s-reason", "s-encode", "s-pages", "s-bytes", "j-max"]) setText(id, "-");
  setText("s-count", "0");
  setText("j-count", "0");
  setText("j-mid", "0");
}

// ---------- drawing ----------

const DOC_W = 960;
const DOC_H = 640;

function sizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(canvas.clientWidth * dpr);
  canvas.height = Math.round(canvas.clientHeight * dpr);
  renderPage();
}

function applyTransform() {
  ctx.setTransform(canvas.width / DOC_W, 0, 0, canvas.height / DOC_H, 0, 0);
}

function drawStroke(stroke) {
  const pts = stroke.points;
  if (!pts.length) return;
  ctx.strokeStyle = stroke.color;
  ctx.lineWidth = stroke.width;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i += 1) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.stroke();
}

function renderPage() {
  const page = store.get().pages[pageIndex];
  applyTransform();
  ctx.fillStyle = "#fffefb";
  ctx.fillRect(0, 0, DOC_W, DOC_H);
  if (!page) return;
  if (page.background === "grid") {
    ctx.strokeStyle = "#eeece6";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 40; x < DOC_W; x += 40) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, DOC_H);
    }
    for (let y = 40; y < DOC_H; y += 40) {
      ctx.moveTo(0, y);
      ctx.lineTo(DOC_W, y);
    }
    ctx.stroke();
  }
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.globalAlpha = 0.55;
  for (const stroke of page.strokes) drawStroke(stroke);
  ctx.globalAlpha = 1;
  setText("page-label", `${page.title}: ${page.strokes.length} strokes`);
}

function toDoc(e) {
  const r = canvas.getBoundingClientRect();
  return [
    Math.round(((e.clientX - r.left) / r.width) * DOC_W * 10) / 10,
    Math.round(((e.clientY - r.top) / r.height) * DOC_H * 10) / 10,
  ];
}

let strokeSeq = 0;
// `at` is when the stroke really started: the pointer event's own time
// stamp, which is earlier than now if the thread was busy when it arrived.
function beginStroke(point, at = performance.now()) {
  if (current) return;
  current = { id: `u${Date.now().toString(36)}${(strokeSeq += 1)}`, color: "#1f2933", width: 3, points: [point] };
  gestureActive = true;
  active.gestureStart();
  timeline.strokeStart(at);
}

function extendStroke(point) {
  if (!current) return;
  const prev = current.points[current.points.length - 1];
  current.points.push(point);
  applyTransform();
  ctx.lineCap = "round";
  ctx.strokeStyle = current.color;
  ctx.lineWidth = current.width;
  ctx.beginPath();
  ctx.moveTo(prev[0], prev[1]);
  ctx.lineTo(point[0], point[1]);
  ctx.stroke();
}

function endStroke() {
  if (!current) return;
  const stroke = current;
  current = null;
  // Commit the stroke (the edit) before ending the gesture.
  pendingPages.add(pageIndex);
  store.set(addStroke(store.get(), pageIndex, stroke), "user");
  timeline.edit(performance.now());
  gestureActive = false;
  active.gestureEnd();
  timeline.strokeEnd(performance.now());
  renderPageDots();
  setText("page-label", `${store.get().pages[pageIndex].title}: ${store.get().pages[pageIndex].strokes.length} strokes`);
}

canvas.addEventListener("pointerdown", (e) => {
  if (e.pointerType === "mouse" && e.button !== 0) return;
  canvas.setPointerCapture(e.pointerId);
  beginStroke(toDoc(e), e.timeStamp);
});
canvas.addEventListener("pointermove", (e) => {
  if (!current) return;
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  for (const ev of events.length ? events : [e]) extendStroke(toDoc(ev));
});
canvas.addEventListener("pointerup", endStroke);
canvas.addEventListener("pointercancel", endStroke);

// ---------- auto-draw ----------

let autoOn = false;
async function autoDraw() {
  const random = mulberry32((Date.now() & 0xffff) + 1);
  let wakeAt = performance.now();
  while (autoOn) {
    let x = 120 + random() * 720;
    let y = 100 + random() * 440;
    let angle = random() * Math.PI * 2;
    const duration = 300 + random() * 900;
    beginStroke([Math.round(x * 10) / 10, Math.round(y * 10) / 10], wakeAt);
    const t0 = performance.now();
    while (autoOn && performance.now() - t0 < duration) {
      await nextFrame();
      angle += (random() - 0.5) * 0.5;
      x = Math.min(DOC_W - 10, Math.max(10, x + Math.cos(angle) * 7));
      y = Math.min(DOC_H - 10, Math.max(10, y + Math.sin(angle) * 7));
      extendStroke([Math.round(x * 10) / 10, Math.round(y * 10) / 10]);
    }
    endStroke();
    // Pauses between strokes, some of them just over 2 s. The next stroke
    // is due when the pause ends, even if a busy thread delays the timer.
    const pause = 300 + random() * 2300;
    wakeAt = performance.now() + pause;
    await sleep(pause);
  }
}

$("auto").addEventListener("click", () => {
  autoOn = !autoOn;
  $("auto").setAttribute("aria-pressed", String(autoOn));
  if (autoOn) autoDraw();
});

// ---------- frame monitor ----------

// Chrome reports main-thread tasks over 50 ms through the Long Tasks API.
// One that overlaps a stroke is a moment the pen line could not follow the
// pointer. Other browsers do not report long tasks, so this panel stays
// empty there.
const hasLongTasks =
  typeof PerformanceObserver !== "undefined" &&
  (PerformanceObserver.supportedEntryTypes || []).includes("longtask");

function overlapsStroke(start, end) {
  const now = performance.now();
  return timeline.data.strokes.some((s) => start < (s.end ?? now) && end > s.start);
}

if (hasLongTasks) {
  new PerformanceObserver((list) => {
    for (const task of list.getEntries()) {
      const end = task.startTime + task.duration;
      if (!overlapsStroke(task.startTime, end)) continue;
      stats.longTasks += 1;
      stats.longestTask = Math.max(stats.longestTask, task.duration);
      setText("j-count", String(stats.longTasks));
      setText("j-max", fmtMs(stats.longestTask));
      timeline.stall(end, task.duration);
    }
  }).observe({ type: "longtask" });
} else {
  setText("j-max", "needs Chrome");
}

let lastStatusAt = 0;
function frame(now) {
  timeline.draw(now);
  if (now - lastStatusAt > 250) {
    lastStatusAt = now;
    renderStatus();
  }
  requestAnimationFrame(frame);
}

// ---------- pages ----------

function renderPageList() {
  const list = $("page-list");
  list.textContent = "";
  store.get().pages.forEach((page, i) => {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.index = String(i);
    b.innerHTML = `<span></span><i class="dot"></i>`;
    b.firstChild.textContent = page.title;
    b.addEventListener("click", () => {
      if (current) return;
      pageIndex = i;
      renderPage();
      renderPageDots();
    });
    li.append(b);
    list.append(li);
  });
  renderPageDots();
}

function renderPageDots() {
  const dirty = new Set([...pendingPages, ...inFlightPages]);
  for (const b of $("page-list").querySelectorAll("button")) {
    const i = Number(b.dataset.index);
    b.setAttribute("aria-current", String(i === pageIndex));
    b.parentElement.classList.toggle("dirty", dirty.has(i));
  }
}

$("add-page").addEventListener("click", () => {
  const doc = store.get();
  const random = mulberry32(doc.pages.length + 99);
  const page = makePage(random, doc.pages.length, { strokes: 0 });
  pendingPages.add(doc.pages.length);
  store.set({ ...doc, pages: [...doc.pages, page] }, "user");
  pageIndex = doc.pages.length;
  renderPageList();
  renderPage();
  $("page-list").lastChild.scrollIntoView({ block: "nearest" });
});

// ---------- controls ----------

for (const b of document.querySelectorAll(".mode button")) {
  b.addEventListener("click", () => {
    if (b.dataset.mode !== config.mode) setMode(b.dataset.mode);
  });
}

$("hide").addEventListener("click", () => active.hidden());
$("save-now").addEventListener("click", () => active.saveNow());
$("reset-stats").addEventListener("click", resetStats);

$("latency").value = String(server.latencyMs);
setText("latency-out", `${server.latencyMs} ms`);
$("latency").addEventListener("input", (e) => {
  server.latencyMs = Number(e.target.value);
  setText("latency-out", `${server.latencyMs} ms`);
});
$("failing").addEventListener("change", (e) => {
  server.failing = e.target.checked;
  log(server.failing ? "server will answer 503" : "server healthy again");
});
$("offline").addEventListener("change", (e) => {
  server.offline = e.target.checked;
  log(server.offline ? "network offline" : "network back online");
  if (!server.offline) active.online();
});

$("idle").value = String(config.idleMs / 1000);
$("cap").value = String(config.capMs / 1000);
for (const id of ["idle", "cap"]) {
  $(id).addEventListener("change", () => {
    config.idleMs = Math.max(1, Number($("idle").value)) * 1000;
    config.capMs = Math.max(5, Number($("cap").value)) * 1000;
    if (config.mode === "calm") setMode("calm");
  });
}

$("size").value = String(config.pages);
$("size").addEventListener("change", (e) => loadDocument(Number(e.target.value)));

async function loadDocument(pages) {
  $("loading").hidden = false;
  await nextFrame();
  await sleep(0);
  const t0 = performance.now();
  const doc = makeDocument({ pages, strokes: 60, pointsPerStroke: 120, seed: 1 });
  const bytes = JSON.stringify(doc).length;
  const buildMs = performance.now() - t0;
  config.pages = pages;
  pageIndex = 0;
  store.set(doc, "load");
  pendingPages = new Set();
  inFlightPages = new Set();
  setText("doc-size", `${pages} pages, ${fmtBytes(bytes)} of JSON`);
  renderPageList();
  renderPage();
  $("loading").hidden = true;
  log(`loaded a made-up ${pages}-page document (${fmtBytes(bytes)}) in ${Math.round(buildMs)} ms`);
}

window.addEventListener("resize", sizeCanvas);

await loadDocument(config.pages);
setMode(config.mode);
sizeCanvas();
requestAnimationFrame(frame);
checkDraft();
// Give the page a moment to settle before drawing starts.
if (params.get("auto") === "1") setTimeout(() => $("auto").click(), 1500);

// For scripted checks.
window.__demo = { stats, config, server, store, timeline, getMode: () => active.mode, status: () => active.status() };
