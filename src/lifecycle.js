// Connects an autosave scheduler to the page lifecycle.
//
// - Tab hidden: save now. A hidden tab's timers are throttled (Chrome runs
//   them about once a minute after a few minutes hidden), mobile browsers
//   may freeze or discard it, and hiding is often the last event a page
//   gets before it is killed.
// - pagehide: save now, as a keepalive request when it fits.
// - online: skip the rest of the backoff wait.
//
// Returns a function that removes the listeners.

export function attachLifecycle(saver, options = {}) {
  const doc = options.document ?? globalThis.document;
  const win = options.window ?? globalThis.window;
  if (!doc || !win) throw new TypeError("attachLifecycle needs a document and a window");

  const onVisibility = () => {
    if (doc.visibilityState === "hidden") {
      saver.flush({ reason: "hidden", keepalive: true });
    }
  };
  const onPageHide = () => {
    saver.flush({ reason: "pagehide", keepalive: true });
  };
  const onOnline = () => {
    saver.retryNow();
  };

  doc.addEventListener("visibilitychange", onVisibility);
  win.addEventListener("pagehide", onPageHide);
  win.addEventListener("online", onOnline);

  return function detach() {
    doc.removeEventListener("visibilitychange", onVisibility);
    win.removeEventListener("pagehide", onPageHide);
    win.removeEventListener("online", onOnline);
  };
}
