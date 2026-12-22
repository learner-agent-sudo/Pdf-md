// A scanned page, read for a Word file that looks like it. OCR gives the
// words and where they are; the page's pixels give the rest:
//   - the typeface: one with serifs (Times) or without (Arial), told by how
//     much thinner its thin strokes are than its thick ones;
//   - which words are bold, by how thick their strokes are;
//   - the parts that aren't text (signatures, stamps, drawings, boxes filled
//     in to black out what was there), cut out as pictures;
//   - fill-in lines ("Per: ______") and blacked-out words inside lines of
//     text, which go into the text where they are;
//   - other lines ruled across the page (table borders, a line under a
//     title).
// Everything happens on this device.

import { inspectScan, classify, readScanMarks, ocrLines, emOf, bulletAt, REACHES, PAPER, DARK, PEN, HILITE } from "./scan-marks.js";
import { letterWidths } from "./pdf-fonts.js";

// How wide, in ems, the characters standing in for a blacked-out word (a
// full block) and a fill-in line (underscores) are.
const BLOCK = "\u2588";
const BLOCK_EM = 0.708;
const UNDERSCORE_EM = { serif: 0.5, sans: 0.556 };
const DOT_EM = { serif: 0.25, sans: 0.278 }; // a full stop, for dot leaders

// Lighter than this (luminance), a fill is a highlighter's or a shading.
const LIGHT = 175;

// OCR a page image (`canvas`) for readScanPage(), with `worker` (a
// Tesseract.js worker). OCR reads a copy of the page:
//   - in shades of grey: Tesseract takes a pixel for ink when any one of its
//     colours is dark, so the words on a coloured fill (a yellow box) are
//     lost in it, while in grey the fill is light and the words dark;
//   - with boxes filled in solid painted out: it reads a box's edges as
//     letters and misreads the words beside it;
//   - with long lines through or under text painted out (a passage struck
//     through, typed or by hand): it reads struck lines as nonsense, or
//     not at all. The marks are still found where they are (inspectScan).
// A page with pen marks is read twice, the second time with the marks
// painted out, as a pen line through words makes OCR run them together;
// so is a contents page, with its dot leaders painted out, as a row of dots
// makes OCR misread the words and page numbers either side (the dots are
// put back in its reading where they were); and words OCR was unsure of
// are read again one by one. Returns { image (the page's pixels), scan
// (inspectScan()'s result), ocr (the reading to use), first (the first
// reading, when it was read again), solid (solidAreas()'s result) }.
export async function ocrScanPage(worker, canvas) {
  const image = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height);
  const output = { text: true, blocks: true };
  const px = classify(image);
  const solid = solidAreas(px);
  const read = solid ? paintOut(image, solid.mask, px.paper) : image;
  let hidden = longLines(px); // painted out of what OCR reads
  const forOcr = (img) => grayCanvas(hidden ? paintOut(img, hidden, px.paper) : img, px.cls);
  let source = forOcr(read);
  const first = (await worker.recognize(source, {}, output)).data;
  const scan = inspectScan(read, first, { px, ignore: solid && boxInk(px, solid) });
  let ocr = first;
  const dots = dotLeaders(px, first);
  if (dots.length < 2) dots.length = 0;
  for (const d of dots) {
    if (!hidden) hidden = new Uint8Array(px.W * px.H);
    for (let y = d.y0; y <= d.y1; y++) hidden.fill(1, y * px.W + d.x0, y * px.W + d.x1 + 1);
  }
  const marked = scan.found && scan.cleaned;
  if (marked || dots.length) {
    source = forOcr(marked ? scan.cleaned : read);
    ocr = (await worker.recognize(source, {}, output)).data;
    putLeaders(ocr, dots);
  }
  let painted = solid && solid.mask;
  if (hidden) {
    painted = new Uint8Array(hidden);
    if (solid) for (let i = 0; i < painted.length; i++) painted[i] |= solid.mask[i];
  }
  await rereadUnsure(worker, source, ocr, px, painted);
  return { image, scan, ocr, first, solid };
}

// The dot leaders in a reading: [{ x0, y0, x1, y1 (the dots, in pixels),
// word (OCR's box for them: { x0, y0, x1, y1 }) }]. The dots may begin in
// the word OCR read before them ("Premises.....").
function dotLeaders(px, ocr) {
  const { W, H, cls } = px;
  const out = [];
  for (const line of ocrLines(ocr)) {
    let end = -1;
    line.words.forEach((w, i) => {
      if (w.conf >= 60) return;
      const at = leaderStart(px, w, line);
      if (at == null || at < end) return;
      // (One row of dots OCR read as two words is one.)
      const last = out[out.length - 1];
      if (end >= 0 && at - end <= line.xh) {
        last.x1 = Math.min(W - 1, w.x1);
        last.word.x1 = w.x1;
        end = w.x1;
        return;
      }
      end = w.x1;
      const base = line.baseAt((at + w.x1) / 2);
      const top = Math.max(0, Math.round(base - 1.6 * line.xh));
      const low = Math.round(base - 0.5 * line.xh);
      const tall = (x) => {
        for (let y = top; y < low; y++) if (cls[y * W + x] === DARK || cls[y * W + x] === PEN) return true;
        return false;
      };
      const prev = line.words[i - 1];
      let x0 = at;
      while (x0 - 1 > (prev ? prev.x0 : line.x0) && !tall(x0 - 1)) x0--;
      out.push({
        x0, x1: Math.min(W - 1, w.x1),
        y0: Math.max(0, low), y1: Math.min(H - 1, Math.round(base + 0.6 * line.xh)),
        word: { x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 },
      });
    });
  }
  return out;
}

// Dot leaders painted out of what OCR read, put back in its reading: a word
// of dots, in the line they are in, from where they start or the end of the
// word OCR read before them, if it ran on into them.
function putLeaders(ocr, dots) {
  const all = [];
  for (const block of (ocr && ocr.blocks) || []) for (const para of block.paragraphs || []) all.push(...(para.lines || []));
  for (const d of dots) {
    let best = null;
    let most = 0;
    for (const line of all) {
      const b = line.bbox;
      const o = overlap(b.y0, b.y1, d.word.y0, d.word.y1);
      if (o > most) {
        most = o;
        best = line;
      }
    }
    if (!best || most < 0.5 * (d.word.y1 - d.word.y0 + 1)) continue;
    const words = best.words || [];
    let x0 = d.x0;
    for (const w of words) if (w.bbox && w.bbox.x0 < x0 && w.bbox.x1 >= x0) x0 = w.bbox.x1 + 1;
    if (x0 >= d.x1 || words.some((w) => w.bbox && w.bbox.x0 > x0 && w.bbox.x0 < d.x1)) continue;
    const word = { text: "....", confidence: 0, bbox: { x0, y0: d.word.y0, x1: d.x1, y1: d.word.y1 } };
    const at = words.findIndex((w) => w.bbox && w.bbox.x0 > x0);
    words.splice(at < 0 ? words.length : at, 0, word);
    best.words = words;
  }
}

// Long straight lines through or under text — a passage struck through, a
// line drawn under one — found before OCR, to be painted out of what it
// reads. Runs of ink along rows, longer than any stroke of a letter, or
// letters touching (a fifteenth of the page across), together a few pixels
// thick; a line that
// meets ink standing taller than a letter (a table's grid, a drawing's
// lines) is left as it is. Only where a line runs on its own, between
// letters and through their counters, is it painted out; where it crosses a
// letter's stroke, the stroke stays. Returns a mask (1 for each pixel to
// paint out, in a W*H array), or null when there are none.
function longLines(px) {
  const { W, H, cls } = px;
  const long = Math.max(W, H);
  const minLen = Math.round(W / 15);
  const maxThick = Math.max(4, Math.round(long / 200));
  const maxStand = Math.round(long / 40);
  const ink = (i) => cls[i] === DARK || cls[i] === PEN;
  // Each row's long runs, joined into lines with those in the rows next to
  // them they overlap.
  const lines = [];
  let open = [];
  for (let y = 0; y < H; y++) {
    const row = y * W;
    const next = [];
    for (let x = 0; x < W; x++) {
      if (!ink(row + x)) continue;
      let e = x;
      while (e + 1 < W && ink(row + e + 1)) e++;
      if (e - x + 1 >= minLen) {
        let line = open.find((l) => l.x0 <= e && l.x1 >= x && !next.includes(l));
        if (!line) lines.push((line = { x0: x, x1: e, y0: y, y1: y, runs: [] }));
        line.x0 = Math.min(line.x0, x);
        line.x1 = Math.max(line.x1, e);
        line.y1 = y;
        line.runs.push([y, x, e]);
        next.push(line);
      }
      x = e;
    }
    open = next;
  }
  let mask = null;
  for (const l of lines) {
    if (l.y1 - l.y0 + 1 > maxThick) continue;
    // The rows of the line in each column.
    const span = new Map();
    for (const [y, x0, x1] of l.runs) {
      for (let x = x0; x <= x1; x++) {
        const s = span.get(x);
        span.set(x, s ? [Math.min(s[0], y), Math.max(s[1], y)] : [y, y]);
      }
    }
    // How far ink runs on up and down from the line in a column.
    const reach = (x, [ya, yb], limit) => {
      let up = 0;
      while (up < limit && ya - up - 1 >= 0 && ink((ya - up - 1) * W + x)) up++;
      let down = 0;
      while (down < limit && yb + down + 1 < H && ink((yb + down + 1) * W + x)) down++;
      return [up, down];
    };
    let structure = false;
    for (const [x, s] of span) {
      const [up, down] = reach(x, s, maxStand);
      if (up + down + s[1] - s[0] + 1 >= maxStand) {
        structure = true;
        break;
      }
    }
    if (structure) continue;
    // Where the line runs (a scan's may slope a little; its runs may break
    // off where it is faint) and how thick it is: painted out all along,
    // and on past its ends while there is ink where it would run.
    let n = 0;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    const thick = [];
    for (const [x, [a, b]] of span) {
      const y = (a + b) / 2;
      n++;
      sx += x;
      sy += y;
      sxx += x * x;
      sxy += x * y;
      thick.push(b - a + 1);
    }
    const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx || 1);
    const at = (sy - slope * sx) / n;
    thick.sort((p, q) => p - q);
    const half = thick[thick.length >> 1] / 2 + 1;
    mask ||= new Uint8Array(W * H);
    const paint = (x) => {
      const mid = at + slope * x;
      const ya = Math.max(0, Math.round(mid - half));
      const yb = Math.min(H - 1, Math.round(mid + half));
      let any = false;
      for (let y = ya; y <= yb && !any; y++) any = ink(y * W + x);
      if (!any) return false;
      const [up, down] = reach(x, [ya, yb], 3);
      if (up <= 2 && down <= 2) for (let y = ya - up; y <= yb + down; y++) mask[y * W + x] = 1;
      return true;
    };
    for (let x = l.x0; x <= l.x1; x++) paint(x);
    const beyond = Math.round(minLen / 4);
    for (let x = l.x0 - 1; x >= Math.max(0, l.x0 - beyond) && (paint(x) || paint(x - 1)); x--);
    for (let x = l.x1 + 1; x <= Math.min(W - 1, l.x1 + beyond) && (paint(x) || paint(x + 1)); x++);
  }
  return mask;
}

// What to leave out of the search for pen marks: the boxes filled in solid,
// and whatever else on the page is the colour of a coloured one — its edge,
// or a box too uneven to be found as one (words showing through it): taken
// for pen, they read as lines under words and notes in the margin.
function boxInk(px, solid) {
  const { cls, data } = px;
  const hues = solid.boxes.filter((b) => Math.max(...b.rgb) - Math.min(...b.rgb) >= 40).map((b) => hueOf(...b.rgb));
  if (!hues.length) return solid.mask;
  const mask = new Uint8Array(solid.mask);
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] || cls[i] === PAPER || cls[i] === DARK) continue;
    const o = 4 * i;
    if (Math.max(data[o], data[o + 1], data[o + 2]) - Math.min(data[o], data[o + 1], data[o + 2]) < 25) continue;
    const h = hueOf(data[o], data[o + 1], data[o + 2]);
    if (hues.some((v) => Math.min(Math.abs(h - v), 360 - Math.abs(h - v)) <= 25)) mask[i] = 1;
  }
  return mask;
}

function hueOf(r, g, b) {
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (!d) return 0;
  const h = max === r ? 60 * (((g - b) / d) % 6) : max === g ? 60 * ((b - r) / d + 2) : 60 * ((r - g) / d + 4);
  return (h + 360) % 360;
}

// A canvas of the page in shades of grey (anything see-through on white),
// with highlighter and light fills made white, so the words on them stand
// out as they do on paper. `cls`: classify()'s classes for the pixels.
function grayCanvas(image, cls) {
  const c = document.createElement("canvas");
  c.width = image.width;
  c.height = image.height;
  const ctx = c.getContext("2d");
  const out = ctx.createImageData(image.width, image.height);
  const s = image.data;
  const d = out.data;
  for (let i = 0; i < s.length; i += 4) {
    let v = (77 * s[i] + 150 * s[i + 1] + 29 * s[i + 2]) >> 8;
    if (s[i + 3] < 255) v = 255 - (((255 - v) * s[i + 3]) / 255 | 0);
    if (v >= LIGHT && cls[i >> 2] === HILITE) v = 255;
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }
  ctx.putImageData(out, 0, 0);
  return c;
}

// Words OCR was unsure of, each read again by itself (cut out, with a margin
// of paper round it): a second reading it is sure of replaces the first.
// `mask`: the pixels painted out of what OCR read.
async function rereadUnsure(worker, source, ocr, px, mask) {
  const pad = 12;
  for (const job of unsureWords(ocr, px, mask)) {
    const w = job.x1 - job.x0 + 1;
    const h = job.y1 - job.y0 + 1;
    const c = document.createElement("canvas");
    c.width = w + 2 * pad;
    c.height = h + 2 * pad;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(source, job.x0, job.y0, w, h, pad, pad, w, h);
    try {
      betterReading(job, (await worker.recognize(c, {}, { blocks: true })).data, pad);
    } catch {
      /* the first reading stands */
    }
  }
}

// Boxes filled in solid with one dark or strong colour, as drawn over words
// to black them out — found before OCR, so they can be painted out of the
// copy it reads: OCR reads a box's edges as letters and misreads the words
// beside it, and the search for pen marks takes its edges for lines struck
// through. Cells about a sixth of a line tall that are all ink of one
// colour, joined into a box at least most of a line tall with no paper in
// it (letters printed in white on a dark band are a heading, not a box).
// Returns { mask (1 for each pixel of a box, in a W*H array), boxes } or
// null when there are none. `px` is classify()'s result.
function solidAreas(px) {
  const { W, H, cls, data } = px;
  const long = Math.max(W, H);
  const s = Math.max(3, Math.round(long / 600));
  const GW = Math.ceil(W / s);
  const GH = Math.ceil(H / s);
  const solid = new Uint8Array(GW * GH);
  for (let gy = 0; gy < GH; gy++) {
    for (let gx = 0; gx < GW; gx++) {
      let n = 0;
      let ink = 0;
      const sum = [0, 0, 0];
      const sq = [0, 0, 0];
      for (let y = gy * s; y < Math.min(H, gy * s + s); y++) {
        for (let x = gx * s; x < Math.min(W, gx * s + s); x++) {
          const i = y * W + x;
          n++;
          if (cls[i] === PAPER) continue;
          ink++;
          const o = 4 * i;
          for (let k = 0; k < 3; k++) {
            sum[k] += data[o + k];
            sq[k] += data[o + k] * data[o + k];
          }
        }
      }
      if (ink < 0.92 * n) continue;
      const m = sum.map((v) => v / ink);
      const sd = Math.sqrt(sq.reduce((acc, v, k) => acc + Math.max(0, v / ink - m[k] * m[k]), 0));
      if (sd <= 40 && 0.299 * m[0] + 0.587 * m[1] + 0.114 * m[2] < LIGHT) solid[gy * GW + gx] = 1;
    }
  }
  const minH = Math.max(10, Math.round(long / 220));
  const minW = Math.max(16, Math.round(long / 130));
  const owner = new Int32Array(GW * GH).fill(-1);
  const boxes = [];
  for (let start = 0; start < solid.length; start++) {
    if (!solid[start] || owner[start] !== -1) continue;
    const id = boxes.length;
    const cells = [start];
    owner[start] = id;
    for (let q = 0; q < cells.length; q++) {
      const cx = cells[q] % GW;
      const cy = (cells[q] / GW) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= GW || ny >= GH) continue;
        const k = ny * GW + nx;
        if (solid[k] && owner[k] === -1) {
          owner[k] = id;
          cells.push(k);
        }
      }
    }
    // Row by row, solid from end to end (boxes on lines one above another
    // may join): no gaps, and no paper in them. (A row with only a few
    // cells, along its edge, isn't one of its rows; nor is one narrower
    // than a box — a stroke of a big letter, as the bar of an "e" with the
    // strokes either side of it.)
    const rows = new Map();
    for (const k of cells) {
      const cx = k % GW;
      const cy = (k / GW) | 0;
      const r = rows.get(cy) || [cx, cx, 0];
      r[0] = Math.min(r[0], cx);
      r[1] = Math.max(r[1], cx);
      r[2]++;
      rows.set(cy, r);
    }
    for (const [cy, [a0, a1, n]] of rows) if (n < 0.5 * (a1 - a0 + 1) || n * s < minW) rows.delete(cy);
    if (!rows.size) {
      boxes.push(null);
      continue;
    }
    let gaps = 0;
    let kept = 0;
    let gx0 = Infinity;
    let gx1 = -1;
    for (const [a0, a1, n] of rows.values()) {
      gaps += a1 - a0 + 1 - n;
      kept += n;
      gx0 = Math.min(gx0, a0);
      gx1 = Math.max(gx1, a1);
    }
    const ys = [...rows.keys()];
    const gy0 = Math.min(...ys);
    const gy1 = Math.max(...ys);
    let ok = gaps <= 0.1 * kept && (gx1 - gx0 + 1) * s >= minW && (gy1 - gy0 + 1) * s >= minH;
    let paper = 0;
    let all = 0;
    const sum = [0, 0, 0];
    if (ok) {
      for (const [cy, [a0, a1]] of rows) {
        for (let y = cy * s; y < Math.min(H, cy * s + s); y++) {
          for (let x = a0 * s; x < Math.min(W, a1 * s + s); x++) {
            const i = y * W + x;
            all++;
            if (cls[i] === PAPER) paper++;
            else for (let k = 0; k < 3; k++) sum[k] += data[4 * i + k];
          }
        }
      }
      ok = all > 0 && paper <= 0.03 * all;
    }
    boxes.push(ok ? {
      x0: gx0 * s, y0: gy0 * s, x1: Math.min(W - 1, (gx1 + 1) * s - 1), y1: Math.min(H - 1, (gy1 + 1) * s - 1),
      rgb: sum.map((v) => v / (all - paper || 1)),
    } : null);
  }
  if (!boxes.some(Boolean)) return null;
  // The box's cells, and its edge (often a shade darker, or a light
  // fringe): from each side of it outward, pixels of its kind — its shade
  // or a tint of its colour for a coloured box, print-dark for a black one
  // (a word printed beside it is a pixel or more of paper away) — and one
  // pixel more.
  const mask = new Uint8Array(W * H);
  const reach = s + 3;
  boxes.forEach((b, id) => {
    if (!b) return;
    const max = Math.max(b.rgb[0], b.rgb[1], b.rgb[2]);
    const chroma = max - Math.min(b.rgb[0], b.rgb[1], b.rgb[2]);
    const ch = b.rgb.indexOf(max);
    const like = chroma >= 40
      ? (i) => {
        const o = 4 * i;
        const m = Math.max(data[o], data[o + 1], data[o + 2]);
        return m - Math.min(data[o], data[o + 1], data[o + 2]) >= 12 && data[o + ch] === m;
      }
      : (i) => cls[i] === DARK;
    const rows = new Map();
    const cols = new Map();
    for (let k = 0; k < owner.length; k++) {
      if (owner[k] !== id) continue;
      const cx = k % GW;
      const cy = (k / GW) | 0;
      for (let y = cy * s; y < Math.min(H, cy * s + s); y++) for (let x = cx * s; x < Math.min(W, cx * s + s); x++) mask[y * W + x] = 1;
      const r = rows.get(cy) || [cx, cx];
      rows.set(cy, [Math.min(r[0], cx), Math.max(r[1], cx)]);
      const c = cols.get(cx) || [cy, cy];
      cols.set(cx, [Math.min(c[0], cy), Math.max(c[1], cy)]);
    }
    const walk = (x, y, dx, dy) => {
      for (let t = 0; t <= reach; t++) {
        if (x < 0 || y < 0 || x >= W || y >= H) return;
        const i = y * W + x;
        const stop = !like(i);
        mask[i] = 1;
        if (stop) return;
        x += dx;
        y += dy;
      }
    };
    for (const [cy, [a0, a1]] of rows) {
      for (let y = cy * s; y < Math.min(H, cy * s + s); y++) {
        walk(a0 * s - 1, y, -1, 0);
        walk(Math.min(W - 1, a1 * s + s), y, 1, 0);
      }
    }
    for (const [cx, [c0, c1]] of cols) {
      for (let x = cx * s; x < Math.min(W, cx * s + s); x++) {
        walk(x, c0 * s - 1, 0, -1);
        walk(x, Math.min(H - 1, c1 * s + s), 0, 1);
      }
    }
  });
  return { mask, boxes: boxes.filter(Boolean) };
}

// A copy of the page with these pixels made paper.
function paintOut(image, mask, paper) {
  const out = new ImageData(new Uint8ClampedArray(image.data), image.width, image.height);
  const d = out.data;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    d[4 * i] = paper[0];
    d[4 * i + 1] = paper[1];
    d[4 * i + 2] = paper[2];
  }
  return out;
}

// Words OCR was unsure of, worth reading again on their own: OCR often reads
// a word right but scores it low, or misreads one left alone beside a box
// painted out; read by itself, a word comes out better. Words in coloured
// ink (handwriting, a signature) and ones far too big for their line aren't
// print and are left. A word's box is taken in to its ink: OCR sometimes
// stretches it over what's left of a box painted out beside it. `mask`: the
// pixels painted out. Returns at most `max`, the likeliest first:
// [{ raw (OCR's word, to correct), x0, y0, x1, y1 (the part of the page to
// read, in pixels), box (the word's), xh }].
function unsureWords(ocr, px, mask = null, max = 40) {
  const { W, H, cls } = px;
  const out = [];
  for (const line of ocrLines(ocr)) {
    // A dot leader is read as nonsense however often it is read; nor does
    // it make the rest of its line (a contents page's) read badly.
    const leaders = new Set(line.words.filter((w) => w.conf < 50 && leaderStart(px, w, line) != null));
    const rest = line.words.filter((w) => !leaders.has(w));
    const lineConf = rest.length ? rest.reduce((s, w) => s + w.conf, 0) / rest.length : line.conf;
    for (const w of rest) {
      // (Brackets alone are likely a list's "(f)" misread.)
      if (w.conf >= 50 || !w.raw || !/[\p{L}\p{N}]|\(.*\)/u.test(w.text)) continue;
      if (w.y1 - w.y0 > 1.6 * line.rh) continue;
      let pen = 0;
      let dark = 0;
      const box = { x0: Infinity, y0: Infinity, x1: -1, y1: -1 };
      for (let y = Math.max(0, w.y0); y <= Math.min(H - 1, w.y1); y++) {
        for (let x = Math.max(0, w.x0); x <= Math.min(W - 1, w.x1); x++) {
          const i = y * W + x;
          const c = cls[i];
          if ((c !== PEN && c !== DARK) || (mask && mask[i])) continue;
          if (c === PEN) pen++;
          else dark++;
          box.x0 = Math.min(box.x0, x);
          box.x1 = Math.max(box.x1, x);
          box.y0 = Math.min(box.y0, y);
          box.y1 = Math.max(box.y1, y);
        }
      }
      if (!dark || pen > dark) continue;
      const wd = box.x1 - box.x0;
      if (wd < 0.4 * line.xh || wd > 25 * line.xh) continue;
      const padX = Math.round(0.25 * line.xh);
      const padY = Math.round(0.5 * line.xh);
      out.push({
        raw: w.raw, line: lineConf, conf: w.conf, xh: line.xh, box,
        x0: Math.max(0, box.x0 - padX), y0: Math.max(0, box.y0 - padY),
        x1: Math.min(W - 1, box.x1 + padX), y1: Math.min(H - 1, box.y1 + padY),
      });
    }
  }
  out.sort((a, b) => b.line - a.line || a.conf - b.conf);
  return out.slice(0, max);
}

// Take a word's second reading (`ocr`, of the part of the page unsureWords()
// gave, drawn `pad` pixels in from the edge of its own image) when it is
// sure of itself and in the same place. Returns whether it was taken.
function betterReading(job, ocr, pad = 0) {
  const ox = job.x0 - pad;
  const oy = job.y0 - pad;
  const { box, xh } = job;
  const words = ocrLines(ocr).flatMap((l) => l.words).map((w) => ({ ...w, x0: w.x0 + ox, x1: w.x1 + ox, y0: w.y0 + oy, y1: w.y1 + oy }))
    .filter((w) => {
      const mid = (w.x0 + w.x1) / 2;
      return mid >= box.x0 - 0.2 * xh && mid <= box.x1 + 0.2 * xh &&
        overlap(w.y0, w.y1, box.y0, box.y1) >= 0.5 * Math.min(w.y1 - w.y0 + 1, box.y1 - box.y0 + 1);
    })
    .sort((a, b) => a.x0 - b.x0);
  if (!words.length || words.some((w) => w.conf < 60)) return false;
  const span = Math.min(box.x1, words[words.length - 1].x1) - Math.max(box.x0, words[0].x0);
  if (span < 0.6 * (box.x1 - box.x0)) return false;
  job.raw.text = words.map((w) => w.text).join(" ");
  job.raw.confidence = Math.min(...words.map((w) => w.conf));
  job.raw.bbox = {
    x0: Math.min(...words.map((w) => w.x0)), y0: Math.min(...words.map((w) => w.y0)),
    x1: Math.max(...words.map((w) => w.x1)), y1: Math.max(...words.map((w) => w.y1)),
  };
  return true;
}

// Read a scanned page. `scan` is inspectScan()'s result for the page as it
// was read, `ocr` the OCR engine's result to use (from the cleaned copy when
// marks were painted out); `scale` is pixels per page unit; `origin` the
// page's bottom-left corner in page units. Returns
//   items:    text items like pdf-markup.js's (with `stem`: how thick the
//             word's strokes are, for styleScanItems)
//   marks:    readScanMarks()'s counts, when some word was marked by hand
//   family:   "serif" | "sans" | null (too little text to tell)
//   pictures: [{ x0, y0, x1, y1 (page units), canvas, opaque, noted (has
//             handwriting flagged in it) }]
//   art:      { rules, vrules } — lines ruled across the page, as
//             pdf-markup.js's art
export function readScanPage(scan, ocr, { scale, origin = [0, 0], image, solid = null }) {
  const { px } = scan;
  const lines = ocrLines(ocr);
  const face = typeface(px, lines);
  if (face.family) for (const l of lines) l.em = emOf(l.words, l.baseAt, REACHES[face.family]);

  const parts = nonText(scan, lines, solid);
  keepInPictures(parts, lines);
  const lineNo = new Map(lines.map((l, k) => [l, k]));
  // Pictures of pen strokes (handwriting, a signature), not a drawing or a
  // box filled in: the words OCR made of them may be flagged as handwriting.
  const penPictures = parts.pictures.filter((p) => !p.drawing && p.pen > 0.5 * p.n && p.box < 0.5 * p.n && !(p.even && p.fill >= 0.5));
  const read = readScanMarks(scan, lines, scale, {
    skip: (w) => parts.dropped.has(w),
    hand: (w) => penPictures.some((p) => overlap(p.x0, p.x1, w.x0, w.x1) * overlap(p.y0, p.y1, w.y0, w.y1) >=
      0.5 * (w.x1 - w.x0 + 1) * (w.y1 - w.y0 + 1)),
    shown: (b) => parts.pictures.some((p) => overlap(p.x0, p.x1, b.x0, b.x1) * overlap(p.y0, p.y1, b.y0, b.y1) >=
      0.5 * (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1)),
    extra: (w, line) => parts.leaders.has(w)
      ? { stem: null, row: lineNo.get(line), leaderAt: parts.leaders.get(w) }
      : { stem: face.stems.get(w) ?? null, row: lineNo.get(line) },
  });
  const [ox, oy] = origin;
  const H = px.H;
  const dotEm = DOT_EM[face.family] || 0.27;
  const items = [];
  for (const it of (read && read.items) || []) {
    // A dot leader: the word OCR read before it (if any), then dots as far.
    if (it.leaderAt != null) {
      const from = it.leaderAt / scale;
      const cut = it.str.search(/[.…·]{2}/);
      const head = from - it.x > 0.3 * it.size && cut > 0 ? it.str.slice(0, cut) : "";
      it.str = head + ".".repeat(Math.max(3, Math.round((it.x + it.width - from) / (dotEm * it.size))));
      delete it.leaderAt;
    }
    // OCR reads a bracket as a brace now and then: "{a)" is "(a)".
    if (it.str && /[{}]/.test(it.str)) it.str = it.str.replace(/\{([a-z\d]{1,4})[)}]/gi, "($1)").replace(/\(([a-z\d]{1,4})\}/gi, "($1)");
    if (it.under && !it.struck) it.uline = true; // underlined in print
    if (it.color && !it.struck && !it.comment) it.ink = hexOf(it.color);
    it.x += ox;
    it.y += oy;
    items.push(it);
  }

  // Fill-in lines and blacked-out words, in the text of their line.
  const sizeOf = (line) => {
    const it = items.find((t) => t.row === lineNo.get(line));
    return it ? it.size : (line.em || 2 * line.xh) / scale;
  };
  for (const b of parts.inline) {
    const size = sizeOf(b.line);
    const width = (b.x1 - b.x0) / scale;
    const em = b.kind === "bar" ? BLOCK_EM : UNDERSCORE_EM[face.family] || 0.5;
    const n = Math.max(1, Math.round(width / (em * size)));
    items.push({
      str: (b.kind === "bar" ? BLOCK : "_").repeat(n),
      x: ox + b.x0 / scale,
      y: oy + (H - b.line.baseAt((b.x0 + b.x1) / 2)) / scale,
      width,
      size,
      fontName: "",
      color: null,
      ink: b.kind === "bar" ? b.color : null,
      scan: true,
      stem: null,
      row: lineNo.get(b.line),
      spaceBefore: false,
    });
  }

  const toPage = (r) => ({
    x0: ox + r.x0 / scale, x1: ox + (r.x1 + 1) / scale,
    y0: oy + (H - r.y1 - 1) / scale, y1: oy + (H - r.y0) / scale,
  });
  const pictures = image ? cropPictures(image, px, parts) : [];
  // A picture with handwriting flagged in it (for Markdown, which has no
  // pictures) needs no other mark there.
  const noted = (p) => ((read && read.noteBoxes) || []).some((b) =>
    overlap(p.x0, p.x1, b.x0, b.x1) * overlap(p.y0, p.y1, b.y0, b.y1) >= 0.5 * (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1));
  return {
    items,
    marks: read && read.marked ? read : null,
    family: face.family,
    contrast: face.contrast,
    pictures: pictures.map((p) => ({ ...toPage(p), canvas: p.canvas, opaque: p.opaque, plain: p.plain, noted: noted(p) })),
    art: {
      rules: parts.rules.map((r) => ({ x0: ox + r.x0 / scale, x1: ox + r.x1 / scale, y: oy + (H - r.y) / scale, thick: Math.max(0.25, r.thick / scale), color: r.color })),
      vrules: parts.vrules.map((r) => ({ x: ox + r.x / scale, y0: oy + (H - r.y1) / scale, y1: oy + (H - r.y0) / scale, thick: Math.max(0.25, r.thick / scale), color: r.color })),
    },
  };
}

// The letters a letter is read as when a line through it was painted out
// for OCR — its bar gone with the line, or a stroke of it ("e" read as "c"
// or "o", "s" as "o" or "a"): read -> what it may be.
const PAINTED_OUT = { o: "esac", c: "eos", e: "cso", a: "sne", n: "a", i: "lt", d: "b" };

// Words struck through, misread where the line through them was painted
// out, mended from the document's own words: a word found little or not at
// all elsewhere in it (OCR misreads a word now and then there too) becomes
// the commonest one there, twenty times as common or more, that differs
// from it only by such letters (at most one in a short word, three in five
// in a longer one).
function mendStruck(pages) {
  const counts = new Map();
  for (const p of pages) {
    for (const it of p.rich || []) {
      if (it.struck || it.comment || !it.str) continue;
      for (const w of it.str.toLowerCase().match(/\p{L}{2,}/gu) || []) counts.set(w, (counts.get(w) || 0) + 1);
    }
  }
  const byLength = new Map();
  for (const w of counts.keys()) {
    if (!byLength.has(w.length)) byLength.set(w.length, []);
    byLength.get(w.length).push(w);
  }
  for (const p of pages) {
    for (const it of p.scanItems || []) {
      if (!it.struck || !it.str) continue;
      const m = /^([^\p{L}]*)(\p{L}{2,})((?:['’]s)?[^\p{L}]*)$/u.exec(it.str);
      if (!m) continue;
      const word = m[2].toLowerCase();
      const seen = counts.get(word) || 0;
      const most = word.length <= 3 ? 1 : Math.floor(0.6 * word.length);
      let best = null;
      for (const cand of byLength.get(word.length) || []) {
        let diff = 0;
        for (let i = 0; i < word.length && diff >= 0; i++) {
          if (word[i] !== cand[i]) diff = (PAINTED_OUT[word[i]] || "").includes(cand[i]) ? diff + 1 : -1;
        }
        if (diff > 0 && diff <= most && (!best || counts.get(cand) > counts.get(best))) best = cand;
      }
      if (!best || counts.get(best) < 20 * seen) continue;
      const orig = m[2];
      const cased = orig.length > 1 && orig === orig.toUpperCase() ? best.toUpperCase()
        : orig[0] === orig[0].toUpperCase() ? best[0].toUpperCase() + best.slice(1) : best;
      it.str = m[1] + cased + m[3];
    }
  }
}

// Once every page is read: which words are bold, and the font each piece of
// text is set in. A word is bold when its strokes are clearly thicker than
// the document's usual (or, on a page with plenty of text, the page's), or a
// little thicker next to a bold word or in a line that is bold all through.
// Each page's text takes its typeface, or the one most of the document's
// pages have. (First, words struck through are mended: mendStruck().)
// Returns the fonts used: Map of id -> { name, widths }, to add to the
// document's.
export function styleScanItems(pages) {
  mendStruck(pages);
  const all = [];
  const votes = { serif: 0, sans: 0 };
  for (const p of pages) {
    const words = (p.scanItems || []).filter((it) => it.stem != null);
    all.push(...words.map((it) => it.stem));
    if (p.scanFamily) votes[p.scanFamily] += words.length;
  }
  const docStem = median(all);
  const docFamily = votes.serif || votes.sans ? (votes.serif >= votes.sans ? "serif" : "sans") : "sans";
  const fonts = new Map();
  const fits = new Map(); // page -> how much to size its text by
  for (const p of pages) {
    const items = p.scanItems || [];
    if (!items.length) continue;
    const family = p.scanFamily || docFamily;
    const stems = items.filter((it) => it.stem != null).map((it) => it.stem);
    const base = stems.length >= 150 ? median(stems) : docStem;
    const rows = new Map();
    for (const it of items) {
      if (it.comment) continue;
      if (!rows.has(it.row)) rows.set(it.row, []);
      rows.get(it.row).push(it);
    }
    for (const row of rows.values()) {
      row.sort((a, b) => a.x - b.x);
      boldRow(row, base);
    }
    for (const it of items) {
      if (it.comment || (it.str && it.str[0] === BLOCK)) continue;
      const id = `scan:${family}${it.bold ? "-bold" : ""}`;
      it.fontName = id;
      if (!fonts.has(id)) fonts.set(id, { name: FONT_NAMES[id.slice(5)], widths: {} });
    }
    fits.set(p, widthFit(items, family));
  }

  // The size that sets each word as wide as it is on the scan. Read from how
  // tall its letters stand, it comes out a little large (the ink spreads on
  // a scan), and a line set larger than it was breaks in two in Word.
  const known = [...fits.values()].filter((v) => v != null);
  const docFit = known.length ? median(known) : 1;
  for (const [p, fit] of fits) {
    const k = clamp(fit ?? docFit, 0.85, 1.1);
    if (Math.abs(k - 1) < 0.01) continue;
    for (const it of p.scanItems) {
      it.size *= k;
      // A blacked-out box stays as wide as it was.
      if (it.str && it.str[0] === BLOCK) it.str = BLOCK.repeat(Math.max(1, Math.round(it.width / (BLOCK_EM * it.size))));
    }
  }
  return fonts;
}

const FONT_NAMES = {
  serif: "TimesNewRomanPSMT", "serif-bold": "TimesNewRomanPS-BoldMT",
  sans: "ArialMT", "sans-bold": "Arial-BoldMT",
};
const FAMILY_NAMES = { serif: "Times New Roman", sans: "Arial" };
// The room either side of a word's ink, as a share of the size (the first
// letter's and the last's side bearings, about).
const BEARINGS = { serif: 0.045, sans: 0.09 };

// How much larger (or smaller) a page's text would need to be, in the font
// it is set in, for its words to be as wide as on the scan: the median over
// its plainer words (letters only, OCR sure of them), or null with too few.
function widthFit(items, family) {
  const ratios = [];
  for (const it of items) {
    if (it.comment || it.struck || it.stem == null || !(it.width > 0) || !(it.size > 0)) continue;
    if (!/^[A-Za-z]{3,}$/.test(it.str || "")) continue;
    const widths = letterWidths(FAMILY_NAMES[family], !!it.bold);
    if (!widths) return null;
    let em = 0;
    for (const ch of it.str) em += widths[ch] || 500;
    em = em / 1000 - BEARINGS[family];
    if (em > 0) ratios.push(it.width / (it.size * em));
  }
  return ratios.length >= 20 ? median(ratios) : null;
}

// Bold words in one line of a page (its items left to right).
function boldRow(row, base) {
  if (!(base > 0)) return;
  const r = row.map((it) => (it.stem != null ? it.stem / base : null));
  const known = r.filter((v) => v != null);
  const allBold = known.length >= 2 && median(known) >= 1.25;
  row.forEach((it, k) => {
    const v = r[k];
    if (v == null) return;
    if (allBold) it.bold = v >= 1.1;
    else if (v >= 1.38) it.bold = true;
  });
  if (!allBold) {
    // A little thicker, beside a bold word: bold too.
    row.forEach((it, k) => {
      const v = r[k];
      if (it.bold || v == null || v < 1.22) return;
      if ((row[k - 1] && row[k - 1].bold) || (row[k + 1] && row[k + 1].bold)) it.bold = true;
    });
  }
  // Too short to measure ("a", "&", a number): as the words around it.
  row.forEach((it, k) => {
    if (r[k] != null) return;
    const before = row[k - 1];
    const after = row[k + 1];
    it.bold = !!((before || after) && (!before || before.bold) && (!after || after.bold));
  });
}

// --- Typeface ----------------------------------------------------------------
// The thickness of each word's upright strokes (its stems), as a share of
// its x-height, and the typeface: a serif face's thin strokes are much
// thinner than its stems, a sans face's hardly so. Measured in "ink": how
// dark each pixel is, so a stroke two and a half pixels wide counts as 2.5.
function typeface(px, lines) {
  const { W, H, data, paperLum } = px;
  const inkLum = darkLevel(px);
  const span = Math.max(40, paperLum - inkLum);
  const dark = (i) => {
    const o = 4 * i;
    const d = (paperLum - (0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2])) / span;
    return d <= 0 ? 0 : d >= 1 ? 1 : d;
  };
  const stems = new Map();
  const thick = [];
  const thin = [];
  for (const line of lines) {
    const xh = line.xh;
    if (!(xh >= 5)) continue;
    for (const w of line.words) {
      if (w.conf < 60 || w.x1 - w.x0 < 0.5 * xh) continue;
      const hm = [];
      const vm = [];
      // Across the middle of the x-height: the stems.
      for (let k = 2; k <= 7; k++) {
        let run = 0;
        let mass = 0;
        for (let x = w.x0; x <= w.x1 + 1; x++) {
          const y = Math.round(line.baseAt(x) - ((k + 0.5) * xh) / 10);
          const d = x <= w.x1 && y >= 0 && y < H ? dark(y * W + x) : 0;
          if (d > 0.25) {
            run++;
            mass += d;
          } else {
            if (run && run <= 0.6 * xh) hm.push(mass / xh);
            run = 0;
            mass = 0;
          }
        }
      }
      // Down through the x-height: the strokes across (and serifs).
      for (let x = w.x0; x <= w.x1; x++) {
        const base = Math.round(line.baseAt(x));
        let run = 0;
        let mass = 0;
        for (let y = Math.round(base - 1.05 * xh); y <= base + 2; y++) {
          const d = y >= 0 && y < H && y <= base + 1 ? dark(y * W + x) : 0;
          if (d > 0.25) {
            run++;
            mass += d;
          } else {
            if (run && run <= 0.35 * xh) vm.push(mass / xh);
            run = 0;
            mass = 0;
          }
        }
      }
      if (hm.length >= 3) stems.set(w, median(hm));
      if (w.conf >= 75) {
        for (const v of hm) thick.push(v);
        for (const v of vm) thin.push(v);
      }
    }
  }
  const contrast = thick.length >= 200 && thin.length >= 200 ? median(thick) / median(thin) : null;
  const family = contrast == null ? null : contrast >= 1.42 ? "serif" : "sans";
  return { family, contrast, stems };
}

// How dark the print is: the luminance most print pixels are darker than.
function darkLevel(px) {
  const { data, cls } = px;
  const hist = new Uint32Array(256);
  let n = 0;
  for (let i = 0; i < cls.length; i += 3) {
    if (cls[i] !== DARK) continue;
    const o = 4 * i;
    hist[Math.round(0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2])]++;
    n++;
  }
  if (!n) return 0;
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= 0.3 * n) return v;
  }
  return 0;
}

// --- What isn't text -----------------------------------------------------------
// The page's ink that OCR didn't read as text, nor the marks found on it:
// pictures, fill-in lines and blacked-out words in lines of text (inline),
// lines across the page (rules, vrules), and the words that are part of a
// picture (dropped: OCR's reading of a signature, or the labels on a plan).
// Ink is pooled into cells about a third of an x-height across; cells
// touching (or a cell apart) are one part.
function nonText(scan, lines, solid) {
  const { px } = scan;
  const mask = solid ? solid.mask : null;
  const { W, H, cls } = px;
  const xh = median(lines.map((l) => l.xh)) || Math.max(6, Math.round(H / 160));
  const rh = median(lines.map((l) => l.rh)) || 2.2 * xh;

  // Text: words read with confidence, or fairly so in a line read well. A
  // word much taller than the text around it isn't one unless read very
  // well (a big title is).
  const text = new Set();
  for (const line of lines) {
    for (const w of line.words) {
      const h = w.y1 - w.y0;
      if (h > 2.5 * rh && w.conf < 85) continue;
      if (w.conf >= 55 || (w.conf >= 30 && line.conf >= 70 && h <= 1.6 * line.rh)) text.add(w);
    }
  }
  // Words a mark crosses or scribbles over are read as marked text.
  for (const line of lines) {
    for (const w of line.words) {
      if (text.has(w)) continue;
      if (scan.strikes.some((s) => s.x0 <= w.x1 && s.x1 >= w.x0 && s.ys[clamp(((w.x0 + w.x1) >> 1) - s.x0, 0, s.ys.length - 1)] >= w.y0 - 2 &&
          s.ys[clamp(((w.x0 + w.x1) >> 1) - s.x0, 0, s.ys.length - 1)] <= w.y1 + 2) ||
          scan.blobs.some((b) => b.kind === "scribble" && b.x0 <= w.x1 && b.x1 >= w.x0 && b.y0 <= w.y1 && b.y1 >= w.y0)) {
        text.add(w);
      }
    }
  }

  // Specks of dust OCR read as a line of its own ("1 a" in a page's top
  // margin): a letter or figure or three, each word lower than an x-height
  // and with far less ink than its letters would have (under half of the
  // page's own text, letter for letter). A line like that isn't text —
  // unless it reads as a page number, which may be printed small and faint.
  const specks = [];
  const inkIn = (w) => {
    let n = 0;
    for (let y = Math.max(0, w.y0); y <= Math.min(H - 1, w.y1); y++) {
      for (let x = Math.max(0, w.x0); x <= Math.min(W - 1, w.x1); x++) {
        const c = cls[y * W + x];
        if (c === DARK || c === PEN) n++;
      }
    }
    return n;
  };
  const letters = (w) => (w.text.match(/[\p{L}\p{N}]/gu) || []).length;
  const perLetter = [];
  for (const line of lines) {
    const ws = line.words.filter((w) => text.has(w));
    if (ws.reduce((sum, w) => sum + letters(w), 0) < 6) continue;
    for (const w of ws) if (letters(w) >= 2) perLetter.push(inkIn(w) / letters(w));
  }
  const typical = perLetter.length >= 10 ? median(perLetter) : 0;
  for (const line of typical ? lines : []) {
    const ws = line.words.filter((w) => letters(w) && (text.has(w) || w.conf >= 30)); // (the rest are left out below)
    if (!ws.length || ws.reduce((sum, w) => sum + letters(w), 0) > 3) continue;
    if (!ws.every((w) => w.y1 - w.y0 < 1.05 * xh && inkIn(w) < 0.5 * typical * letters(w))) continue;
    if (/^[-–—(\s]*(\d{1,3}|[ivxlc]{1,6})[-–—)\s]*$/i.test(line.words.map((w) => w.text).join(" "))) continue;
    for (const w of line.words) {
      text.delete(w);
      specks.push(w);
    }
  }
  // And such specks on a line of real text, well apart from its words ("pa"
  // in the margin beside a heading): read with low confidence and with a
  // fifth of the ink their letters would have, or a tall mark as faint ("/",
  // the edge of a punched hole).
  for (const line of typical ? lines : []) {
    const ws = line.words.filter((w) => !specks.includes(w) && (text.has(w) || w.conf >= 30));
    const faint = (w) => (letters(w)
      ? w.conf < 50 && inkIn(w) < 0.2 * typical * letters(w)
      : w.y1 - w.y0 >= 0.8 * xh && inkIn(w) < 0.2 * typical);
    const marks = ws.filter(faint);
    const rest = ws.filter((w) => !marks.includes(w));
    if (!marks.length || !rest.some((w) => letters(w) >= 2)) continue;
    for (const w of marks) {
      const gap = Math.min(...rest.map((r) => Math.max(r.x0 - w.x1, w.x0 - r.x1)));
      if (gap < 3 * xh) continue;
      text.delete(w);
      specks.push(w);
    }
  }

  // Dot leaders, as on a contents page ("Rent ........ 4"): OCR reads a row
  // of dots as a long word of nonsense, or runs it on from the word before.
  // They are text (a row of dots, as wide), not a picture.
  // (OCR may read one row of dots twice, as two words over each other: the
  // second is dropped.)
  const leaders = new Map(); // word -> where its dots start (x, in pixels)
  const twice = [];
  for (const line of lines) {
    let end = -1;
    for (const w of line.words) {
      if (w.conf >= 60) continue;
      const at = leaderStart(px, w, line);
      if (at == null) continue;
      text.add(w);
      if (at < end) {
        twice.push(w);
        continue;
      }
      leaders.set(w, at);
      end = w.x1;
    }
  }

  // Pixels explained: text's print (and highlighter behind it), the lines
  // through and under words, and the marks read as scribbles and circles.
  const explained = new Uint8Array(W * H);
  const fillBox = (x0, y0, x1, y1, test) => {
    for (let y = Math.max(0, y0); y <= Math.min(H - 1, y1); y++) {
      for (let x = Math.max(0, x0); x <= Math.min(W - 1, x1); x++) {
        const i = y * W + x;
        if (test(cls[i])) explained[i] = 1;
      }
    }
  };
  const pad = Math.max(1, Math.round(0.15 * xh));
  const hx = Math.round(0.5 * xh);
  const hy = Math.round(0.45 * xh);
  for (const w of text) {
    fillBox(w.x0 - pad, w.y0 - pad, w.x1 + pad, w.y1 + pad, (c) => c === DARK || c === PEN);
    fillBox(w.x0 - hx, w.y0 - hy, w.x1 + hx, w.y1 + hy, (c) => c === HILITE);
  }
  const inked = (x, y) => y >= 0 && y < H && (cls[y * W + x] === DARK || cls[y * W + x] === PEN);
  for (const s of [...scan.strikes, ...scan.unders]) {
    const reach = Math.ceil(s.thick) + 3;
    const struck = scan.strikes.includes(s);
    // Across a column: the line's band, and for a line struck through, the
    // ink running straight on from it (a line drawn twice, or thicker).
    const across = (x, y) => {
      let lo = Math.max(0, y - reach);
      let hi = Math.min(H - 1, y + reach);
      if (struck) {
        const most = Math.round(0.5 * xh);
        while (lo > y - most && inked(x, lo - 1)) lo--;
        while (hi < y + most && inked(x, hi + 1)) hi++;
      }
      for (let yy = lo; yy <= hi; yy++) explained[yy * W + x] = 1;
    };
    for (let i = 0; i < s.ys.length; i++) across(s.x0 + i, s.ys[i]);
    // A line struck through words may run on past them (through a dot
    // leader): the rest of it is the same line, followed while it goes on.
    const follow = (x, y, dx) => {
      const gap = Math.max(3, Math.round(0.4 * xh));
      for (let miss = 0; x >= 0 && x < W && miss <= gap; x += dx) {
        let hit = -1;
        for (let d = 0; d <= reach && hit < 0; d++) {
          for (const yy of d ? [y - d, y + d] : [y]) {
            if (inked(x, yy)) {
              hit = yy;
              break;
            }
          }
        }
        if (hit < 0) {
          miss++;
          continue;
        }
        miss = 0;
        if (Math.abs(hit - y) <= 1) y = hit;
        across(x, y);
      }
    };
    if (s.ys.length && struck) {
      follow(s.x0 - 1, s.ys[0], -1);
      follow(s.x0 + s.ys.length, s.ys[s.ys.length - 1], 1);
    }
  }
  for (const b of scan.blobs) {
    if (b.kind === "scribble" || b.kind === "ring") for (const i of b.pixels) explained[i] = 1;
  }
  const out = { pictures: [], inline: [], rules: [], vrules: [], dropped: new Set([...twice, ...specks]), text, explained, xh, leaders };

  // Drawings (a plan, a chart), whole: their words go with them.
  const claimed = new Uint8Array(W * H);
  for (const d of drawingAreas(px, lines, text, explained, mask, rh, xh)) {
    for (const w of d.takes) {
      text.delete(w);
      out.dropped.add(w);
    }
    for (let y = d.y0; y <= d.y1; y++) claimed.fill(1, y * W + d.x0, y * W + d.x1 + 1);
    out.pictures.push(d);
  }

  for (const bar of lineBars(px, lines, text, explained, mask, out.dropped)) {
    out.inline.push(bar);
    for (const w of bar.words) {
      text.delete(w);
      out.dropped.add(w);
    }
  }
  trimBesideBars(out.inline, text, out.dropped);
  // Ink the colour of a coloured box (found before OCR, or in a line) is
  // what's left of one: its edge, never a line ruled or a fill-in line.
  const hues = [
    ...(solid ? solid.boxes.map((b) => b.rgb) : []),
    ...out.inline.map((b) => [0, 2, 4].map((k) => parseInt(b.color.slice(k, k + 2), 16))),
  ].filter((c) => Math.max(...c) - Math.min(...c) >= 40).map((c) => hueOf(...c));
  const boxColoured = (c) => Math.max(...c) - Math.min(...c) >= 25 &&
    hues.some((v) => Math.min(Math.abs(hueOf(...c) - v), 360 - Math.abs(hueOf(...c) - v)) <= 25);

  // Cells with ink nothing explains.
  const size = Math.max(2, Math.round(xh / 3));
  const GW = Math.ceil(W / size);
  const GH = Math.ceil(H / size);
  const count = new Uint16Array(GW * GH);
  for (let y = 0; y < H; y++) {
    const row = ((y / size) | 0) * GW;
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (cls[i] !== PAPER && !explained[i] && !claimed[i]) count[row + ((x / size) | 0)]++;
    }
  }
  const minCell = Math.max(1, Math.round(0.08 * size * size));
  const seen = new Uint8Array(GW * GH);
  const comps = [];
  for (let start = 0; start < count.length; start++) {
    if (seen[start] || count[start] < minCell) continue;
    const cells = [start];
    seen[start] = 1;
    for (let q = 0; q < cells.length; q++) {
      const cx = cells[q] % GW;
      const cy = (cells[q] / GW) | 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= GW || ny >= GH) continue;
          const k = ny * GW + nx;
          if (!seen[k] && count[k] >= minCell) {
            seen[k] = 1;
            cells.push(k);
          }
        }
      }
    }
    comps.push(partOf(px, explained, cells, size, GW, mask));
  }

  // Words OCR wasn't sure of, but whose ink is all there is of a part: print
  // (OCR's confidence can be low for words read right), not a picture.
  const unsure = [];
  for (const line of lines) {
    for (const w of line.words) {
      if (text.has(w) || w.conf < 10 || !/[\p{L}\p{N}()]/u.test(w.text)) continue;
      const h = w.y1 - w.y0;
      if (h > 1.4 * rh || h < 0.4 * xh) continue;
      unsure.push(w);
    }
  }
  const isPrint = (c) => {
    const words = unsure.filter((w) => overlap(w.x0, w.x1, c.x0, c.x1) > 0 && overlap(w.y0, w.y1, c.y0, c.y1) > 0);
    if (!words.length || coveredBy(px, explained, c, words, pad) < 0.85 * c.n) return null;
    // Coloured ink is a pen's: handwriting (read as such by readScanMarks).
    if (c.pen > 0.5 * c.n) return null;
    return words;
  };

  const edge = (c) => (c.x0 <= 2 && c.x1 - c.x0 < 0.06 * W) || (c.x1 >= W - 3 && c.x1 - c.x0 < 0.06 * W) ||
    (c.y0 <= 2 && c.y1 - c.y0 < 0.06 * H) || (c.y1 >= H - 3 && c.y1 - c.y0 < 0.06 * H);
  const figures = [];
  const long = Math.max(2.5 * rh, 40);
  for (const c of comps) {
    const w = c.x1 - c.x0 + 1;
    const h = c.y1 - c.y0 + 1;
    const print = isPrint(c);
    if (print) {
      for (const word of print) text.add(word);
      continue;
    }
    if (c.n < Math.max(12, 0.4 * xh * xh) || (w < 0.7 * xh && h < 0.7 * xh)) continue; // a speck
    if (edge(c)) continue; // the scanner's edge, or a punched hole
    // What's left of a box beside one taken into a line (its edge).
    if ((c.box >= 0.5 * c.n || boxColoured(c.rgb)) && Math.min(w, h) < 0.8 * xh) continue;
    // Highlighter (or a light box shading words) is never a picture: the
    // words on it are marked highlighted.
    if (c.hilite >= 0.6 * c.n && 0.299 * c.rgb[0] + 0.587 * c.rgb[1] + 0.114 * c.rgb[2] >= LIGHT) continue;
    // A line straight across or down the page.
    if (w >= long && h <= Math.max(0.5 * xh, 4) + 0.012 * w && c.n >= 0.6 * w) {
      out.rules.push({ x0: c.x0, x1: c.x1, y: (c.y0 + c.y1) / 2, thick: Math.max(1, c.n / w), color: c.rgb });
      continue;
    }
    if (h >= long && w <= Math.max(0.5 * xh, 4) + 0.012 * h && c.n >= 0.6 * h) {
      out.vrules.push({ x: (c.x0 + c.x1) / 2, y0: c.y0, y1: c.y1, thick: Math.max(1, c.n / h), color: c.rgb });
      continue;
    }
    figures.push(c);
  }

  // A fill-in line: a rule along a line of text, clear of its words (and of
  // the boxes in it).
  const bars = out.inline.filter((b) => b.kind === "bar");
  out.rules = out.rules.filter((r) => {
    if (r.thick > Math.max(0.35 * xh, 3)) return true;
    if (bars.some((b) => r.x0 <= b.x1 + b.line.xh && r.x1 >= b.x0 - b.line.xh &&
        Math.abs(r.y - b.line.baseAt((b.x0 + b.x1) / 2)) <= 1.5 * b.line.xh)) return false;
    for (const line of lines) {
      const base = line.baseAt((r.x0 + r.x1) / 2);
      if (r.y < base - 0.35 * line.xh || r.y > base + 0.7 * line.xh) continue;
      const words = line.words.filter((w) => text.has(w));
      if (!words.length) continue;
      const covered = words.reduce((s, w) => s + overlap(w.x0, w.x1, r.x0, r.x1), 0);
      if (covered > 0.3 * (r.x1 - r.x0)) continue;
      // Beside the line's words, not a whole line away from them.
      const near = words.some((w) => Math.abs(w.x1 - r.x0) <= 6 * line.xh || Math.abs(r.x1 - w.x0) <= 6 * line.xh);
      if (!near) continue;
      out.inline.push({ kind: "blank", line, x0: r.x0, x1: r.x1 });
      return false;
    }
    return true;
  });

  // Pieces of one picture (a signature's strokes, a drawing's parts) close
  // together are one.
  const gap = 0.8 * xh;
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < figures.length && !merged; i++) {
      for (let j = i + 1; j < figures.length; j++) {
        const a = figures[i];
        const b = figures[j];
        if (b.x0 - a.x1 > gap || a.x0 - b.x1 > gap || b.y0 - a.y1 > gap || a.y0 - b.y1 > gap) continue;
        figures[i] = joinParts(a, b);
        figures.splice(j, 1);
        merged = true;
        break;
      }
    }
  }

  // What's left beside a drawing (a stretch of its lines too far from the
  // rest to be found with it) goes with it.
  const drawings = out.pictures.filter((p) => p.drawing);
  for (let k = 0; k < figures.length; k++) {
    const f = figures[k];
    const d = drawings.find((p) => f.x0 - p.x1 <= gap && p.x0 - f.x1 <= gap && f.y0 - p.y1 <= gap && p.y0 - f.y1 <= gap);
    if (!d) continue;
    for (const line of lines) {
      for (const w of line.words) {
        if (text.has(w) || overlap(w.x0, w.x1, f.x0, f.x1) * overlap(w.y0, w.y1, f.y0, f.y1) < 0.6 * (w.x1 - w.x0 + 1) * (w.y1 - w.y0 + 1)) continue;
        d.takes.push(w);
        out.dropped.add(w);
      }
    }
    Object.assign(d, { x0: Math.min(d.x0, f.x0), y0: Math.min(d.y0, f.y0), x1: Math.max(d.x1, f.x1), y1: Math.max(d.y1, f.y1), n: d.n + f.n });
    figures.splice(k, 1);
    k = -1; // the drawing grew: look again
  }

  for (const f of figures) {
    const fw = f.x1 - f.x0 + 1;
    const fh = f.y1 - f.y0 + 1;
    // A stretch of a faint line, broken off the rest (too short to be
    // taken for a line): not a picture.
    const thin = Math.min(fw, fh);
    if (thin <= Math.max(0.3 * xh, 4) && Math.max(fw, fh) >= 4 * thin && f.n >= 0.6 * Math.max(fw, fh)) continue;
    const area = fw * fh;
    // A drawing (a plan, a chart) takes the words written on it; a sparse
    // one (lines around text, as a table's) only the words OCR couldn't
    // read.
    const drawing = area >= 12 * rh * rh && f.n >= 0.08 * area;
    const inside = [];
    for (const line of lines) {
      for (const w of line.words) {
        const o = overlap(w.x0, w.x1, f.x0, f.x1) * overlap(w.y0, w.y1, f.y0, f.y1);
        if (o >= 0.6 * (w.x1 - w.x0 + 1) * (w.y1 - w.y0 + 1)) inside.push(w);
      }
    }
    const takes = inside.filter((w) => drawing || !text.has(w));
    // Lines ruled around words read well (a table's grid, a box around a
    // paragraph) are lines, not a picture.
    if (!drawing && inside.length - takes.length >= 3) {
      const frame = straightLines(px, explained, f, rh);
      if (frame.share >= 0.6) {
        out.rules.push(...frame.rules);
        out.vrules.push(...frame.vrules);
        continue;
      }
    }
    for (const w of takes) out.dropped.add(w);
    out.pictures.push({ ...f, takes });
  }
  // Pictures that meet, one under or beside the other along most of its
  // length (a plan and its title block), are one.
  const meet = Math.max(2, Math.round(0.5 * xh));
  for (let a = 0; a < out.pictures.length; a++) {
    for (let b = a + 1; b < out.pictures.length; b++) {
      const P = out.pictures[a];
      const Q = out.pictures[b];
      if (Math.max(P.x0 - Q.x1, Q.x0 - P.x1, P.y0 - Q.y1, Q.y0 - P.y1) > meet) continue;
      const under = overlap(P.x0, P.x1, Q.x0, Q.x1) >= 0.8 * Math.min(P.x1 - P.x0, Q.x1 - Q.x0) + 1;
      const beside = overlap(P.y0, P.y1, Q.y0, Q.y1) >= 0.8 * Math.min(P.y1 - P.y0, Q.y1 - Q.y0) + 1;
      if (!under && !beside) continue;
      out.pictures[a] = joinPictures(P, Q);
      out.pictures.splice(b, 1);
      b = a; // it grew: look again
    }
  }
  // Words OCR could hardly read are left out — but not a list's bullet.
  for (const line of lines) {
    line.words.forEach((w, i) => {
      if (!text.has(w) && !out.dropped.has(w) && w.conf < 30 && !(i === 0 && bulletAt(line, 0))) out.dropped.add(w);
    });
  }
  return out;
}

// Where a word's dot leader starts (x, in pixels), or null if it has none:
// from the last of its letters (ink standing up from the baseline) to its
// end, a row of specks along the baseline — dots, or dashes — at least three
// x-heights long, with a speck every two x-heights or so. A word run on into
// a leader is one only when OCR read dots after its letters.
function leaderStart(px, w, line) {
  const { W, H, cls } = px;
  const xh = line.xh;
  if (w.x1 - w.x0 < 3 * xh) return null;
  const base = line.baseAt((w.x0 + w.x1) / 2);
  const top = Math.round(base - 0.5 * xh);
  const y0 = Math.max(0, Math.round(base - 1.6 * xh));
  const y1 = Math.min(H - 1, Math.round(base + 0.6 * xh));
  // (From the end of the word before: OCR may begin this one in its last letter.)
  const prev = line.words[line.words.indexOf(w) - 1];
  const x0 = Math.max(0, w.x0, prev ? prev.x1 + 1 : 0);
  const n = Math.min(W - 1, w.x1) - x0 + 1;
  if (n < 3 * xh) return null;
  const tall = new Uint8Array(n);
  const low = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    for (let y = y0; y <= y1; y++) {
      const c = cls[y * W + x0 + k];
      if (c !== DARK && c !== PEN) continue;
      if (y < top) tall[k] = 1;
      else low[k] = 1;
    }
  }
  // The leader: back from the end, up to ink a letter's stroke wide that
  // stands up from the baseline (a speck of dust may).
  let s = n;
  let run = 0;
  for (let k = n - 1; k >= 0; k--) {
    if (!tall[k]) {
      run = 0;
      s = k;
    } else if (++run >= Math.max(2, Math.round(0.15 * xh))) break;
  }
  const len = n - s;
  if (len < 3 * xh) return null;
  // Ink before the dots is a word's letters, unless it is the last of the
  // word before's, run on past its box.
  const room = prev && w.x0 - prev.x1 <= 0.3 * xh ? 0.5 : 0.15;
  if (s > room * xh && !/[.…·]{2}/.test(w.text)) return null;
  let specks = 0;
  let widest = 0;
  for (let k = s; k < n; ) {
    if (!low[k]) {
      k++;
      continue;
    }
    let e = k;
    while (e + 1 < n && low[e + 1]) e++;
    specks++;
    widest = Math.max(widest, e - k + 1);
    k = e + 1;
  }
  if (specks < 5 || specks < len / (2 * xh) || widest > Math.max(0.8 * xh, 0.25 * len)) return null;
  return x0 + s;
}

// Drawings — a plan, a chart, a diagram: a large stretch of the page with
// plenty of ink that isn't text, and few words OCR read well in it (what it
// reads there is labels, and lines taken for letters). Each is kept whole,
// as one picture, with the words in it. Ink is counted in cells a line
// tall; cells with ink nothing explains, or with a word OCR couldn't read,
// touching (or a cell apart) make one stretch. Text in a grid of lines (a
// table) reads well, and is left to be read as such; so is a line of text
// that runs on out of the drawing.
function drawingAreas(px, lines, text, explained, mask, rh, xh) {
  const { W, H, cls } = px;
  const g = Math.max(8, Math.round(rh));
  const GW = Math.ceil(W / g);
  const GH = Math.ceil(H / g);
  const ink = new Uint16Array(GW * GH);
  for (let y = 0; y < H; y += 2) {
    const row = ((y / g) | 0) * GW;
    for (let x = 0; x < W; x += 2) {
      const i = y * W + x;
      if (cls[i] !== PAPER && cls[i] !== HILITE && !explained[i] && !(mask && mask[i])) ink[row + ((x / g) | 0)]++;
    }
  }
  const draw = new Uint8Array(GW * GH);
  const min = Math.max(3, (0.02 * g * g) / 4);
  for (let k = 0; k < draw.length; k++) if (ink[k] >= min) draw[k] = 1;
  const words = lines.flatMap((l) => l.words.map((w) => ({ w, l })));
  for (const { w } of words) {
    if (text.has(w)) continue;
    for (let cy = (w.y0 / g) | 0; cy <= Math.min(GH - 1, (w.y1 / g) | 0); cy++) {
      for (let cx = (w.x0 / g) | 0; cx <= Math.min(GW - 1, (w.x1 / g) | 0); cx++) draw[cy * GW + cx] = 1;
    }
  }
  const seen = new Uint8Array(GW * GH);
  const out = [];
  for (let start = 0; start < draw.length; start++) {
    if (!draw[start] || seen[start]) continue;
    const cells = [start];
    seen[start] = 1;
    let cx0 = Infinity;
    let cy0 = Infinity;
    let cx1 = -1;
    let cy1 = -1;
    let n = 0;
    for (let q = 0; q < cells.length; q++) {
      const cx = cells[q] % GW;
      const cy = (cells[q] / GW) | 0;
      cx0 = Math.min(cx0, cx);
      cx1 = Math.max(cx1, cx);
      cy0 = Math.min(cy0, cy);
      cy1 = Math.max(cy1, cy);
      n += ink[cells[q]] * 4;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= GW || ny >= GH) continue;
          const k = ny * GW + nx;
          if (draw[k] && !seen[k]) {
            seen[k] = 1;
            cells.push(k);
          }
        }
      }
    }
    if (cells.length < 30) continue;
    const box = { x0: cx0 * g, y0: cy0 * g, x1: Math.min(W - 1, (cx1 + 1) * g - 1), y1: Math.min(H - 1, (cy1 + 1) * g - 1) };
    const bw = box.x1 - box.x0 + 1;
    const bh = box.y1 - box.y0 + 1;
    if (bw * bh < 40 * rh * rh || Math.min(bw, bh) < 3 * rh) continue;
    // The scanner's edge, or its shadow down a side of the page.
    if ((box.x0 <= g || box.x1 >= W - 1 - g || box.y0 <= g || box.y1 >= H - 1 - g) && Math.min(bw / W, bh / H) < 0.06) continue;
    const inside = words.filter(({ w }) => {
      const mx = (w.x0 + w.x1) / 2;
      const my = (w.y0 + w.y1) / 2;
      return mx >= box.x0 && mx <= box.x1 && my >= box.y0 && my <= box.y1;
    });
    const good = inside.filter(({ w }) => text.has(w) && w.conf >= 80 && /\p{L}{3}/u.test(w.text));
    if (inside.length >= 3 && good.length >= 0.4 * inside.length) continue;
    // A line of text that runs on out of the drawing stays text.
    const runsOut = (l) => {
      const out = l.words.filter((w) => (w.x0 + w.x1) / 2 < box.x0 || (w.x0 + w.x1) / 2 > box.x1).length;
      return l.conf >= 70 && out >= 0.5 * l.words.length;
    };
    const takes = inside.filter(({ w, l }) => !(text.has(w) && runsOut(l))).map(({ w }) => w);
    // Its edge: the ink, to the pixel.
    out.push({ ...tighten(px, box, explained, takes), takes, drawing: true });
  }
  // Parts of one drawing whose edges meet (a plan with a stretch too faint
  // to join them) are one.
  for (let i = 0; i < out.length; i++) {
    for (let j = i + 1; j < out.length; j++) {
      const a = out[i];
      const b = out[j];
      if (Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1) > 0.5 * rh || Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1) > 0.5 * rh) continue;
      out[i] = {
        x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1),
        n: a.n + b.n, takes: [...a.takes, ...b.takes], drawing: true,
      };
      out.splice(j, 1);
      j = i;
    }
  }
  return out;
}

// A box shrunk to the ink in it: not counting highlighter, or what's
// explained (text read in it that runs on out of it), but counting the words
// it takes.
function tighten(px, box, explained, takes) {
  const { W, cls } = px;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -1;
  let y1 = -1;
  let n = 0;
  for (let y = box.y0; y <= box.y1; y++) {
    for (let x = box.x0; x <= box.x1; x++) {
      const i = y * W + x;
      if (cls[i] === PAPER || cls[i] === HILITE || explained[i]) continue;
      n++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  for (const w of takes) {
    x0 = Math.min(x0, Math.max(box.x0, w.x0));
    y0 = Math.min(y0, Math.max(box.y0, w.y0));
    x1 = Math.max(x1, Math.min(box.x1, w.x1));
    y1 = Math.max(y1, Math.min(box.y1, w.y1));
  }
  return x1 < 0 ? { ...box, n: 0 } : { x0, y0, x1, y1, n };
}

// One part's pixels: where it is, how many, how full its box is, its
// colour, and whether it is all one colour (a box filled in).
function partOf(px, explained, cells, size, GW, mask) {
  const { W, H, cls, data } = px;
  let n = 0;
  let box = 0;
  let hilite = 0;
  let pen = 0;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let r = 0;
  let g = 0;
  let b = 0;
  let r2 = 0;
  let g2 = 0;
  let b2 = 0;
  for (const k of cells) {
    const cx = (k % GW) * size;
    const cy = ((k / GW) | 0) * size;
    for (let y = cy; y < Math.min(H, cy + size); y++) {
      for (let x = cx; x < Math.min(W, cx + size); x++) {
        const i = y * W + x;
        if (cls[i] === PAPER || explained[i]) continue;
        n++;
        if (mask && mask[i]) box++;
        if (cls[i] === HILITE) hilite++;
        else if (cls[i] === PEN) pen++;
        const o = 4 * i;
        r += data[o];
        g += data[o + 1];
        b += data[o + 2];
        r2 += data[o] * data[o];
        g2 += data[o + 1] * data[o + 1];
        b2 += data[o + 2] * data[o + 2];
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  const m = n || 1;
  const sd = Math.sqrt(Math.max(0, r2 / m - (r / m) ** 2) + Math.max(0, g2 / m - (g / m) ** 2) + Math.max(0, b2 / m - (b / m) ** 2));
  return {
    x0, y0, x1, y1, n, box, hilite, pen, cells,
    fill: n / ((x1 - x0 + 1) * (y1 - y0 + 1)),
    rgb: [Math.round(r / m), Math.round(g / m), Math.round(b / m)],
    even: sd <= 40,
  };
}

function joinParts(a, b) {
  const x0 = Math.min(a.x0, b.x0);
  const y0 = Math.min(a.y0, b.y0);
  const x1 = Math.max(a.x1, b.x1);
  const y1 = Math.max(a.y1, b.y1);
  const n = a.n + b.n;
  return {
    x0, y0, x1, y1, n, box: a.box + b.box, hilite: a.hilite + b.hilite, pen: a.pen + b.pen, cells: a.cells.concat(b.cells),
    fill: n / ((x1 - x0 + 1) * (y1 - y0 + 1)),
    rgb: a.rgb.map((v, k) => Math.round((v * a.n + b.rgb[k] * b.n) / (n || 1))),
    even: a.even && b.even,
  };
}

// Two pictures as one.
function joinPictures(a, b) {
  const j = joinParts({ box: 0, hilite: 0, pen: 0, cells: [], rgb: [0, 0, 0], ...a }, { box: 0, hilite: 0, pen: 0, cells: [], rgb: [0, 0, 0], ...b });
  return { ...a, ...j, takes: [...(a.takes || []), ...(b.takes || [])], drawing: !!(a.drawing || b.drawing) };
}

// The straight lines in a part, across and down, and the share of its ink
// they make up. Runs may skip a pixel (a scan's lines are rarely whole).
function straightLines(px, explained, f, rh) {
  const { W, cls, data } = px;
  const min = Math.max(2 * rh, 30);
  const ink = (i) => cls[i] !== PAPER && cls[i] !== HILITE && !explained[i];
  const colorAt = (i) => [data[4 * i], data[4 * i + 1], data[4 * i + 2]];
  let on = 0;
  const runs = (outer0, outer1, inner0, inner1, at) => {
    const pieces = [];
    for (let a = outer0; a <= outer1; a++) {
      let start = -1;
      let missed = 0;
      for (let b = inner0; b <= inner1 + 2; b++) {
        if (b <= inner1 && ink(at(a, b))) {
          if (start < 0) start = b;
          missed = 0;
        } else if (start >= 0 && (++missed > 1 || b > inner1)) {
          const end = b - missed;
          if (end - start + 1 >= min) {
            pieces.push({ a, b0: start, b1: end, color: colorAt(at(a, (start + end) >> 1)) });
            on += end - start + 1;
          }
          start = -1;
          missed = 0;
        }
      }
    }
    // Pieces on rows (or columns) next to each other, side by side, are one
    // line: as thick as the rows it spans.
    const groups = [];
    for (const p of pieces) {
      const g = groups.find((g) => g.a1 >= p.a - 1 && overlap(g.b0, g.b1, p.b0, p.b1) >= 0.5 * Math.min(g.b1 - g.b0, p.b1 - p.b0));
      if (g) {
        g.a1 = p.a;
        g.b0 = Math.min(g.b0, p.b0);
        g.b1 = Math.max(g.b1, p.b1);
      } else groups.push({ a0: p.a, a1: p.a, b0: p.b0, b1: p.b1, color: p.color });
    }
    return groups;
  };
  const rules = runs(f.y0, f.y1, f.x0, f.x1, (y, x) => y * W + x)
    .map((g) => ({ x0: g.b0, x1: g.b1, y: (g.a0 + g.a1) / 2, thick: g.a1 - g.a0 + 1, color: g.color }));
  const vrules = runs(f.x0, f.x1, f.y0, f.y1, (x, y) => y * W + x)
    .map((g) => ({ x: (g.a0 + g.a1) / 2, y0: g.b0, y1: g.b1, thick: g.a1 - g.a0 + 1, color: g.color }));
  // (A pixel where lines cross counts twice; near enough.)
  return { rules, vrules, share: on / (f.n || 1) };
}

// How many of a part's pixels lie in these words' boxes.
function coveredBy(px, explained, c, words, pad) {
  const { W, H, cls } = px;
  let n = 0;
  for (const w of words) {
    for (let y = Math.max(c.y0, w.y0 - pad); y <= Math.min(c.y1, w.y1 + pad, H - 1); y++) {
      for (let x = Math.max(c.x0, w.x0 - pad); x <= Math.min(c.x1, w.x1 + pad, W - 1); x++) {
        const i = y * W + x;
        if (cls[i] !== PAPER && !explained[i]) n++;
      }
    }
  }
  return n;
}

// Boxes filled in solid inside lines of text (a word blacked out, or
// covered with a coloured box): where the band of a line, from its baseline
// up to its x-height, is filled for a while with ink of one colour that
// isn't print. The box's pixels are then explained.
function lineBars(px, lines, text, explained, mask, dropped) {
  const { W, H, cls } = px;
  const bars = [];
  for (const line of lines) {
    // (A line in a drawing is its labels, kept with it.)
    if (!line.words.length || line.words.filter((w) => dropped.has(w)).length >= 0.5 * line.words.length) continue;
    const xh = line.xh;
    const top = (x) => Math.round(line.baseAt(x) - 0.9 * xh);
    // 1: the band is filled with ink here; 2: with a box found before OCR.
    // (Words OCR read in a box, from its edges, don't count: print never
    // fills a line's band for long, and a highlighted word's letters make
    // it more than one colour.)
    const filled = new Uint8Array(W);
    for (let x = 0; x < W; x++) {
      const base = Math.round(line.baseAt(x));
      let ink = 0;
      let box = 0;
      let all = 0;
      for (let y = top(x); y <= base; y++) {
        if (y < 0 || y >= H) continue;
        all++;
        const i = y * W + x;
        if (cls[i] !== PAPER) ink++;
        if (mask && mask[i]) box++;
      }
      filled[x] = all < 3 ? 0 : box >= 0.85 * all ? 2 : ink >= 0.85 * all ? 1 : 0;
    }
    const finish = (x0, x1) => {
      if (x1 - x0 + 1 < 1.5 * xh) return;
      let boxed = 0;
      for (let x = x0; x <= x1; x++) if (filled[x] === 2) boxed++;
      // In the line: beside one of its words, not a picture beside the
      // text — unless it is a box found before OCR. (A word OCR was unsure
      // of counts: "of" before a box often is.)
      const beside = boxed >= 0.8 * (x1 - x0 + 1) || line.words.some((w) =>
        (text.has(w) || (w.conf >= 30 && /[\p{L}\p{N}]/u.test(w.text))) &&
        ((w.x1 <= x0 + xh && x0 - w.x1 <= 3 * xh) || (w.x0 >= x1 - xh && w.x0 - x1 <= 3 * xh)));
      // Found already, from a line OCR split in two either side of it.
      const found = bars.some((b) => overlap(b.x0, b.x1, x0, x1) >= 0.5 * (x1 - x0 + 1) &&
        Math.abs(b.line.baseAt((b.x0 + b.x1) / 2) - line.baseAt((x0 + x1) / 2)) <= 0.5 * xh);
      if (!beside || found) return;
      const bar = barAt(px, line, x0, x1, lines, explained, mask);
      if (bar) bars.push(bar);
    };
    // Runs of filled columns; a gap a little narrower than an x-height (a
    // box's colour broken by what shows through it) is bridged.
    let start = -1;
    let last = -1;
    for (let x = 0; x < W; x++) {
      if (!filled[x]) continue;
      if (start >= 0 && x - last - 1 > 0.6 * xh) {
        finish(start, last);
        start = -1;
      }
      if (start < 0) start = x;
      last = x;
    }
    if (start >= 0) finish(start, last);
  }
  return bars;
}

// What OCR made of a box's edge beside the box: a quote mark or a stroke
// stuck to the word next to it ("‘payable"), or standing alone ("|", or a
// letter or digit it guessed). Taken off the word, or out.
function trimBesideBars(inline, text, dropped) {
  for (const b of inline) {
    if (b.kind !== "bar") continue;
    const xh = b.line.xh;
    for (const w of b.line.words) {
      if (dropped.has(w)) continue;
      const after = w.x0 >= b.x1 - xh && w.x0 - b.x1 <= 0.8 * xh;
      const before = w.x1 <= b.x0 + xh && b.x0 - w.x1 <= 0.8 * xh;
      if (!after && !before) continue;
      let t = w.text;
      if (after) t = t.replace(/^[‘’“”'"|_~`;:.,]+/u, "");
      if (before) t = t.replace(/[‘“|_~`]+$/u, "");
      if (!/[\p{L}\p{N}]/u.test(t) || (t.length === 1 && w.conf < 80 && !/^[aAI]$/.test(t))) {
        dropped.add(w);
        text.delete(w);
      } else w.text = t;
    }
  }
}

// The box filling a line's band from x0 to x1, if it is one: most of it one
// colour, and no word OCR read well in it (a word highlighted is still a
// word; a box drawn over words often lets them show through faintly, and OCR
// makes little of them). Its pixels are explained, up and down from the band
// while they are its colour, and a few pixels around for its edge (often
// drawn a shade darker); what OCR read in it is returned, to be left out.
function barAt(px, line, x0, x1, lines, explained, mask) {
  const { W, H, cls, data } = px;
  const xh = line.xh;
  for (const w of line.words) {
    if (w.conf >= 70 && /[\p{L}\p{N}]{2}/u.test(w.text) && overlap(w.x0, w.x1, x0, x1) >= 0.5 * (w.x1 - w.x0 + 1)) return null;
  }
  const samples = [];
  for (let x = x0; x <= x1; x += 2) {
    const base = Math.round(line.baseAt(x));
    for (let y = Math.round(base - 0.9 * xh); y <= base; y += 2) {
      if (y < 0 || y >= H) continue;
      const o = 4 * (y * W + x);
      samples.push([data[o], data[o + 1], data[o + 2]]);
    }
  }
  if (!samples.length) return null;
  const mid = [0, 1, 2].map((k) => median(samples.map((c) => c[k])));
  const dist = (c) => Math.abs(c[0] - mid[0]) + Math.abs(c[1] - mid[1]) + Math.abs(c[2] - mid[2]);
  const close = samples.filter((c) => dist(c) <= 70);
  if (close.length < 0.7 * samples.length) return null;
  const mean = [0, 1, 2].map((k) => close.reduce((sum, c) => sum + c[k], 0) / close.length);
  // As light as a highlighter's: a highlighted space, not a box.
  if (0.299 * mean[0] + 0.587 * mean[1] + 0.114 * mean[2] >= LIGHT) return null;

  const near = (i) => {
    const o = 4 * i;
    return cls[i] !== PAPER && Math.abs(data[o] - mean[0]) + Math.abs(data[o + 1] - mean[1]) + Math.abs(data[o + 2] - mean[2]) <= 90;
  };
  const up = Math.round(0.9 * xh);
  const down = Math.round(0.8 * xh);
  const ys = [];
  for (let x = x0; x <= x1; x++) {
    const base = Math.round(line.baseAt(x));
    const t = Math.round(base - 0.9 * xh);
    let ya = t;
    while (ya > Math.max(0, t - up) && near((ya - 1) * W + x)) ya--;
    let yb = base;
    while (yb < Math.min(H - 1, base + down) && near((yb + 1) * W + x)) yb++;
    ys.push([ya - 3, yb + 3]);
  }
  const span = (x) => ys[clamp(x - x0, 0, ys.length - 1)];
  const bx0 = Math.max(0, x0 - 3);
  const bx1 = Math.min(W - 1, x1 + 3);
  for (let x = bx0; x <= bx1; x++) {
    const [ya, yb] = span(x);
    for (let y = Math.max(0, ya); y <= Math.min(H - 1, yb); y++) {
      const i = y * W + x;
      if (cls[i] !== PAPER) explained[i] = 1;
    }
    // The box as found before OCR, edge and all, within the line.
    if (mask) {
      const base = Math.round(line.baseAt(x));
      for (let y = Math.max(0, Math.round(base - 1.9 * xh)); y <= Math.min(H - 1, Math.round(base + 0.9 * xh)); y++) {
        if (mask[y * W + x]) explained[y * W + x] = 1;
      }
    }
  }
  const words = [];
  for (const l of lines) {
    for (const w of l.words) {
      if (w.conf >= 85 || w.x1 < bx0 || w.x0 > bx1) continue;
      let inside = 0;
      for (let x = Math.max(bx0, w.x0); x <= Math.min(bx1, w.x1); x++) {
        const [ya, yb] = span(x);
        inside += overlap(w.y0, w.y1, ya, yb);
      }
      if (inside >= 0.5 * (w.x1 - w.x0 + 1) * (w.y1 - w.y0 + 1)) words.push(w);
    }
  }
  return { kind: "bar", line, x0, x1, color: hexOf(mean), words };
}

// --- Pictures -----------------------------------------------------------------
// A line OCR read all of inside a picture (a plan's labels, its title
// block) stays in the picture as it is there, rather than as text beside
// it as well; and so does a box filled in or a fill-in line there (a plan's
// columns), and a mark with no letter or figure in it read on or just by
// a picture's edge (its frame, read as "|"): its words are dropped, and the
// picture keeps their ink.
function keepInPictures(parts, lines) {
  if (!parts.pictures.length) return;
  const share = (p, b) => overlap(p.x0, p.x1, b.x0, b.x1) * overlap(p.y0, p.y1, b.y0, b.y1) / ((b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1));
  const within = (p, b) => share(p, b) >= 0.8;
  const take = (p, boxes) => {
    p.takes = [...(p.takes || []), ...boxes];
  };
  const drop = (p, words) => {
    for (const w of words) {
      parts.dropped.add(w);
      parts.text.delete(w);
      parts.leaders.delete(w);
    }
    take(p, words);
  };
  for (const line of lines) {
    const words = line.words.filter((w) => !parts.dropped.has(w));
    if (!words.length) continue;
    const b = {
      x0: Math.min(...words.map((w) => w.x0)), y0: Math.min(...words.map((w) => w.y0)),
      x1: Math.max(...words.map((w) => w.x1)), y1: Math.max(...words.map((w) => w.y1)),
    };
    const p = parts.pictures.find((q) => within(q, b));
    if (p) {
      drop(p, words);
      continue;
    }
    const pad = Math.round(parts.xh || 8);
    for (const w of words) {
      if (/[\p{L}\p{N}]/u.test(w.text)) continue;
      const q = parts.pictures.find((q) => share({ x0: q.x0 - pad, y0: q.y0 - pad, x1: q.x1 + pad, y1: q.y1 + pad }, w) >= 0.3);
      if (q) drop(q, [w]);
    }
  }
  parts.inline = parts.inline.filter((bar) => {
    const base = bar.line.baseAt((bar.x0 + bar.x1) / 2);
    const b = { x0: bar.x0, x1: bar.x1, y0: Math.round(base - 1.2 * bar.line.xh), y1: Math.round(base + 0.3 * bar.line.xh) };
    const p = parts.pictures.find((q) => within(q, b));
    if (!p) return true;
    take(p, [{ ...b, y0: Math.round(base - 1.6 * bar.line.xh), y1: Math.round(base + 0.6 * bar.line.xh) }]);
    return false;
  });
}

// Each picture, cut out of the page: its ink as it is, paper made clear (or
// white, for a picture that fills its box, such as a photo or a plan), and
// print read as text left out, so the words aren't there twice.
function cropPictures(image, px, parts) {
  const { W, cls } = px;
  const out = [];
  for (const p of parts.pictures) {
    const x0 = Math.max(0, p.x0 - 1);
    const y0 = Math.max(0, p.y0 - 1);
    const x1 = Math.min(W - 1, p.x1 + 1);
    const y1 = Math.min(px.H - 1, p.y1 + 1);
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    const opaque = p.n >= 0.3 * w * h;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    const crop = ctx.createImageData(w, h);
    const d = crop.data;
    const takes = new Set(p.takes);
    // Print the picture took in stays; other print read as text goes.
    const keep = new Uint8Array(w * h);
    for (const word of takes) {
      for (let y = Math.max(y0, word.y0 - 2); y <= Math.min(y1, word.y1 + 2); y++) {
        for (let x = Math.max(x0, word.x0 - 2); x <= Math.min(x1, word.x1 + 2); x++) keep[(y - y0) * w + (x - x0)] = 1;
      }
    }
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = y * W + x;
        const o = 4 * i;
        const j = 4 * ((y - y0) * w + (x - x0));
        const c = cls[i];
        const paper = c === PAPER || (parts.explained[i] && !keep[(y - y0) * w + (x - x0)] && (c === DARK || c === PEN));
        if (paper) {
          d[j] = d[j + 1] = d[j + 2] = 255;
          d[j + 3] = opaque ? 255 : 0;
        } else {
          d[j] = image.data[o];
          d[j + 1] = image.data[o + 1];
          d[j + 2] = image.data[o + 2];
          d[j + 3] = 255;
        }
      }
    }
    ctx.putImageData(crop, 0, 0);
    // (plain: a box filled in one colour, a redaction, with nothing in it.)
    out.push({ x0, y0, x1, y1, canvas, opaque, plain: !!p.even && p.fill >= 0.9 });
  }
  return out;
}

// --- Helpers -----------------------------------------------------------------
function hexOf(c) {
  if (!c) return null;
  const rgb = typeof c === "string" ? c.split(",").map(Number) : c;
  return rgb.map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join("").toUpperCase();
}

function overlap(a0, a1, b0, b1) {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0) + 1);
}

function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[s.length >> 1];
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
