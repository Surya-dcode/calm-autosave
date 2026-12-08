# calm-autosave

A plain debounce autosave can start a save in the middle of a pen stroke,
keep saving a document nobody touched, and re-encode the whole document
every time. calm-autosave is a small browser library for apps where people
draw or type without stopping: whiteboards, sketchbooks, note apps with many
pages. It saves after a real pause and never in the middle of a pen stroke,
still saves people who never pause, leaves untouched documents alone, and
re-encodes only the pages that changed. It is plain ES modules with no
dependencies and no build step, and a demo page runs it next to a plain
2 s debounce.

![The demo in calm mode: strokes, edits and saves on a 60 second timeline](docs/demo-calm.png)

## The problem

The usual autosave is a debounce: wait until the document has not changed
for 2 seconds, then `JSON.stringify` it and send it. In a drawing or typing
app, that approach goes wrong in five ordinary ways.

**It saves at the worst moment.** People pause between strokes and between
words. When a pause runs just past 2 seconds, the debounce fires, the save
starts with one big `JSON.stringify` on the main thread, and the next
stroke begins while the thread is busy, so the pen line lags behind the
pointer. On a 19 MB document that stringify alone took 248 ms in the
benchmark below.

**It saves forever.** The save writes something back into the document: a
"saved at" stamp, a server revision, a cleared dirty flag. The store reports
a change, the debounce sees a change, and 2 seconds later it saves again.
The app now saves every couple of seconds while nobody touches it.

**It encodes the whole document every time.** Someone adds one stroke to
page 37 of 200, and the save stringifies all 200 pages.

**It drifts in background tabs.** Browsers throttle timers in hidden tabs.
Chrome runs chained timers about once a minute after a tab has been hidden
for 5 minutes, and a sleeping laptop runs none at all. A scheduler that counts
ticks ("save after 5 one-second ticks") can take minutes to fire. Hiding the
tab is also often the last event a page gets before it is closed or
discarded.

**Saves overlap.** On a slow connection a save takes longer than the
debounce, so a second save starts before the first one finishes. The two
can arrive out of order, and failures are either dropped or retried in a
tight loop.

## The design

The library is four small modules in `src/`. The scheduler decides when to
save, the encoder builds the body, the fetch saver sends it, and the
lifecycle hooks connect the scheduler to the page.

1. **Wait for a real pause, and never interrupt a gesture.** The app tells
   the scheduler when a gesture (a stroke, a drag) starts and ends. A save
   starts after `idleMs` (5 s) with no edits and no gestures. A gesture that
   is in progress holds every scheduled save back until it ends. A cap
   makes sure someone who never pauses for 5 seconds still gets saved: once
   the oldest unsaved edit is `maxUnsavedMs` (60 s) old, the save runs as
   soon as the current stroke ends, in the gap before the next one.

2. **Only user edits make the document dirty.** The app calls `edit()` for
   each change a person makes, and the scheduler counts them as a revision
   number. Each save records which revision it sent, and on success that
   revision becomes `savedRevision`. The document is dirty while
   `revision > savedRevision`. Nothing a save does can raise `revision`, so
   writing a saved-at stamp into the document cannot schedule another save,
   and a test checks that an idle document saves zero times.

3. **Re-encode only what changed.** `createIncrementalEncoder` keeps a
   `WeakMap` from each page object to its encoded JSON, stored as a Blob.
   With immutable updates, an unchanged page is the same object as last
   time, so it hits the cache; an edited page is a new object, so it is
   stringified once. The body is a Blob built from the cached parts and
   the fresh ones, and its bytes are exactly `JSON.stringify(doc)`. Tests
   check that equality on awkward input (holes, `undefined`, functions,
   `toJSON`, lone surrogates, key order) and count the pages encoded. Pages
   that are no longer referenced leave the cache with the garbage collector.

4. **Use the wall clock, and save when the tab hides.** Every deadline is a
   time compared with `Date.now()`. A timer is only a wake-up call: when it
   fires late, the scheduler sees the deadline has passed and saves at
   once; when it fires early, it sets a new timer for the rest. On
   `visibilitychange` to hidden and on `pagehide`, `attachLifecycle` calls
   `flush({ keepalive: true })`, which saves immediately, even mid-gesture.
   The fetch saver then sends the request with `keepalive: true`, so it
   survives the page being closed. Browsers allow at most 64 KiB of
   keepalive request bodies in flight per page, and fetch rejects a larger
   one at once. For a bigger body the saver sends a normal request (a hidden
   tab keeps running it) and hands the encoded Blob to your `writeDraft`
   callback, so you can keep a copy in IndexedDB and offer it back on the
   next visit. The `online` event skips the rest of any backoff wait.

5. **One save in flight, retries with backoff.** A save requested while
   another is running does not start a second request. Any number of such
   requests collapse into one follow-up, which takes a fresh snapshot when
   it starts, so it carries the newest revision. A failed save is retried
   after 1, 2, 4, 8 ... seconds (up to 60), with jitter that takes up to
   half of each delay away. A 4xx other than 408 and 429 is not retried,
   because the same body would fail the same way; the next edit tries
   again. The scheduler reports one status for the UI: `saved`, `saving`,
   `unsaved`, `offline` or `error`.

## Quick start

You need a current browser, plus Node 20 or later to run the tests, the
benchmark and the demo's file server.

```sh
git clone https://github.com/Surya-dcode/calm-autosave.git
cd calm-autosave
node demo/serve.mjs          # http://127.0.0.1:8000/demo/
```

Draw on the canvas, or press Auto-draw. Switch between "Calm scheduler" and
"Naive 2 s debounce" at the top and watch the timeline: strokes, edits,
saves, and main-thread tasks over 50 ms that landed inside a stroke (Chrome
reports these through the Long Tasks API). The server is a fake that runs
inside the page, with adjustable latency, a "503" switch and an "Offline"
switch. URL parameters set the starting state, for example
`?mode=naive&pages=200&cap=15&auto=1`.

"Simulate hidden tab" runs the same flush the real `visibilitychange`
handler runs. With the 100-page document the body is about 9 MB, so the log
shows it sent as a normal request and the draft written to IndexedDB. Close the tab while a slow save is running and reopen it to see
the draft offered back.

### Using the library

Copy `src/` into your app, or import it from a checkout.

```js
import {
  attachLifecycle,
  createAutosave,
  createFetchSaver,
  createIncrementalEncoder,
} from "./calm-autosave/src/index.js";

const encoder = createIncrementalEncoder({ sectionsKey: "pages" });

// Your own local backup, for example an IndexedDB put of the Blob.
const keepDraft = (body, revision) => drafts.put({ body, revision, at: Date.now() });

const saver = createAutosave({
  getSnapshot: () => store.getDocument(),
  save: createFetchSaver({
    url: "/api/doc",
    encoder,
    // Body too big for a keepalive request while the page is hiding.
    writeDraft: (doc, info) => keepDraft(info.body, info.revision),
  }),
  // The page is hiding while another save is still running.
  writeDraft: (doc, info) => keepDraft(encoder.encode(doc), info.revision),
  onChange: (state) => showStatus(state.status),
});
attachLifecycle(saver);

// Only changes a person made. Not loads, not the save's own bookkeeping.
store.onUserChange(() => saver.edit());

canvas.addEventListener("pointerdown", () => saver.gestureStart());
canvas.addEventListener("pointerup", () => {
  commitStroke();      // this calls saver.edit()
  saver.gestureEnd();  // edit first, then end the gesture
});

saveButton.addEventListener("click", () => saver.flush({ reason: "manual" }));
```

Commit the edit before calling `gestureEnd()`. If the cap is due, the save
starts inside `gestureEnd()`, and you want that save to include the stroke
that just finished.

`createAutosave(options)`:

| Option | Default | Meaning |
|---|---|---|
| `getSnapshot` | required | Returns the current document |
| `save(snapshot, { revision, reason, keepalive })` | required | Sends it; resolve on success, reject on failure |
| `idleMs` | `5000` | Quiet time before a save |
| `maxUnsavedMs` | `60000` | Oldest unsaved edit before a save is forced (between gestures) |
| `maxGestureMs` | `30000` | A gesture longer than this stops holding saves back (a lost `pointerup`) |
| `retry` | `{ baseMs: 1000, maxMs: 60000, factor: 2, jitter: 0.5 }` | Backoff schedule |
| `writeDraft(snapshot, info)` | none | Called when the page may close while a save is still running |
| `onChange(state)` | none | Every state change, for the status display |
| `onEvent(event)` | none | `edit`, `gesture-start`, `gesture-end`, `save-start`, `save-ok`, `save-error`, `coalesced` |
| `isRetryable(err)`, `isOffline(err)` | `err.retryable !== false`, `err.offline` or `navigator.onLine === false` | Failure classification |
| `now`, `setTimer`, `clearTimer`, `random` | `Date.now`, `setTimeout`, `clearTimeout`, `Math.random` | Injected for tests |

The returned object has `edit()`, `gestureStart()`, `gestureEnd()`,
`flush({ reason, keepalive })`, `retryNow()`, `getState()` and `dispose()`.
`getState()` returns `status`, `revision`, `savedRevision`, `dirty`,
`saving`, `inGesture`, `failures`, `lastError`, `nextRetryAt`,
`dirtySince`, `lastSavedAt` and `saveCount`.

`createFetchSaver` sends `Content-Type: application/json` and an
`X-Doc-Revision` header. Rejected errors carry `status`, `retryable` and
`offline`, which the scheduler's defaults read.

## Results

All numbers come from code in this repo, on made-up seeded data.
`node bench/run.mjs --out bench/RESULTS.md` writes them to
[bench/RESULTS.md](bench/RESULTS.md).

### Encoding

The test document is a 200-page whiteboard with 60 strokes per page and 120
points per stroke, which comes to 18.9 MB of JSON. It ran on Node 20.19.5 on
an Apple M4 with 10 cores. Other work was running at the time (1-minute
load average 7.6), and the times vary with machine and load. The table
shows medians:

| What | Time |
| --- | ---: |
| `JSON.stringify(doc)` (15 runs) | 247.8 ms |
| `new Blob([JSON.stringify(doc)])` (15 runs) | 290.9 ms |
| Incremental, first save, every page encoded (5 runs) | 259.5 ms |
| Incremental, one page changed (50 runs, max 4.13 ms) | 1.85 ms |
| Incremental, only a top-level field changed (15 runs) | 0.18 ms |

After one page changed, the encoder stringified one page (about 96 KB) and
reused the other 199, and the body matched `JSON.stringify(doc)` byte for
byte. The first save after a load encodes every page and costs about as
much as a plain stringify (259.5 ms against 247.8 ms). The demo pays that
once at load time, while nobody is drawing, by encoding the loaded document
to fill the cache.

### A scripted session

`bench/run.mjs` also replays one scripted session on a fake clock against
three setups. The script has 3 minutes of strokes (0.3 to 1.5 s each,
pauses of 0.25 to 3 s), an 8 s pause, 1 more minute of strokes, then 10
minutes with no input, for 103 strokes in all. Every save takes 300 ms and then writes
a `savedAt` stamp into the document. A save is counted as overlapping a
stroke when its encode time (248 ms for the full stringify, 1.85 ms for
the incremental encoder, from the table above) runs into one.

| Autosave | Saves | Saves in the idle 10 min | Saves started mid-stroke | Saves whose encode overlaps a stroke | Longest wait for an edit to be saved | Max saves in flight |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 s debounce on every store change | 330 | 257 | 36 | 46 | 6.8 s | 1 |
| 2 s debounce on user edits only | 67 | 0 | 35 | 43 | 6.8 s | 1 |
| calm-autosave defaults (5 s idle, 60 s cap) | 4 | 0 | 0 | 0 | 61.3 s | 1 |

The second row is the debounce with the loop fixed: it no longer saves an
idle document, but 35 of its 67 saves still start in the middle of a
stroke, and 43 of them would still be encoding while a stroke is under
way. The calm defaults pay for this in the "longest wait" column: during
nonstop work, an edit can wait up to the 60 s cap plus one stroke before
it is saved. Hiding or closing the tab starts a save at once, so the wait
matters mostly when the browser or the machine crashes.

### The demo in headless Chrome

This run used headless Chrome 158 on the same machine, with the 100-page
document (9.4 MB), 45 seconds of auto-draw (21 strokes), and the cap
lowered to 15 s so it shows up in a short run (`?auto=1&cap=15`).

| Mode | Saves | Started mid-stroke | Encode per save | Tasks over 50 ms inside a stroke |
| --- | ---: | ---: | --- | ---: |
| Naive 2 s debounce | 10 | 5 | `JSON.stringify`, up to 102 ms | 2 (longest 102 ms) |
| Calm scheduler | 2 | 0 | 1 of 100 pages, 3.4 and 4.9 ms | 0 |

The screenshot at the top of this page is the calm run. The one below is
the debounce run, and the red marks in its bottom lane are the long tasks.

![The demo in debounce mode: saves landing inside strokes and long tasks](docs/demo-naive.png)

## Running the tests

```sh
node --test tests/*.test.js     # Node 20 or later, no packages
```

There are 45 tests. The scheduler tests drive a fake clock that can also
fire timers late (rounded up to the next whole minute, like a throttled tab) or
early, or skip time without running any timer (a sleeping laptop). They
cover:

- an idle document is never saved, and a save that writes a stamp into the
  document does not schedule another one;
- a 5 s pause saves once, at the end of the pause, and 2 s pauses never
  save;
- 10 minutes of nonstop strokes save about every 60 s, never inside a
  stroke, and never more often than every 60 s;
- saves requested during a save collapse into one follow-up with the newest
  revision, and no two saves are ever in flight;
- failed saves retry with exponential backoff and jitter, offline errors
  report `offline` and retry at once on `online`, and a 4xx waits for the
  next edit;
- a late timer saves on its first run, an early one waits for the real
  deadline;
- hiding the tab or `pagehide` saves at once with keepalive, even
  mid-stroke, and does nothing when there is nothing to save.

The encoder tests compare the body with `JSON.stringify` byte for byte and
count how many pages were encoded. The fetch saver tests check the
keepalive limit, the draft hand-off and the retryable statuses. One more
file runs the naive debounce through the same scripts to pin down the
problems above.

CI runs the tests on Node 20 and 22, and runs the benchmark on a smaller
document to check that it still works. `.github/workflows/pages.yml`
publishes the demo to GitHub Pages.

## Limits

- **Nonstop work waits for the cap.** With the defaults, up to 60 seconds
  of edits plus one stroke can exist only in memory. Lower `maxUnsavedMs`
  if that is too long for your app.
- **The body is still the whole document.** The encoder cuts main-thread
  time, but every request still carries every page. Sending only the
  changed pages needs a server that accepts per-page or patch saves.
- **The encoder trusts immutability.** A page changed in place keeps its
  old cached JSON until you call `encoder.invalidate(page)`. The sections
  array has to be at the top level of the document. A `toJSON` method on a
  top-level value or a page gets `""` as its key argument, where
  `JSON.stringify(doc)` would pass the property name.
- **Closing the page during a large save can lose it.** A request without
  keepalive can be cancelled when the page unloads, and the follow-up save
  never runs. The draft is the backup, and an IndexedDB write started in
  `pagehide` is not guaranteed to finish either. `localStorage` is
  synchronous but holds only a few MB.
- **One tab, one writer.** The scheduler does not detect a second tab or
  device saving the same document. Send the revision (the fetch saver sets
  `X-Doc-Revision`) and have the server reject stale writes if that
  matters.
- **The demo's long-task panel needs Chrome.** Other browsers do not report
  long tasks, so the panel stays empty there.

## Project layout

```
src/
  scheduler.js     when to save: idle wait, cap, gestures, wall-clock
                   deadlines, single flight, retries, status
  encoder.js       incremental JSON body from cached per-page Blobs
  fetch-saver.js   the save function: fetch, keepalive limit, drafts
  lifecycle.js     visibilitychange, pagehide and online listeners
  backoff.js       exponential backoff with jitter
  index.js
demo/
  index.html, styles.css, app.js   the drawing board
  timeline.js                      the 60 second timeline
  fake-server.js                   in-page save endpoint
  naive-debounce.js                the 2 s debounce, for comparison
  sample-doc.js                    seeded made-up documents
  store.js, serve.mjs
bench/run.mjs, bench/RESULTS.md
tests/             node --test, with a fake clock in tests/helpers/
docs/              screenshots
```

## License

MIT. See [LICENSE](LICENSE).
