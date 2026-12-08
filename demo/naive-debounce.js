// The autosave this project replaces, kept for comparison in the demo and
// in bench/session.mjs. It is a 2 s debounce on "the document changed":
//
// - it fires in the gap between two strokes, because it cannot tell a short
//   pause from the end of the work;
// - it re-encodes the whole document with JSON.stringify every time;
// - wired to a store's change event, a save that writes a "saved at" stamp
//   counts as a change and schedules the next save, forever.
//
// Do not use this.

export function createNaiveDebounce(options) {
  const {
    getSnapshot,
    save,
    delayMs = 2000,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    onEvent = () => {},
    now = () => Date.now(),
  } = options;
  let timer = null;
  let disposed = false;

  function fire() {
    timer = null;
    const started = typeof performance !== "undefined" ? performance.now() : 0;
    const body = JSON.stringify(getSnapshot());
    const encodeMs = (typeof performance !== "undefined" ? performance.now() : 0) - started;
    onEvent({ type: "save-start", at: now(), reason: "debounce", bytes: body.length, encodeMs });
    Promise.resolve()
      .then(() => save(body))
      .then(
        () => onEvent({ type: "save-ok", at: now() }),
        (error) => onEvent({ type: "save-error", at: now(), error }),
      );
  }

  return {
    changed() {
      if (disposed) return;
      if (timer !== null) clearTimer(timer);
      timer = setTimer(fire, delayMs);
    },
    dispose() {
      disposed = true;
      if (timer !== null) clearTimer(timer);
    },
  };
}
