// Builds the save body for a document whose bulk lives in one array of
// sections (pages, slides, sheets), re-encoding only the sections that
// changed since the last save.
//
// The cache is a WeakMap from section object to its encoded JSON, held as a
// Blob. With immutable updates, an unchanged page is the same object as last
// time, so the lookup hits and nothing is stringified. A changed page is a
// new object, so it misses and gets encoded once. Pages that are no longer
// referenced drop out of the cache with the garbage collector.
//
// The result is a Blob whose bytes are exactly JSON.stringify(doc).
//
// Requirements: the document is a plain object, the sections are never
// mutated in place (or you call invalidate() after doing so), and the
// sections array sits at the top level under `sectionsKey`.

export function createIncrementalEncoder(options = {}) {
  const { sectionsKey = "pages", type = "application/json" } = options;
  let cache = new WeakMap();
  let lastStats = { encoded: 0, reused: 0, encodedChars: 0, sections: 0 };
  const totals = { encoded: 0, reused: 0 };

  function encodeSection(section, stats) {
    if (section === null || typeof section !== "object") {
      // Inside an array, JSON.stringify writes null for undefined,
      // functions and symbols.
      const json = JSON.stringify(section);
      return json === undefined ? "null" : json;
    }
    const hit = cache.get(section);
    if (hit) {
      stats.reused += 1;
      return hit;
    }
    let json = JSON.stringify(section);
    if (json === undefined) json = "null"; // a toJSON that returns undefined
    const blob = new Blob([json]);
    cache.set(section, blob);
    stats.encoded += 1;
    stats.encodedChars += json.length;
    return blob;
  }

  function canSplit(doc) {
    return (
      doc !== null &&
      typeof doc === "object" &&
      !Array.isArray(doc) &&
      typeof doc.toJSON !== "function" &&
      Array.isArray(doc[sectionsKey]) &&
      typeof doc[sectionsKey].toJSON !== "function"
    );
  }

  // Returns the parts (strings and Blobs) that make up the body. Exposed
  // for tests and for callers that want to build their own Blob.
  function encodeParts(doc) {
    const stats = { encoded: 0, reused: 0, encodedChars: 0, sections: 0 };
    if (!canSplit(doc)) {
      const json = JSON.stringify(doc);
      stats.encodedChars = json === undefined ? 0 : json.length;
      lastStats = stats;
      return json === undefined ? [] : [json];
    }

    const parts = ["{"];
    let first = true;
    for (const key of Object.keys(doc)) {
      const value = doc[key];
      if (key === sectionsKey) {
        parts.push(first ? "" : ",", JSON.stringify(key), ":[");
        const sections = value;
        stats.sections = sections.length;
        // A plain for loop, because forEach skips holes and
        // JSON.stringify writes them as null.
        for (let i = 0; i < sections.length; i += 1) {
          if (i > 0) parts.push(",");
          parts.push(encodeSection(sections[i], stats));
        }
        parts.push("]");
        first = false;
        continue;
      }
      const json = JSON.stringify(value);
      if (json === undefined) continue; // JSON.stringify drops these keys
      parts.push(first ? "" : ",", JSON.stringify(key), ":", json);
      first = false;
    }
    parts.push("}");

    totals.encoded += stats.encoded;
    totals.reused += stats.reused;
    lastStats = stats;
    return parts;
  }

  function encode(doc) {
    return new Blob(encodeParts(doc), { type });
  }

  return {
    encode,
    encodeParts,
    invalidate(section) {
      if (section && typeof section === "object") cache.delete(section);
    },
    reset() {
      cache = new WeakMap();
    },
    get lastStats() {
      return { ...lastStats };
    },
    get totals() {
      return { ...totals };
    },
  };
}
