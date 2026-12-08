# Benchmark results

Node v20.19.5, darwin arm64, Apple M4 (10 cores, 1-minute load average 7.6 when the run started). Produced by `node bench/run.mjs`. All data is made up (seeded).

## Encoding a large document

Document: 200 pages, 60 strokes per page, 120 points per stroke, 18.9 MB of JSON. Times are medians.

| What | Time |
| --- | ---: |
| `JSON.stringify(doc)` (15 runs) | 247.8 ms |
| `new Blob([JSON.stringify(doc)])` (15 runs) | 290.9 ms |
| Incremental, first save, every page encoded (5 runs) | 259.5 ms |
| Incremental, one page changed (50 runs, max 4.13 ms) | 1.85 ms |
| Incremental, only a top-level field changed (15 runs) | 0.18 ms |

With one page changed, the encoder stringified 1 page (96 KB) and reused 199. The final body was checked byte for byte against `JSON.stringify`: equal.

## A scripted drawing session

Fake clock. 3 minutes of strokes (0.3 to 1.5 s each, pauses of 0.25 to 3 s), an 8 s pause, 1 more minute of strokes, then 10 minutes idle. Each save takes 300 ms and then writes a `savedAt` stamp into the document. A save blocks the thread for its encode time: 247.8 ms for the debounce (full `JSON.stringify`), 1.85 ms for the scheduler (incremental, one page changed).

| Autosave | Saves | Saves in the idle 10 min | Saves started mid-stroke | Saves whose encode overlaps a stroke | Longest wait for an edit to be saved | Max saves in flight |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 s debounce on every store change | 330 | 257 | 36 | 46 | 6.8 s | 1 |
| 2 s debounce on user edits only | 67 | 0 | 35 | 43 | 6.8 s | 1 |
| calm-autosave defaults (5 s idle, 60 s cap) | 4 | 0 | 0 | 0 | 61.3 s | 1 |

103 strokes, 14.1 minutes of fake time.

