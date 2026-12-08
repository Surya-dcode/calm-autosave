// A fake clock for the scheduler tests. Time only moves when a test calls
// advance() or jump(). Timers can be made to fire late, the way a browser
// throttles timers in a hidden tab.

export async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export function createFakeClock({ start = 1_000_000 } = {}) {
  let t = start;
  let seq = 0;
  let delayFire = (due) => due;
  const timers = new Map();

  function nextDue(limit) {
    let best = null;
    for (const [id, timer] of timers) {
      if (timer.fireAt > limit) continue;
      if (!best || timer.fireAt < best.fireAt || (timer.fireAt === best.fireAt && id < best.id)) {
        best = { id, ...timer };
      }
    }
    return best;
  }

  const clock = {
    now: () => t,
    setTimer(fn, ms) {
      seq += 1;
      const due = t + Math.max(0, ms);
      timers.set(seq, { fn, due, fireAt: Math.max(t, delayFire(due)) });
      return seq;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    // Run every timer that fires up to `ms` from now, in order, moving the
    // clock to each one's firing time, and let promises settle in between.
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        const next = nextDue(end);
        if (!next) break;
        timers.delete(next.id);
        t = Math.max(t, next.fireAt);
        next.fn();
        await settle();
      }
      t = end;
      await settle();
    },
    async advanceTo(at) {
      await clock.advance(Math.max(0, at - t));
    },
    // Time passes but no timer runs (a sleeping laptop, a frozen tab).
    jump(ms) {
      t += ms;
    },
    // Make every new timer fire at delayFire(due) instead of at due.
    setTimerDelay(fn) {
      delayFire = fn;
    },
    get pendingTimers() {
      return timers.size;
    },
  };
  return clock;
}

// A save function that takes `latencyMs` of fake time and records calls.
export function createFakeSave(clock, { latencyMs = 300 } = {}) {
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let outcomes = [];
  const fn = (snapshot, context) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const call = { at: clock.now(), snapshot, ...context, endedAt: null, ok: null };
    calls.push(call);
    const outcome = outcomes.length ? outcomes.shift() : "ok";
    return new Promise((resolve, reject) => {
      clock.setTimer(() => {
        inFlight -= 1;
        call.endedAt = clock.now();
        if (outcome === "ok") {
          call.ok = true;
          resolve({ ok: true });
        } else {
          call.ok = false;
          reject(outcome);
        }
      }, latencyMs);
    });
  };
  fn.calls = calls;
  fn.maxInFlight = () => maxInFlight;
  // Queue results for the next calls: "ok" or an Error to reject with.
  fn.willReturn = (...list) => {
    outcomes = outcomes.concat(list);
  };
  return fn;
}
