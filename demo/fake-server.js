// An in-page stand-in for a save endpoint, so the demo runs on any static
// host. It behaves like fetch: it takes time, it can fail with 503, it can
// be "offline", and it refuses keepalive bodies over 64 KiB the way Chrome
// does.

const KEEPALIVE_LIMIT = 64 * 1024;

export function createFakeServer({ latencyMs = 400 } = {}) {
  const server = {
    latencyMs,
    failing: false,
    offline: false,
    stored: null, // { revision, bytes, at }
    requests: 0,
    async fetch(url, init = {}) {
      server.requests += 1;
      const body = init.body;
      const bytes = body == null ? 0 : typeof body === "string" ? body.length : body.size;
      if (init.keepalive && bytes > KEEPALIVE_LIMIT) {
        throw new TypeError("keepalive request body is over the 64 KiB limit");
      }
      await new Promise((resolve) => setTimeout(resolve, server.offline ? 50 : server.latencyMs));
      if (server.offline) throw new TypeError("Failed to fetch");
      if (server.failing) return { ok: false, status: 503 };
      const header = init.headers && init.headers["X-Doc-Revision"];
      server.stored = {
        revision: header ? Number(header) : null,
        bytes,
        at: Date.now(),
      };
      return { ok: true, status: 200 };
    },
  };
  return server;
}
