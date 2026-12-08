// A scrolling timeline of the last minute: strokes, edits, saves, and
// frames that took too long while a stroke was in progress.

const LANES = [
  { key: "strokes", label: "Strokes" },
  { key: "edits", label: "Edits" },
  { key: "saves", label: "Saves" },
  { key: "stalls", label: "Long tasks" },
];

function endOf(item, now) {
  if ("t" in item) return item.t;
  return item.end === null ? now : item.end;
}

export function createTimeline(canvas, { windowMs = 60_000 } = {}) {
  const data = { strokes: [], edits: [], saves: [], stalls: [] };
  const ctx = canvas.getContext("2d");

  function css(name) {
    return getComputedStyle(canvas).getPropertyValue(name).trim();
  }

  function prune(now) {
    const cutoff = now - windowMs - 1000;
    for (const key of Object.keys(data)) {
      const list = data[key];
      while (list.length && endOf(list[0], now) < cutoff) list.shift();
    }
  }

  function draw(now = performance.now()) {
    prune(now);
    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const labelW = width < 480 ? 70 : 92;
    const axisH = 18;
    const laneH = (height - axisH) / LANES.length;
    const plotW = width - labelW - 8;
    const x = (t) => labelW + plotW - ((now - t) / windowMs) * plotW;

    const text = css("--ink-2");
    const grid = css("--line");
    ctx.font = "12px system-ui, sans-serif";
    ctx.textBaseline = "middle";

    LANES.forEach((lane, i) => {
      const y = i * laneH;
      ctx.fillStyle = text;
      ctx.fillText(lane.label, 4, y + laneH / 2);
      ctx.strokeStyle = grid;
      ctx.beginPath();
      ctx.moveTo(labelW, y + laneH - 0.5);
      ctx.lineTo(width, y + laneH - 0.5);
      ctx.stroke();
    });

    // Seconds axis.
    ctx.fillStyle = text;
    ctx.textBaseline = "alphabetic";
    for (let s = 0; s <= windowMs / 1000; s += 10) {
      const px = labelW + plotW - (s * 1000 / windowMs) * plotW;
      ctx.strokeStyle = grid;
      ctx.beginPath();
      ctx.moveTo(px + 0.5, 0);
      ctx.lineTo(px + 0.5, height - axisH);
      ctx.stroke();
      const label = s === 0 ? "now" : `-${s}s`;
      ctx.fillText(label, Math.max(labelW, px - ctx.measureText(label).width / 2), height - 4);
    }

    const bar = (lane, start, end, color, inset = 0.25) => {
      const y = lane * laneH + laneH * inset;
      const h = laneH * (1 - inset * 2);
      const x0 = Math.max(labelW, x(start));
      const x1 = Math.max(x0 + 2, x(end));
      if (x1 < labelW) return;
      ctx.fillStyle = color;
      ctx.fillRect(x0, y, x1 - x0, h);
    };

    for (const s of data.strokes) bar(0, s.start, s.end ?? now, css("--stroke"));
    for (const e of data.edits) bar(1, e.t, e.t, css("--edit"), 0.2);
    for (const s of data.saves) {
      const color = s.ok === null ? css("--saving") : s.ok ? css("--ok") : css("--bad");
      bar(2, s.start, s.end ?? now, color, 0.2);
    }
    // Taller marks for longer frames, full lane height at 300 ms.
    const laneBottom = 4 * laneH - laneH * 0.15;
    for (const s of data.stalls) {
      const px = x(s.t);
      if (px < labelW) continue;
      const h = Math.max(3, Math.min(1, s.ms / 300) * laneH * 0.7);
      ctx.fillStyle = css("--bad");
      ctx.fillRect(px - 1.5, laneBottom - h, 3, h);
    }
  }

  return {
    data,
    draw,
    strokeStart(t) {
      data.strokes.push({ start: t, end: null });
    },
    strokeEnd(t) {
      const last = data.strokes[data.strokes.length - 1];
      if (last && last.end === null) last.end = t;
    },
    edit(t) {
      data.edits.push({ t });
    },
    saveStart(t, info = {}) {
      const record = { start: t, end: null, ok: null, ...info };
      data.saves.push(record);
      return record;
    },
    saveEnd(record, t, ok) {
      if (!record) return;
      record.end = t;
      record.ok = ok;
    },
    stall(t, ms) {
      data.stalls.push({ t, ms });
    },
    clear() {
      for (const key of Object.keys(data)) data[key].length = 0;
    },
  };
}
