// A `save` function for createAutosave that sends the document with fetch.
//
// When the scheduler asks for a keepalive save (tab hidden, page going
// away), the request is sent with `keepalive: true` so the browser finishes
// it even if the page is unloaded. Browsers cap the total body size of
// in-flight keepalive requests at 64 KiB per page, and a larger body makes
// fetch reject at once. So a large body is sent as a normal request instead
// (a hidden tab keeps running it), and `writeDraft` gets a copy to keep
// locally in case the page is closed before it finishes. It gets the
// encoded body as well, so it can store the Blob without encoding again.

export const KEEPALIVE_LIMIT = 64 * 1024;

export function createFetchSaver(options) {
  const {
    url,
    method = "PUT",
    encoder = null,
    fetch: fetchFn = (...args) => globalThis.fetch(...args),
    headers = {},
    keepaliveLimit = KEEPALIVE_LIMIT,
    writeDraft = null,
    isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false,
    onBody = () => {},
  } = options;

  if (!url) throw new TypeError("url is required");

  function encode(snapshot) {
    if (encoder) return encoder.encode(snapshot);
    return new Blob([JSON.stringify(snapshot)], { type: "application/json" });
  }

  return async function save(snapshot, context = {}) {
    const { revision = null, keepalive = false } = context;
    const started = typeof performance !== "undefined" ? performance.now() : Date.now();
    const body = encode(snapshot);
    const ended = typeof performance !== "undefined" ? performance.now() : Date.now();

    let useKeepalive = false;
    if (keepalive) {
      if (body.size <= keepaliveLimit) {
        useKeepalive = true;
      } else if (writeDraft) {
        try {
          writeDraft(snapshot, { revision, reason: "too-big-for-keepalive", body });
        } catch {
          // A draft is best effort.
        }
      }
    }
    onBody({
      bytes: body.size,
      encodeMs: ended - started,
      keepalive: useKeepalive,
      stats: encoder ? encoder.lastStats : null,
    });

    const requestHeaders = { "Content-Type": "application/json", ...headers };
    if (revision !== null) requestHeaders["X-Doc-Revision"] = String(revision);

    let response;
    try {
      response = await fetchFn(url, {
        method,
        body,
        headers: requestHeaders,
        keepalive: useKeepalive,
      });
    } catch (cause) {
      const err = new Error(`Network error: ${cause && cause.message ? cause.message : cause}`);
      err.cause = cause;
      err.offline = Boolean(isOffline());
      throw err;
    }

    if (!response.ok) {
      const err = new Error(`Save failed with HTTP ${response.status}`);
      err.status = response.status;
      // 4xx means the same body will fail again, except for timeouts and
      // rate limits.
      err.retryable = response.status >= 500 || response.status === 408 || response.status === 429;
      throw err;
    }
    return response;
  };
}
