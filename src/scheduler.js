import { backoffDelay } from "./backoff.js";

// Decides when to save. It does not know how to save: that is the `save`
// function you pass in.
//
// Rules:
// - Only `edit()` makes the document dirty. A save never does, so a save
//   that writes a "saved at" stamp into the document cannot schedule
//   another save.
// - Save after `idleMs` without any activity (edits or gestures).
// - Never start a scheduled save while a gesture is in progress. If the
//   oldest unsaved edit is older than `maxUnsavedMs`, save as soon as the
//   current gesture ends.
// - All deadlines are wall-clock times compared with `now()`. Timers are
//   only a wake-up call, so a timer that fires late (hidden tab, laptop
//   asleep) saves at once, and one that fires early waits again.
// - At most one save in flight. Requests that arrive meanwhile collapse
//   into one follow-up save, which takes a fresh snapshot when it starts.
// - Failed saves are retried with exponential backoff and jitter.

export const STATUS = Object.freeze({
  SAVED: "saved",
  UNSAVED: "unsaved",
  SAVING: "saving",
  OFFLINE: "offline",
  ERROR: "error",
});

function defaultIsOffline(err) {
  if (err && err.offline) return true;
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function defaultIsRetryable(err) {
  return !(err && err.retryable === false);
}

export function createAutosave(options) {
  const {
    getSnapshot,
    save,
    idleMs = 5000,
    maxUnsavedMs = 60_000,
    maxGestureMs = 30_000,
    retry = {},
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    random = Math.random,
    isOffline = defaultIsOffline,
    isRetryable = defaultIsRetryable,
    writeDraft = null,
    onChange = () => {},
    onEvent = () => {},
  } = options;

  if (typeof getSnapshot !== "function") throw new TypeError("getSnapshot is required");
  if (typeof save !== "function") throw new TypeError("save is required");

  let revision = 0;
  let savedRevision = 0;
  let dirtySince = null; // time of the oldest edit not yet saved
  let editsDuringSaveSince = null;
  let lastActivityAt = now();
  let gestureDepth = 0;
  let gestureStartedAt = null;

  let saving = false;
  let savingRevision = null;
  let followUp = null;

  let failures = 0;
  let lastError = null;
  let lastErrorOffline = false;
  let retryAt = null;
  let blocked = false; // after a failure that should not be retried

  let lastSavedAt = null;
  let saveCount = 0;
  let timer = null;
  let disposed = false;

  const isDirty = () => revision > savedRevision;

  function status() {
    if (saving) return STATUS.SAVING;
    if (!isDirty()) return STATUS.SAVED;
    if (failures > 0) return lastErrorOffline ? STATUS.OFFLINE : STATUS.ERROR;
    return STATUS.UNSAVED;
  }

  function getState() {
    return {
      status: status(),
      revision,
      savedRevision,
      dirty: isDirty(),
      saving,
      savingRevision,
      inGesture: gestureDepth > 0,
      failures,
      lastError,
      nextRetryAt: retryAt,
      dirtySince,
      lastSavedAt,
      saveCount,
    };
  }

  function emit(type, extra) {
    onEvent({ type, at: now(), revision, ...extra });
  }

  function changed() {
    onChange(getState());
  }

  function clear() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function wakeAt(at) {
    clear();
    timer = setTimer(
      () => {
        timer = null;
        evaluate();
      },
      Math.max(0, at - now()),
    );
  }

  // Look at the clock and the state, then either start a save or set one
  // timer for the next moment anything could change.
  function evaluate() {
    clear();
    if (disposed || saving || !isDirty() || blocked) return;
    const t = now();
    const inGesture = gestureDepth > 0;
    const gestureStaleAt = inGesture ? gestureStartedAt + maxGestureMs : -Infinity;

    let dueAt;
    let reason;
    if (retryAt !== null) {
      dueAt = retryAt;
      reason = "retry";
    } else {
      const idleAt = lastActivityAt + idleMs;
      const capAt = dirtySince + maxUnsavedMs;
      dueAt = Math.min(idleAt, capAt);
      reason = t >= idleAt ? "idle" : "max-unsaved";
    }

    // A gesture holds the save back until it ends, unless it has gone on
    // so long that its end event was probably lost.
    const readyAt = Math.max(dueAt, gestureStaleAt);
    if (t >= readyAt) {
      startSave(reason, false);
    } else {
      wakeAt(readyAt);
    }
  }

  function startSave(reason, keepalive) {
    clear();
    saving = true;
    retryAt = null;
    const rev = revision;
    savingRevision = rev;
    editsDuringSaveSince = null;
    saveCount += 1;
    emit("save-start", { reason, keepalive, saveRevision: rev });
    changed();

    let result;
    try {
      result = Promise.resolve(save(getSnapshot(), { revision: rev, reason, keepalive }));
    } catch (err) {
      result = Promise.reject(err);
    }
    result.then(
      (value) => finishOk(rev, value),
      (err) => finishError(rev, err),
    );
  }

  function finishOk(rev, value) {
    if (disposed) return;
    saving = false;
    savingRevision = null;
    savedRevision = Math.max(savedRevision, rev);
    failures = 0;
    lastError = null;
    lastErrorOffline = false;
    blocked = false;
    lastSavedAt = now();
    dirtySince = isDirty() ? (editsDuringSaveSince ?? lastSavedAt) : null;
    editsDuringSaveSince = null;
    emit("save-ok", { saveRevision: rev, value });
    runFollowUpOrEvaluate();
  }

  function finishError(rev, err) {
    if (disposed) return;
    saving = false;
    savingRevision = null;
    failures += 1;
    lastError = err;
    lastErrorOffline = Boolean(isOffline(err));
    // dirtySince keeps the older time: those edits are still unsaved.
    editsDuringSaveSince = null;
    let retryInMs = null;
    if (isRetryable(err)) {
      retryInMs = backoffDelay(failures, { random, ...retry });
      retryAt = now() + retryInMs;
    } else {
      retryAt = null;
      blocked = true;
    }
    followUp = null;
    emit("save-error", {
      saveRevision: rev,
      error: err,
      attempt: failures,
      retryInMs,
      offline: lastErrorOffline,
    });
    changed();
    evaluate();
  }

  function runFollowUpOrEvaluate() {
    const next = followUp;
    followUp = null;
    if (next && isDirty()) {
      startSave(next.reason, next.keepalive);
    } else {
      changed();
      evaluate();
    }
  }

  function edit() {
    if (disposed) return;
    const t = now();
    revision += 1;
    lastActivityAt = t;
    if (saving) editsDuringSaveSince ??= t;
    dirtySince ??= t;
    blocked = false;
    emit("edit");
    changed();
    evaluate();
  }

  function gestureStart() {
    if (disposed) return;
    gestureDepth += 1;
    const t = now();
    if (gestureDepth === 1) gestureStartedAt = t;
    lastActivityAt = t;
    emit("gesture-start");
    changed();
    evaluate();
  }

  function gestureEnd() {
    if (disposed || gestureDepth === 0) return;
    gestureDepth -= 1;
    lastActivityAt = now();
    if (gestureDepth === 0) gestureStartedAt = null;
    emit("gesture-end");
    changed();
    evaluate();
  }

  // Save now, ignoring gestures and backoff. Used when the tab is hidden or
  // the page is going away, and for an explicit Save button. Returns true
  // when a save was started or queued.
  function flush({ reason = "flush", keepalive = false } = {}) {
    if (disposed || !isDirty()) return false;
    if (saving) {
      const wasQueued = followUp !== null;
      followUp = {
        reason,
        keepalive: keepalive || (followUp ? followUp.keepalive : false),
      };
      if (keepalive && writeDraft) {
        // The page may be torn down before the follow-up can run.
        try {
          writeDraft(getSnapshot(), { revision, reason: "busy-at-exit" });
        } catch {
          // A draft is best effort.
        }
      }
      emit("coalesced", { reason, alreadyQueued: wasQueued });
      return true;
    }
    blocked = false;
    startSave(reason, keepalive);
    return true;
  }

  // Skip the rest of the backoff wait, for example when the browser says it
  // is online again. Gestures are still respected.
  function retryNow() {
    if (disposed || saving || !isDirty()) return;
    if (retryAt !== null) retryAt = now();
    blocked = false;
    evaluate();
  }

  function dispose() {
    disposed = true;
    clear();
  }

  return {
    edit,
    gestureStart,
    gestureEnd,
    flush,
    retryNow,
    getState,
    dispose,
  };
}
