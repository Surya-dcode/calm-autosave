// Made-up whiteboard documents for the demo, the benchmark and the tests.
// A document has some settings at the top and an array of pages; each page
// holds pen strokes as lists of [x, y] points. Seeded, so the same options
// always give the same document.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const COLORS = ["#1f2933", "#3b6fd8", "#d64545", "#2f9e6e", "#c68a1d", "#7a4fc9"];
const round1 = (v) => Math.round(v * 10) / 10;

export function makeStroke(random, { width = 960, height = 640, points = 120, id } = {}) {
  let x = random() * width;
  let y = random() * height;
  let angle = random() * Math.PI * 2;
  const list = [];
  for (let i = 0; i < points; i += 1) {
    angle += (random() - 0.5) * 0.6;
    x = Math.min(width, Math.max(0, x + Math.cos(angle) * 4));
    y = Math.min(height, Math.max(0, y + Math.sin(angle) * 4));
    list.push([round1(x), round1(y)]);
  }
  return {
    id: id ?? `s${Math.floor(random() * 1e9).toString(36)}`,
    color: COLORS[Math.floor(random() * COLORS.length)],
    width: 1 + Math.floor(random() * 4),
    points: list,
  };
}

export function makePage(random, index, { strokes = 60, pointsPerStroke = 120 } = {}) {
  const list = [];
  for (let i = 0; i < strokes; i += 1) {
    list.push(makeStroke(random, { points: pointsPerStroke, id: `p${index}s${i}` }));
  }
  return {
    id: `page-${index + 1}`,
    title: `Page ${index + 1}`,
    background: index % 3 === 0 ? "grid" : "plain",
    strokes: list,
  };
}

export function makeDocument({ pages = 200, strokes = 60, pointsPerStroke = 120, seed = 1 } = {}) {
  const random = mulberry32(seed);
  const list = [];
  for (let i = 0; i < pages; i += 1) {
    list.push(makePage(random, i, { strokes, pointsPerStroke }));
  }
  return {
    id: "doc-sample",
    title: "Sketchbook",
    createdAt: "2026-01-05T09:30:00.000Z",
    settings: { width: 960, height: 640, units: "px", snap: false },
    savedAt: null,
    pages: list,
  };
}

// Return a new document with one stroke added to page `index`. Every other
// page stays the same object, which is what the encoder's cache relies on.
export function addStroke(doc, index, stroke) {
  const pages = doc.pages.slice();
  const page = pages[index];
  pages[index] = { ...page, strokes: [...page.strokes, stroke] };
  return { ...doc, pages };
}
