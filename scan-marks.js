// Read what someone marked by hand on a scanned page: pen lines through
// words, words scribbled out, highlighter, circles and underlines in pen,
// and handwritten notes. It works from the page image and the OCR engine's
// word boxes, entirely on this device.
//
// A pen line through words makes OCR run them together ("grew-steedily-"),
// so marks are found first, painted out of a copy of the page, and the clean
// copy is read again. The marks are then applied to the words they cover.
//
// What it can't do: read handwriting (notes are flagged, at the place they
// were written, for a person to check), or tell a black pen mark from
// black print — except a line through words and a word scribbled out.

export const PAPER = 0;
export const DARK = 1; // black or grey ink and print
export const PEN = 2; // coloured ink and print
export const HILITE = 3; // highlighter (light, bright colour)

// First look at a page: `image` is its ImageData, `ocr` the OCR engine's
// result (with word boxes). Returns
//   found:   whether the page has marks
//   cleaned: a copy of the page with the marks painted out, to read again
//            (null when nothing needed painting out)
//   px:      the page's pixels, sorted into paper, print, pen and highlighter
// and what was found, for readScanMarks(). opts.px: classify(image) when
// already done; opts.ignore: pixels (1 in a W*H array) to leave out of the
// search, as boxes filled in solid are (scan-page.js solidAreas()).
export function inspectScan(image, ocr, opts = {}) {
  const lines = ocrLines(ocr);
  const px = opts.px || classify(image);
  if (!lines.length) {
    return { found: false, cleaned: null, px, cls: px.cls, strikes: [], unders: [], blobs: [], rules: [], xh: 0 };
  }
  // Pixels left out of the search (boxes filled in solid, painted out of
  // what OCR read): as paper. `seen` is the page as searched.
  const seen = opts.ignore ? masked(px, opts.ignore) : px;
  const xh = median(lines.map((l) => l.xh));

  const strikes = [];
  const unders = [];
  for (const line of lines) {
    if (handwritten(seen, line)) continue; // OCR's reading of a handwritten note
    for (const path of pathsIn(seen, line, -0.95, -0.15, Math.max(2.5 * line.xh, 12))) {
      const s = strokeOf(seen, line, path, true);
      if (s) strikes.push(s);
    }
    for (const path of pathsIn(seen, line, 0.18, 0.65, Math.max(1.5 * line.xh, 10))) {
      const u = strokeOf(seen, line, path, false);
      if (u && !isBorder(u, line)) unders.push(u);
    }
  }
  for (const u of unders) if (u.color && printedUnder(seen, u)) u.color = null;

  // Pen marks: scribbles and circles are told apart one by one; the rest
  // (handwriting, ticks, arrows) are pooled with marks near them first, as
  // handwriting is many separate strokes.
  const { blobs, explained } = penBlobs(seen, lines, [...strikes, ...unders], xh);
  for (const b of blobs) b.kind = kindOf(b, lines, seen, xh);
  const rules = blobs.filter((b) => b.kind === "rule");
  const kept = [
    ...blobs.filter((b) => b.kind === "scribble" || b.kind === "ring"),
    ...pool(blobs.filter((b) => b.kind === "other"), xh).filter((b) => {
      b.kind = b.fill >= 0.35 && (b.x1 - b.x0) * (b.y1 - b.y0) >= 9 * xh * xh ? "graphic" : "note";
      return b.kind === "note";
    }),
  ];

  let highlighted = 0;
  for (const line of lines) for (const w of line.words) if (hiliteShare(seen, w) >= 0.4) highlighted++;

  const penUnders = unders.filter((u) => u.color);
  const found = strikes.length > 0 || kept.length > 0 || highlighted > 0 || penUnders.length > 0;
  let cleaned = null;
  let cls = seen.cls;
  if (strikes.length || kept.length || penUnders.length) {
    cleaned = new ImageData(new Uint8ClampedArray(image.data), image.width, image.height);
    cls = new Uint8Array(seen.cls);
    const out = cleaned.data;
    const paint = (i) => {
      out[i * 4] = seen.paper[0];
      out[i * 4 + 1] = seen.paper[1];
      out[i * 4 + 2] = seen.paper[2];
      cls[i] = PAPER;
    };
    // Ink is see-through: a pen line over print looks as dark as the print.
    // Lifting the ink's colour off a pixel (in the ink's strongest channel)
    // leaves what was under it — paper where it crossed paper, print where
    // it crossed print — so the letters under a pen mark stay whole.
    const lift = (i, ink) => {
      if (cls[i] !== PEN && cls[i] !== HILITE && !tinted(seen, i, ink)) return;
      const v = Math.min(1, image.data[i * 4 + ink.ch] / ink.level);
      if (v >= 0.85) return paint(i);
      out[i * 4] = v * seen.paper[0];
      out[i * 4 + 1] = v * seen.paper[1];
      out[i * 4 + 2] = v * seen.paper[2];
      cls[i] = v * seen.paperLum < seen.darkMax ? DARK : PAPER;
    };
    for (const s of [...strikes, ...penUnders]) paintStroke(seen, s, paint, lift);
    // A mark's pixels, and the faint coloured fringe around its strokes. A
    // note's heavy, dark strokes go too, where they aren't on print.
    const { W, H } = seen;
    for (const b of kept) {
      const ink = inkLevel(seen, b.pixels);
      const reach = b.kind === "note" ? 3 : 2;
      for (const i of penReach(seen, b, ink, xh)) {
        const x = i % W;
        const y = (i / W) | 0;
        for (let yy = Math.max(0, y - reach); yy <= Math.min(H - 1, y + reach); yy++) {
          for (let xx = Math.max(0, x - reach); xx <= Math.min(W - 1, x + reach); xx++) {
            const k = yy * W + xx;
            if (b.kind === "note" && cls[k] === DARK && !explained[k]) paint(k);
            else lift(k, ink);
          }
        }
      }
    }
  }
  return { found, cleaned, px, cls, strikes, unders, blobs: kept, rules, xh };
}

// Second step: the words as finally read (from the cleaned copy when there
// was one: `lines` is ocrLines() of that reading), with the marks applied.
// Returns text items shaped like pdf-markup.js's, in page units (`scale`
// image pixels per unit, y up), or null when there are no words.
//   items, marked (some word ended up marked), struck, colored, strikeColors,
//   scanHues, marks, notes, noteBoxes (where the notes are, in pixels)
// opts.skip(word): leave the word out (it is part of a picture);
// opts.hand(word): the picture it is part of is pen ink (handwriting, a
// signature), so it may still be flagged as handwriting;
// opts.extra(word, line): more fields for the word's item;
// opts.shown(box): whether a mark there is kept in a picture (its note is
// then for Markdown only).
export function readScanMarks(scan, lines, scale, opts = {}) {
  if (!lines.length) return null;
  const { skip = null, hand = null, extra = null, shown = null } = opts;
  const { px, cls, strikes, unders, blobs, rules } = scan;
  const H = px.H;
  // Body text gets one size, so the paragraph and heading logic sees what a
  // reader sees (OCR's measurements wobble a little from line to line).
  const sized = lines.filter((l) => l.em > 0);
  const med = sized.length ? median(sized.map((l) => l.em)) : 2 * median(lines.map((l) => l.xh));
  const items = [];
  const strikeColors = new Map();
  const scanHues = [];
  let struck = 0;
  let colored = 0;
  let marks = 0;
  let notes = 0;
  const unplaced = blobs.filter((b) => b.kind === "note");
  const print = colouredPrint(px, lines);

  for (const line of lines) {
    // A line OCR could hardly read (a table's borders, say), or one it could
    // not measure, can't be judged a heading by its size.
    const em = !(line.em > 0) || Math.abs(line.em - med) <= 0.1 * med || line.conf < 70 ? med : line.em;
    const size = em / scale;
    const y = (H - line.baseAt((line.x0 + line.x1) / 2)) / scale;
    line.y = y;
    line.size = size;
    let first = true;
    for (let i = 0; i < line.words.length; i++) {
      const w = line.words[i];
      const pictured = !!(skip && skip(w));
      if (pictured && !(hand && hand(w))) continue;
      const st = inkOf(px, cls, w);
      const coloured = st.pen >= 8 && st.pen >= 0.6 * (st.pen + st.dark);
      // Coloured ink OCR could barely read is handwriting: flag it instead
      // (once), unless it's a ruled line OCR took for a letter, or print.
      if (coloured && w.conf < 70 && !print.has(w)) {
        const near = (b) => overlap(w.x0, w.x1, b.x0, b.x1) > 0 && overlap(w.y0, w.y1, b.y0, b.y1) > 0;
        if (!rules.some(near) && !unplaced.some(near)) {
          unplaced.push({ x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1, kind: "note" });
        }
        continue;
      }
      if (pictured) continue;
      const cut = struckBy(w, strikes, blobs);
      let isStruck = !!cut;
      let scribbled = !!cut && cut.kind === "scribble";
      // A word blacked out with dense scribble (OCR can't read it either).
      if (!isStruck && w.conf < 50 && st.dark >= 0.55 * st.area && w.x1 - w.x0 >= 1.5 * line.xh) {
        isStruck = scribbled = true;
      }
      const under = coverage(w, unders) >= 0.7;
      const penUnder = !coloured && coverage(w, unders.filter((u) => u.color)) >= 0.7;
      const ringed = blobs.some((b) => b.kind === "ring" && encloses(b, w));
      const hl = !isStruck && (hiliteShare(px, w) >= 0.4 || ringed || penUnder);
      const color = coloured ? st.color : null;
      const chars = w.text.replace(/\s/g, "").length;
      if (isStruck) {
        struck += chars;
        const key = cut && cut.color;
        if (key) strikeColors.set(key, (strikeColors.get(key) || 0) + chars);
        if (color) scanHues.push(hueOf(color));
      }
      if (color) colored += chars;
      if (hl) marks++;
      const bullet = first && bulletAt(line, i);
      items.push({
        // Under a line, the cleaned-up word reads well; under a scribble,
        // what OCR made of it may be nonsense.
        str: bullet ? "•" : scribbled && w.conf < 40 ? "[scribbled out]" : w.text,
        x: w.x0 / scale,
        y,
        width: (w.x1 - w.x0) / scale,
        size,
        fontName: "",
        color,
        scan: true,
        struck: isStruck,
        dbl: false,
        under,
        annDel: false,
        hl,
        inserted: false,
        comment: false,
        field: false,
        spaceBefore: !first,
        ...(extra ? extra(w, line) : {}),
      });
      first = false;
    }
  }

  // Handwriting and other pen marks become comments where they were made.
  // One kept as it is in a picture is `pictured`: the Word file shows the
  // picture instead, while Markdown, with no pictures, keeps the comment.
  for (const b of unplaced) {
    const at = placeNote(b, lines, scan.xh);
    const big = b.x1 - b.x0 >= 4 * scan.xh || b.y1 - b.y0 >= 2 * scan.xh;
    items.push({
      str: `${big ? "Handwritten note" : "Hand-drawn mark"} — check the original`,
      x: at.x / scale,
      y: at.line ? at.line.y : (H - b.y1) / scale,
      width: 0,
      size: at.line ? at.line.size : med / scale,
      fontName: "",
      color: null,
      comment: true,
      pictured: !!(shown && shown(b)),
      spaceBefore: false,
    });
    notes++;
    marks++;
  }
  marks += blobs.filter((b) => b.kind === "ring").length;
  const marked = struck > 0 || marks > 0;
  return { items, marked, struck, colored, strikeColors, scanHues, marks, notes, noteBoxes: unplaced, fields: 0, unread: 0 };
}

// OCR reads a list's bullet as "¢", "©", "e"… (and seldom with confidence):
// a lone small mark set apart at the start of a line (line.words[i]) is one.
export function bulletAt(line, i) {
  const w = line.words[i];
  const next = line.words[i + 1];
  return BULLET_LIKE.test(w.text) && !!next && next.x0 - w.x1 >= 0.8 * line.xh && w.y1 - w.y0 <= 1.3 * line.xh;
}

const BULLET_LIKE = /^[•·●▪■◦○¢©®°«»*+eo@€]$/;

// --- OCR result -----------------------------------------------------------
// Lines with their words, baseline, row height, and x-height, in pixels.
// (`reach`: how tall letters stand in the typeface, for the font size; see
// emOf.)
export function ocrLines(ocr, reach = REACH) {
  const lines = [];
  for (const block of (ocr && ocr.blocks) || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        const words = (line.words || [])
          .filter((w) => w.text && w.text.trim() && w.bbox)
          .map((w) => ({ text: w.text.trim(), conf: w.confidence || 0, ...w.bbox, raw: w }));
        if (!words.length) continue;
        const b = line.bbox;
        const ra = line.rowAttributes || {};
        const rh = ra.rowHeight || b.y1 - b.y0;
        let xh = rh - (ra.ascenders || 0) - (ra.descenders || 0);
        if (!(xh >= 0.3 * rh && xh <= 0.8 * rh)) xh = 0.5 * rh;
        const bl = line.baseline;
        const baseAt =
          bl && bl.x1 > bl.x0
            ? (x) => bl.y0 + ((bl.y1 - bl.y0) * (x - bl.x0)) / (bl.x1 - bl.x0)
            : () => b.y1 - (ra.descenders || 0);
        const conf = words.reduce((s, w) => s + w.conf, 0) / words.length;
        const em = emOf(words, baseAt, reach);
        lines.push({ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, rh, xh, em, baseAt, conf, words });
      }
    }
  }
  return lines;
}

// The font size of a line, in pixels, from how far its words rise above the
// baseline — knowing from the letters OCR read whether a word reaches the
// ascender line (b, d, h…), the cap height (capitals, digits), or only the
// x-height. `reach` is how high each stands, as a share of the size: some
// typefaces' letters stand taller than others'.
export function emOf(words, baseAt, reach = REACH) {
  const sizes = [];
  for (const w of words) {
    if (w.conf < 50) continue;
    const t = w.text;
    // The word's tallest letter sets the top of its box.
    let r = 0;
    if (CJK_RE.test(t)) r = 0.88;
    else {
      if (/[bdfhkl]/.test(t)) r = reach.asc;
      if (/[A-Z0-9À-ÖØ-Þ]/.test(t)) r = Math.max(r, reach.cap);
      if (/t/.test(t)) r = Math.max(r, reach.t);
      if (/[ij]/.test(t)) r = Math.max(r, reach.i);
      if (/[a-z]/.test(t)) r = Math.max(r, reach.x);
    }
    if (!r) continue;
    // A baseline below the bottom of the word is wrong for it (OCR gets this
    // on table rows, where the row spans cells it could not read).
    const base = baseAt((w.x0 + w.x1) / 2);
    if (base > w.y1 + Math.max(1.5, 0.1 * (w.y1 - w.y0))) continue;
    const h = base - w.y0;
    if (h > 0) sizes.push(h / r);
  }
  return median(sizes);
}

// How high letters stand, as a share of the font size: ascenders (b, d, h…),
// capitals and digits, t, the dot of i and j, and the x-height. REACH is for
// a typeface not known; the others are Times New Roman's, Arial's and
// Courier New's.
export const REACH = { asc: 0.75, cap: 0.7, t: 0.75, i: 0.5, x: 0.5 };
export const REACHES = {
  serif: { asc: 0.694, cap: 0.66, t: 0.563, i: 0.662, x: 0.459 },
  sans: { asc: 0.725, cap: 0.69, t: 0.646, i: 0.725, x: 0.528 },
  mono: { asc: 0.63, cap: 0.58, t: 0.58, i: 0.63, x: 0.43 },
};

const CJK_RE = /[぀-ヿ㐀-鿿가-힯]/;

// --- Pixels -----------------------------------------------------------------
// Sort every pixel into paper, dark ink, coloured ink, or highlighter,
// relative to the paper's own colour (scans are rarely pure white).
// The page's pixels with some set down as paper.
function masked(px, ignore) {
  const cls = new Uint8Array(px.cls);
  for (let i = 0; i < cls.length; i++) if (ignore[i]) cls[i] = PAPER;
  return { ...px, cls };
}

export function classify(image) {
  const { data, width: W, height: H } = image;
  const n = W * H;
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  let count = 0;
  for (let i = 0; i < n; i += 7) {
    const o = i * 4;
    if (data[o] + data[o + 1] + data[o + 2] > 540) {
      hist[0][data[o]]++;
      hist[1][data[o + 1]]++;
      hist[2][data[o + 2]]++;
      count++;
    }
  }
  const paper = count > 100 ? hist.map((h) => histMedian(h, count)) : [255, 255, 255];
  const paperLum = lum(paper[0], paper[1], paper[2]);
  const darkMax = 0.6 * paperLum;
  const cls = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    const max = Math.max(r, g, b);
    const chroma = max - Math.min(r, g, b);
    const l = lum(r, g, b);
    if (chroma >= 45 && l >= 150 && chroma >= 0.3 * max &&
        Math.abs(r - paper[0]) + Math.abs(g - paper[1]) + Math.abs(b - paper[2]) >= 80) cls[i] = HILITE;
    else if (chroma >= 50 && l < 200) cls[i] = PEN;
    else if (l < darkMax) cls[i] = DARK;
  }
  return { W, H, data, cls, paper, paperLum, darkMax };
}

// A mark's pixels plus the coloured ink joined to them. A mark is found away
// from the print, so where a stroke runs into a word's box (a circle
// clipping a letter) that part is missing until it's followed in from here.
function penReach(px, b, ink, xh) {
  const { W, H, cls } = px;
  const pad = Math.ceil(0.5 * xh);
  const x0 = Math.max(0, b.x0 - pad);
  const x1 = Math.min(W - 1, b.x1 + pad);
  const y0 = Math.max(0, b.y0 - pad);
  const y1 = Math.min(H - 1, b.y1 + pad);
  const seen = new Set(b.pixels);
  const queue = [...b.pixels];
  for (let q = 0; q < queue.length; q++) {
    const x = queue[q] % W;
    const y = (queue[q] / W) | 0;
    for (let yy = Math.max(y0, y - 1); yy <= Math.min(y1, y + 1); yy++) {
      for (let xx = Math.max(x0, x - 1); xx <= Math.min(x1, x + 1); xx++) {
        const k = yy * W + xx;
        if (seen.has(k) || (cls[k] !== PEN && !tinted(px, k, ink))) continue;
        seen.add(k);
        queue.push(k);
      }
    }
  }
  return queue;
}

// A faint pixel with the ink's tint: the soft edge of a pen stroke.
function tinted(px, i, ink) {
  const o = i * 4;
  const r = px.data[o];
  const g = px.data[o + 1];
  const b = px.data[o + 2];
  const max = Math.max(r, g, b);
  return px.data[o + ink.ch] === max && max - Math.min(r, g, b) >= 12;
}

// How strong a mark's ink is: its strongest colour channel, and that
// channel's level where the ink is on plain paper (a darker point is ink
// over print).
function inkLevel(px, pixels) {
  const sums = [0, 0, 0];
  for (const i of pixels) for (let c = 0; c < 3; c++) sums[c] += px.data[i * 4 + c];
  const ch = sums.indexOf(Math.max(...sums));
  const values = pixels.map((i) => px.data[i * 4 + ch]).sort((a, b) => a - b);
  return { ch, level: Math.max(40, values[Math.floor(0.3 * (values.length - 1))] || 255) };
}

// A line OCR read from handwriting: mostly coloured ink, barely legible.
function handwritten(px, line) {
  if (line.conf >= 50) return false;
  let dark = 0;
  let pen = 0;
  for (const w of line.words) {
    const ink = inkOf(px, px.cls, w);
    dark += ink.dark;
    pen += ink.pen;
  }
  return pen >= 0.6 * (dark + pen);
}

const isInk = (k) => k === DARK || k === PEN;

// The run of ink straight up and down through (x, y), capped.
function vrun(px, x, y, cap) {
  const { W, H, cls } = px;
  let a = y;
  let b = y;
  while (a > 0 && y - a < cap && isInk(cls[(a - 1) * W + x])) a--;
  while (b < H - 1 && b - y < cap && isInk(cls[(b + 1) * W + x])) b++;
  return [a, b];
}

// --- Lines drawn through or under words ----------------------------------
// The longest unbroken runs of ink that go across the page, moving at most
// one pixel up or down per column, within a band that follows the line's
// baseline (from `top` to `bottom` x-heights below it; negative is above).
// Print can't make such a run: letters have gaps between them. A pen line
// through or under the words can.
function pathsIn(px, line, top, bottom, minLen) {
  const { W, H, cls } = px;
  const t = Math.round(top * line.xh);
  const R = Math.round(bottom * line.xh) - t + 1;
  if (R < 2) return [];
  const x0 = clamp(Math.floor(line.x0 - line.xh), 0, W - 1);
  const x1 = clamp(Math.ceil(line.x1 + line.xh), 0, W - 1);
  const C = x1 - x0 + 1;
  const len = new Uint16Array(C * R);
  const back = new Int8Array(C * R);
  const cont = new Uint8Array(C * R);
  const y0 = new Int32Array(C);
  for (let c = 0; c < C; c++) y0[c] = Math.round(line.baseAt(x0 + c)) + t;

  for (let c = 0; c < C; c++) {
    const x = x0 + c;
    const shift = c ? y0[c] - y0[c - 1] : 0;
    for (let r = 0; r < R; r++) {
      const y = y0[c] + r;
      if (y < 0 || y >= H || !isInk(cls[y * W + x])) continue;
      let best = 0;
      let from = 0;
      if (c) {
        for (const d of [0, -1, 1]) {
          const rr = r + shift + d;
          if (rr < 0 || rr >= R) continue;
          const v = len[(c - 1) * R + rr];
          if (v > best) {
            best = v;
            from = rr - r;
          }
        }
      }
      len[c * R + r] = best + 1;
      if (best) {
        back[c * R + r] = from;
        cont[(c - 1) * R + r + from] = 1;
      }
    }
  }

  const ends = [];
  for (let c = 0; c < C; c++) {
    for (let r = 0; r < R; r++) {
      const v = len[c * R + r];
      if (v >= minLen && !cont[c * R + r]) ends.push({ c, r, v });
    }
  }
  ends.sort((a, b) => b.v - a.v);
  const paths = [];
  for (const e of ends) {
    const s = e.c - e.v + 1;
    if (paths.some((p) => Math.min(p.e, e.c) - Math.max(p.s, s) > 0.5 * e.v)) continue;
    const ys = new Int32Array(e.v);
    let r = e.r;
    for (let c = e.c, i = e.v - 1; i >= 0; i--, c--) {
      ys[i] = y0[c] + r;
      r += back[c * R + r];
    }
    paths.push({ s, e: e.c, x0: x0 + s, ys });
  }
  return paths;
}

// Is this run a drawn line? It must be thin, and a line through words must
// also cross letters (an em dash or a rule doesn't). Returns the stroke:
// { x0, x1, ys, thick, color } — color is "r,g,b" for coloured ink.
function strokeOf(px, line, path, through) {
  const { W, data, cls } = px;
  const tall = Math.max(0.55 * line.xh, 5);
  const inWord = (x) => line.words.some((w) => x >= w.x0 && x <= w.x1);
  let crossings = 0;
  let inLetter = false;
  let talls = 0;
  let through2 = 0;
  const heights = [];
  const thin = [];
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  const pens = [];
  for (let i = 0; i < path.ys.length; i++) {
    const x = path.x0 + i;
    const y = path.ys[i];
    const [ya, yb] = vrun(px, x, y, Math.ceil(3 * tall));
    const h = yb - ya + 1;
    heights.push((line.baseAt(x) - y) / line.xh);
    if (h >= tall) {
      if (!inLetter && inWord(x)) crossings++;
      inLetter = true;
      talls++;
      if (y - ya >= 0.2 * line.xh && yb - y >= 0.2 * line.xh) through2++;
      continue;
    }
    inLetter = false;
    thin.push(h);
    for (let y = ya; y <= yb; y++) {
      const k = y * W + x;
      r += data[k * 4];
      g += data[k * 4 + 1];
      b += data[k * 4 + 2];
      n++;
      if (cls[k] === PEN) pens.push(k);
    }
  }
  if (through && crossings < 2) return null;
  // A line through words crosses their letters part way up, with the letters
  // going on above and below it; a run along their feet or their tops
  // (print so heavy its letters touch) only meets them.
  if (through) {
    const at = median(heights);
    if (at < 0.25 || at > 0.8 || through2 < 0.2 * talls) return null;
    // A short one, through a word or so, is straight: a run that bends
    // with the letters (along a crossbar, round a bowl) is them.
    if (path.ys.length < 4 * line.xh && bend(path.ys) > Math.max(2, 0.15 * line.xh)) return null;
  }
  if (thin.length < 0.25 * path.ys.length) return null;
  const thick = median(thin);
  if (thick > Math.max((through ? 0.6 : 0.4) * line.xh, 3)) return null;
  const stroke = { x0: path.x0, x1: path.x0 + path.ys.length - 1, ys: path.ys, thick, color: null, line };
  // A line through words stays close to them; one running far past them is
  // a rule (a table border, say), not a strike.
  if (through && isBorder(stroke, line, 0.5)) return null;
  stroke.color = n && pens.length >= 0.5 * n ? colorKey(r / n, g / n, b / n) : null;
  if (stroke.color) stroke.ink = inkLevel(px, pens);
  return stroke;
}

// A line under (or through) text that runs well past it is a border or a
// form line.
function isBorder(u, line, share = 0.25) {
  let x0 = Infinity;
  let x1 = -Infinity;
  for (const w of line.words) {
    if (w.x1 < u.x0 || w.x0 > u.x1) continue;
    x0 = Math.min(x0, w.x0);
    x1 = Math.max(x1, w.x1);
  }
  if (x1 <= x0) return true;
  return Math.max(0, x0 - u.x0) + Math.max(0, u.x1 - x1) > Math.max(2 * line.rh, share * (x1 - x0));
}

// Paint a stroke out. Coloured ink is lifted off, with its faint fringe,
// leaving any print under it. A dark line can only go where it runs between
// letters, on its own.
function paintStroke(px, s, paint, lift) {
  const { W, H, cls } = px;
  const reach = Math.ceil(s.thick / 2) + 2;
  for (let i = 0; i < s.ys.length; i++) {
    const x = s.x0 + i;
    const y = s.ys[i];
    if (s.color) {
      for (let yy = Math.max(0, y - reach); yy <= Math.min(H - 1, y + reach); yy++) {
        const k = yy * W + x;
        if (cls[k] === PEN || cls[k] === HILITE) lift(k, s.ink);
      }
      continue;
    }
    const [ya, yb] = vrun(px, x, y, Math.ceil(3 * s.thick) + 2);
    if (yb - ya + 1 > s.thick + 1 || Math.abs((ya + yb) / 2 - y) > 1) continue;
    for (let yy = Math.max(0, ya - 1); yy <= Math.min(H - 1, yb + 1); yy++) {
      const k = yy * W + x;
      if (cls[k] !== HILITE) paint(k);
    }
  }
}

// Words in coloured ink that are print, not handwriting: ones OCR read very
// well, and ones beside those, as big and in the same ink, that it read less
// well (a postcode in an address printed in colour) — in their line, or in
// the next line when OCR read that line fairly well (handwriting under a
// heading in that colour reads badly all through). Returns a Set of words.
function colouredPrint(px, lines) {
  const words = lines.flatMap((line) => line.words.map((w) => ({ w, line, ink: inkOf(px, px.cls, w) })));
  const sure = words.filter(({ w, ink }) => ink.color && ink.pen >= ink.dark && w.conf >= 85);
  const out = new Set(sure.map(({ w }) => w));
  for (const { w, line, ink } of words) {
    if (out.has(w) || !ink.color || w.conf < 10) continue;
    if (sure.some((c) => Math.abs(c.line.xh - line.xh) <= 0.25 * c.line.xh &&
        (c.line === line || (line.conf >= 50 && Math.abs(c.w.y0 + c.w.y1 - w.y0 - w.y1) / 2 <= 1.5 * line.rh)) &&
        Math.max(c.w.x0, w.x0) - Math.min(c.w.x1, w.x1) <= 10 * line.xh &&
        sameInk(c.ink.color, ink.color))) out.add(w);
  }
  return out;
}

// A line in coloured ink under words printed in that ink is theirs, as print.
function printedUnder(px, u) {
  const words = u.line.words.filter((w) => overlap(w.x0, w.x1, u.x0, u.x1) >= 0.5 * (w.x1 - w.x0 + 1));
  const inks = words.map((w) => inkOf(px, px.cls, w)).filter((k) => k.color && k.pen >= 0.3 * (k.pen + k.dark));
  return inks.length > 0 && inks.length >= 0.5 * words.length && inks.every((k) => sameInk(k.color, u.color));
}

// --- Pen marks off the words ---------------------------------------------
// Coloured ink that isn't print OCR read with confidence, a line through or
// under words, or highlighter: circles, scribbles, ticks, and handwriting.
// Ink is pooled into cells about a third of an x-height across, and cells
// within a cell of each other join one mark.
function penBlobs(px, lines, strokes, xh) {
  const { W, H, cls } = px;
  // Print: words OCR read well (coloured print reads very well; handwriting
  // seldom does), and coloured print it read less well.
  const explained = new Uint8Array(W * H);
  const coloured = colouredPrint(px, lines);
  for (const line of lines) {
    for (const w of line.words) {
      const ink = inkOf(px, cls, w);
      const print = (ink.pen >= ink.dark ? w.conf >= 85 : w.conf >= 50) || coloured.has(w);
      if (!print) continue;
      for (let y = Math.max(0, w.y0 - 1); y <= Math.min(H - 1, w.y1 + 1); y++) {
        explained.fill(1, y * W + Math.max(0, w.x0 - 1), y * W + Math.min(W - 1, w.x1 + 1) + 1);
      }
    }
  }
  for (const s of strokes) {
    const reach = Math.ceil(s.thick) + 3;
    for (let i = 0; i < s.ys.length; i++) {
      for (let y = Math.max(0, s.ys[i] - reach); y <= Math.min(H - 1, s.ys[i] + reach); y++) explained[y * W + s.x0 + i] = 1;
    }
  }

  const size = Math.max(2, Math.round(xh / 3));
  const GW = Math.ceil(W / size);
  const GH = Math.ceil(H / size);
  const count = new Uint32Array(GW * GH);
  for (let y = 0; y < H; y++) {
    const row = ((y / size) | 0) * GW;
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (cls[i] === PEN && !explained[i]) count[row + ((x / size) | 0)]++;
    }
  }
  const minCell = Math.max(2, Math.round(0.1 * size * size));
  const seen = new Uint8Array(GW * GH);
  const blobs = [];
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
    let n = 0;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    const pixels = [];
    for (const k of cells) {
      const cx = (k % GW) * size;
      const cy = ((k / GW) | 0) * size;
      for (let y = cy; y < Math.min(H, cy + size); y++) {
        for (let x = cx; x < Math.min(W, cx + size); x++) {
          const i = y * W + x;
          if (cls[i] !== PEN || explained[i]) continue;
          pixels.push(i);
          n++;
          x0 = Math.min(x0, x);
          x1 = Math.max(x1, x);
          y0 = Math.min(y0, y);
          y1 = Math.max(y1, y);
        }
      }
    }
    if (n < Math.max(25, 0.25 * xh * xh)) continue;
    blobs.push({ x0, y0, x1, y1, n, fill: n / ((x1 - x0 + 1) * (y1 - y0 + 1)), pixels, color: meanColor(px, pixels) });
  }
  return { blobs, explained };
}

// What a pen mark is: a word scribbled out, a circle around words, a ruled
// line (left alone), or something else — handwriting, a tick, or a printed
// graphic such as a logo.
function kindOf(b, lines, px, xh) {
  if (b.x1 - b.x0 >= 4 * xh && (lineLike(b, px, xh) || frameLike(b, px, xh))) return "rule";
  if (b.y1 - b.y0 >= 4 * xh && lineLike(b, px, xh, true)) return "rule"; // (a frame's side)
  for (const line of lines) {
    const base = line.baseAt((b.x0 + b.x1) / 2);
    const band = Math.min(b.y1, base) - Math.max(b.y0, base - line.xh);
    if (b.fill >= 0.25 && band >= 0.6 * line.xh && b.y1 - b.y0 <= 2.5 * line.rh) {
      // Scribbled over print (not over handwriting OCR tried to read).
      const words = line.words.filter((w) => {
        if (overlap(w.x0, w.x1, b.x0, b.x1) < 0.5 * (w.x1 - w.x0)) return false;
        const ink = inkOf(px, px.cls, w);
        return ink.dark >= 0.1 * (ink.dark + ink.pen) && ink.dark >= 0.04 * ink.area;
      });
      if (words.length) return "scribble";
    }
  }
  if (b.fill <= 0.2) {
    for (const line of lines) {
      for (const w of line.words) {
        if (encloses(b, w) && !hasPenNear(px, (w.x0 + w.x1) >> 1, (w.y0 + w.y1) >> 1)) return "ring";
      }
    }
  }
  return "other";
}

// Thin and long: a straight (or nearly straight) line across the page (or,
// `down`, down it).
function lineLike(b, px, xh, down = false) {
  const { W } = px;
  const top = new Map();
  const bottom = new Map();
  for (const i of b.pixels) {
    const x = down ? (i / W) | 0 : i % W;
    const y = down ? i % W : (i / W) | 0;
    if (!top.has(x) || y < top.get(x)) top.set(x, y);
    if (!bottom.has(x) || y > bottom.get(x)) bottom.set(x, y);
  }
  const heights = [...top.keys()].map((x) => bottom.get(x) - top.get(x) + 1);
  const long = down ? b.y1 - b.y0 + 1 : b.x1 - b.x0 + 1;
  return heights.length >= 0.8 * long && median(heights) <= Math.max(0.4 * xh, 3);
}

// A box ruled round something (a coloured frame round an address): its ink
// all along the edges of the space it spans, on three sides or four.
function frameLike(b, px, xh) {
  const { W } = px;
  const w = b.x1 - b.x0 + 1;
  const h = b.y1 - b.y0 + 1;
  if (h < 1.5 * xh) return false;
  const e = Math.max(3, Math.round(0.3 * xh));
  const sides = [new Set(), new Set(), new Set(), new Set()]; // top, bottom, left, right
  let edge = 0;
  for (const i of b.pixels) {
    const x = i % W;
    const y = (i / W) | 0;
    let on = false;
    if (y - b.y0 < e) (sides[0].add(x), (on = true));
    if (b.y1 - y < e) (sides[1].add(x), (on = true));
    if (x - b.x0 < e) (sides[2].add(y), (on = true));
    if (b.x1 - x < e) (sides[3].add(y), (on = true));
    if (on) edge++;
  }
  const full = [sides[0].size / w, sides[1].size / w, sides[2].size / h, sides[3].size / h].filter((v) => v >= 0.6).length;
  return full >= 3 && edge >= 0.85 * b.pixels.length;
}

// Marks close together are one mark: a note written in several strokes or
// lines, say.
function pool(blobs, xh) {
  const notes = [...blobs];
  const gap = 1.2 * xh;
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < notes.length && !merged; i++) {
      for (let j = i + 1; j < notes.length; j++) {
        const a = notes[i];
        const b = notes[j];
        if (b.x0 - a.x1 > gap || a.x0 - b.x1 > gap || b.y0 - a.y1 > gap || a.y0 - b.y1 > gap) continue;
        notes[i] = {
          ...a,
          x0: Math.min(a.x0, b.x0),
          y0: Math.min(a.y0, b.y0),
          x1: Math.max(a.x1, b.x1),
          y1: Math.max(a.y1, b.y1),
          n: a.n + b.n,
          pixels: a.pixels.concat(b.pixels),
        };
        notes.splice(j, 1);
        merged = true;
        break;
      }
    }
  }
  for (const b of notes) b.fill = b.n / ((b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1));
  return notes;
}

function encloses(b, w) {
  const ww = w.x1 - w.x0;
  const wh = w.y1 - w.y0;
  return (
    b.x0 <= w.x0 + 0.25 * ww && b.x1 >= w.x1 - 0.25 * ww &&
    b.y0 <= w.y0 + 0.3 * wh && b.y1 >= w.y1 - 0.3 * wh &&
    b.x1 - b.x0 <= 3 * ww + 4 * wh
  );
}

function hasPenNear(px, x, y) {
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const yy = y + dy;
      const xx = x + dx;
      if (yy >= 0 && xx >= 0 && yy < px.H && xx < px.W && px.cls[yy * px.W + xx] === PEN) return true;
    }
  }
  return false;
}

// Which line a note belongs to, and where along it: beside a line (in the
// margin), that line; between lines, the nearer one — just above a line is
// where people write a change to it, so it goes in at that point; just
// below a line, it follows that line.
function placeNote(b, lines, xh) {
  let best = null;
  let most = 0;
  for (const line of lines) {
    const o = Math.min(b.y1, line.y1) - Math.max(b.y0, line.y0);
    if (o > most && o >= 0.3 * Math.min(b.y1 - b.y0, line.y1 - line.y0)) {
      most = o;
      best = line;
    }
  }
  if (best) return { line: best, x: Math.max(best.x0 - 1, b.x0) };
  let below = null;
  let above = null;
  for (const line of lines) {
    if (line.y0 >= b.y1 && line.y0 - b.y1 <= 2 * line.rh && (!below || line.y0 < below.y0)) below = line;
    if (line.y1 <= b.y0 && b.y0 - line.y1 <= 2 * line.rh && (!above || line.y1 > above.y1)) above = line;
  }
  const gapBelow = below ? below.y0 - b.y1 : Infinity;
  const gapAbove = above ? b.y0 - above.y1 : Infinity;
  if (below && gapBelow <= gapAbove) return { line: below, x: (b.x0 + b.x1) / 2 };
  if (above) return { line: above, x: above.x1 + 1 };
  return { line: null, x: b.x0, xh };
}

// --- Words ------------------------------------------------------------------
// Dark and coloured ink in a word's box, and the coloured ink's colour.
function inkOf(px, cls, w) {
  const { W, data } = px;
  let dark = 0;
  let pen = 0;
  let r = 0;
  let g = 0;
  let b = 0;
  for (let y = w.y0; y <= w.y1; y++) {
    for (let x = w.x0; x <= w.x1; x++) {
      const k = y * W + x;
      if (cls[k] === DARK) dark++;
      else if (cls[k] === PEN) {
        pen++;
        r += data[k * 4];
        g += data[k * 4 + 1];
        b += data[k * 4 + 2];
      }
    }
  }
  const area = (w.x1 - w.x0 + 1) * (w.y1 - w.y0 + 1);
  return { dark, pen, area, color: pen ? colorKey(r / pen, g / pen, b / pen) : null };
}

// Share of a word's background that is highlighter.
function hiliteShare(px, w) {
  const { W, cls } = px;
  let hl = 0;
  let bg = 0;
  for (let y = w.y0; y <= w.y1; y++) {
    for (let x = w.x0; x <= w.x1; x++) {
      const k = cls[y * W + x];
      if (k === HILITE) hl++;
      if (k === HILITE || k === PAPER) bg++;
    }
  }
  return bg ? hl / bg : 0;
}

// The stroke or scribble that crosses most of a word, if any.
function struckBy(w, strikes, blobs) {
  const width = w.x1 - w.x0 + 1;
  const cx = (w.x0 + w.x1) >> 1;
  let best = null;
  let most = 0;
  for (const s of strikes) {
    if (cx < s.x0 - width || cx > s.x1 + width) continue;
    const i = clamp(cx - s.x0, 0, s.ys.length - 1);
    if (s.ys[i] < w.y0 - 2 || s.ys[i] > w.y1 + 2) continue;
    const o = overlap(w.x0, w.x1, s.x0, s.x1);
    if (o > most) {
      most = o;
      best = s;
    }
  }
  if (best && most >= 0.6 * width) return best;
  for (const b of blobs) {
    if (b.kind !== "scribble") continue;
    if (overlap(w.x0, w.x1, b.x0, b.x1) >= 0.5 * width && overlap(w.y0, w.y1, b.y0, b.y1) >= 0.5 * (w.y1 - w.y0)) return b;
  }
  return null;
}

function coverage(w, strokes) {
  let covered = 0;
  for (const s of strokes) {
    const i = clamp(((w.x0 + w.x1) >> 1) - s.x0, 0, s.ys.length - 1);
    if (s.ys[i] < w.y0 || s.ys[i] > w.y1 + s.line.xh) continue;
    covered += overlap(w.x0, w.x1, s.x0, s.x1);
  }
  return covered / (w.x1 - w.x0 + 1);
}

// --- Helpers -----------------------------------------------------------------
function meanColor(px, pixels) {
  let r = 0;
  let g = 0;
  let b = 0;
  for (const i of pixels) {
    r += px.data[i * 4];
    g += px.data[i * 4 + 1];
    b += px.data[i * 4 + 2];
  }
  const n = pixels.length || 1;
  return colorKey(r / n, g / n, b / n);
}

function colorKey(r, g, b) {
  const rr = Math.round(r);
  const gg = Math.round(g);
  const bb = Math.round(b);
  if (Math.max(rr, gg, bb) - Math.min(rr, gg, bb) < 48) return null;
  return `${rr},${gg},${bb}`;
}

// Two inks ("r,g,b") alike: near enough the same hue and shade.
function sameInk(a, b) {
  const [r1, g1, b1] = a.split(",").map(Number);
  const [r2, g2, b2] = b.split(",").map(Number);
  const dh = Math.abs(hueOf(a) - hueOf(b));
  return Math.min(dh, 360 - dh) <= 30 && Math.abs(lum(r1, g1, b1) - lum(r2, g2, b2)) <= 50;
}

function hueOf(key) {
  const [r, g, b] = key.split(",").map(Number);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (!d) return 0;
  let h;
  if (max === r) h = 60 * (((g - b) / d) % 6);
  else if (max === g) h = 60 * ((b - r) / d + 2);
  else h = 60 * ((r - g) / d + 4);
  return (h + 360) % 360;
}

function lum(r, g, b) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function histMedian(h, total) {
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += h[v];
    if (acc >= total / 2) return v;
  }
  return 255;
}

function overlap(a0, a1, b0, b1) {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0) + 1);
}

function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[s.length >> 1];
}

// How far a run strays (at most) from the straight line that best fits it.
function bend(ys) {
  const n = ys.length;
  if (n < 3) return 0;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += i;
    sy += ys[i];
    sxx += i * i;
    sxy += i * ys[i];
  }
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx || 1);
  const at0 = (sy - slope * sx) / n;
  let most = 0;
  for (let i = 0; i < n; i++) most = Math.max(most, Math.abs(ys[i] - (at0 + slope * i)));
  return most;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
