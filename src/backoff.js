// Retry delay for the Nth consecutive failure (attempt starts at 1).
//
// The delay doubles each time up to maxMs. Jitter takes a random share of
// it away, so many clients that failed together do not all retry in the
// same millisecond. With jitter 0.5 the delay is somewhere between half and
// all of the exponential value.
export function backoffDelay(attempt, options = {}) {
  const {
    baseMs = 1000,
    maxMs = 60_000,
    factor = 2,
    jitter = 0.5,
    random = Math.random,
  } = options;
  const n = Math.max(1, Math.floor(attempt));
  const exp = Math.min(maxMs, baseMs * factor ** (n - 1));
  const j = Math.min(1, Math.max(0, jitter));
  return Math.round(exp * (1 - j * random()));
}
