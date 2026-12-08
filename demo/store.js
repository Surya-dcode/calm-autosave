// A minimal document store: replace the document, tell subscribers.
// Every replacement notifies, whether a person made it or the save code did.
export function createStore(initial) {
  let doc = initial;
  const listeners = new Set();
  return {
    get: () => doc,
    set(next, source = "user") {
      doc = next;
      for (const fn of listeners) fn(doc, source);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
