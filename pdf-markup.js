// Read redlines drawn onto a PDF page: text with a line through it (deleted)
// and coloured text (inserted), as produced by contract-editing tools, Word's
// "print markup", comparison software, and people editing a PDF directly.
//
// pdf.js's getTextContent() reports text without its colour or the lines
// drawn over it, so this module walks the page's drawing operators instead:
// it lays out each glyph itself (position, size, fill colour) and collects the
// thin horizontal lines and bars on the page. A line through the middle of a
// glyph means it is struck through; two lines under it mean a double
// underline (how comparison tools often mark insertions).
//
// The result is a list of text items shaped like getTextContent()'s, plus
// colour and strike-through, so the normal line/paragraph logic can use it.

import { OPS, AnnotationMode } from "./vendor/pdf.min.mjs";
import { readAnnotations, applyAnnotations } from "./pdf-annots.js";

const IDENTITY = [1, 0, 0, 1, 0, 0];
const DEFAULT_FONT_MATRIX = [0.001, 0, 0, 0.001, 0, 0];

// Pages with more drawing than this (maps, CAD drawings) are skipped.
const MAX_RULES = 20000;
const MAX_SHAPES = 20000;
const MAX_IMAGES = 200;
const MAX_GLYPHS = 200000;

// Hebrew, Arabic and other right-to-left scripts: getTextContent() reorders
// these properly, so such pages keep using it.
const RTL_RE = /[֐-ࣿיִ-﷿ﹰ-﻿]/;

const STROKE_OPS = new Set([
  OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke,
  OPS.closeFillStroke, OPS.closeEOFillStroke,
]);
const FILL_OPS = new Set([
  OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke,
  OPS.closeFillStroke, OPS.closeEOFillStroke,
]);

// Analyse one page. Returns null when the page can't be analysed (vertical
// or right-to-left text, very heavy drawings), in which case the caller keeps
// using getTextContent(). Otherwise returns:
//   items:        [{ str, x, y, width, size, fontName, color, struck, dbl, under,
//                    spaceBefore, annDel, hl, inserted, comment, field,
//                    ink, uline, fakeBold }]
//                 (ink: the exact colour as "rrggbb", null for black; uline:
//                 underlined, in any colour; fakeBold: drawn outlined to look bold)
//   struck:       number of struck-through characters (drawn into the page)
//   colored:      number of characters in a colour (not black or grey)
//   strikeColors: Map of strike-line colour ("r,g,b") -> characters it crosses
//   marks:        changes and comments made with comment tools (annotations)
//   fields:       form fields whose values were added
//   unread:       comment-tool marks that couldn't be interpreted
//   fonts:        Map of font id -> { name, widths } (the PDF's name for the
//                 font, and the widths of letters it drew, for pdf-fonts.js)
//   boxes:        number of tick boxes found (drawn squares, now ☐ ☑ ☒)
//   images:       where pictures are drawn: [{ src, mask, fill, x0, y0, x1, y1,
//                 upright }] (src: pdf.js's id for the picture, or its data)
//   art:          lines drawn on the page that aren't a strike-through or an
//                 underline (table grids, a rule under a title):
//                 { rules: [{ x0, x1, y, thick, color }],
//                   vrules: [{ x, y0, y1, thick, color }] } (colours 0-255 rgb)
export async function readPageMarkup(page) {
  const opList = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
  const fonts = await loadFonts(page, opList);
  const drawn = layOut(opList, fonts);
  if (!drawn) return null;
  markEdges(drawn.rules, drawn.vrules);
  markLines(drawn.glyphs, drawn.rules);
  const boxes = addTickBoxes(drawn.glyphs, drawn.shapes, drawn.rules);
  const annots = await readAnnotations(page);
  const stats = applyAnnotations(drawn.glyphs, annots);
  const art = { rules: drawn.rules.filter((r) => !r.used), vrules: drawn.vrules };
  return { ...toItems(drawn.glyphs), ...stats, boxes, fonts: drawn.fonts, images: drawn.images, art };
}

// Decide, for a whole document, which items are deleted, inserted,
// highlighted, or comments. Comment-tool marks say so themselves. For text
// drawn onto the page, text counts as inserted only when the document also
// has struck-through text (so ordinary coloured headings and links are left
// alone), and only when double underlined, or in the colour of the strike
// lines (red when those are black) — underlined, unless that colour is red.
// Form fill-ins and links in another colour (typically blue underlined text)
// stay normal.
//   active: the document has struck-through text drawn on it
//   marks:  comment-tool changes and comments, and marks found on scans
//   fields: form values added;  notes: handwritten notes flagged on scans
export function redlineClassifier(pages) {
  let struck = 0;
  let marks = 0;
  let fields = 0;
  let unread = 0;
  let notes = 0;
  const byColor = new Map();
  const scanHues = [];
  for (const p of pages) {
    if (!p) continue;
    struck += p.struck;
    marks += p.marks || 0;
    fields += p.fields || 0;
    unread += p.unread || 0;
    notes += p.notes || 0;
    if (p.scanHues) scanHues.push(...p.scanHues);
    for (const [key, n] of p.strikeColors) byColor.set(key, (byColor.get(key) || 0) + n);
  }
  // Word draws a reviewer's deletions and insertions in the same colour, so a
  // strike-line colour is an insertion colour too — if it's behind a good
  // share of the deletions (forms also strike a fill-in in its own colour).
  // Struck in black or grey: insertions are taken to be red.
  const hues = [];
  for (const [key, n] of byColor) {
    const hsv = toHsv(key);
    if (hsv.s >= 0.4 && n >= 0.2 * struck) hues.push(hsv.h);
  }
  if (!hues.length) hues.push(0);
  const active = struck > 0;
  const colourStatus = (item) => {
    if (!active || !item.color) return "same";
    if (item.dbl) return "ins";
    const { h, s, v } = toHsv(item.color);
    if (s < 0.45 || v < 0.35) return "same";
    // On a scan, coloured print is inserted only when underlined, or when the
    // deletions themselves are printed in that colour (a printed redline):
    // pen strokes over black print don't make a blue heading an insertion.
    if (item.scan && !item.under && !scanHues.some((x) => hueDistance(h, x) <= 25)) return "same";
    const hue = hues.find((x) => hueDistance(h, x) <= 25);
    if (hue === undefined) return "same";
    // Red text is a redline insertion as it stands. In any other reviewer
    // colour it must be underlined, as Word and LibreOffice draw insertions,
    // so a title that happens to share the colour stays normal.
    return hueDistance(hue, 0) <= 25 || item.under ? "ins" : "same";
  };
  return {
    active,
    marks,
    fields,
    unread,
    notes,
    statusOf(item) {
      if (item.comment) return "comment";
      if (item.struck || item.annDel) return "del";
      if (item.inserted) return "ins";
      const st = colourStatus(item);
      return st === "same" && item.hl ? "hl" : st;
    },
  };
}

// --- Fonts ---------------------------------------------------------------
async function loadFonts(page, { fnArray, argsArray }) {
  const names = new Set();
  for (let i = 0; i < fnArray.length; i++) {
    if (fnArray[i] === OPS.setFont) names.add(argsArray[i][0]);
    else if (fnArray[i] === OPS.setGState) {
      for (const [key, value] of argsArray[i][0]) if (key === "Font") names.add(value[0]);
    }
  }
  const fonts = new Map();
  await Promise.all([...names].map(async (name) => fonts.set(name, await commonObj(page, name))));
  return fonts;
}

// pdf.js resolves fonts asynchronously; wait for one (briefly) by its id.
function commonObj(page, id) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 3000);
    try {
      page.commonObjs.get(id, (obj) => {
        clearTimeout(timer);
        resolve(obj || null);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

// --- Laying out the page -----------------------------------------------
// Mirrors pdf.js's canvas renderer: tracks the transformation matrix, colours,
// line width, and text state, and records every glyph and every thin
// horizontal or vertical line or bar in page coordinates (PDF units, y
// pointing up).
function layOut({ fnArray, argsArray }, fonts) {
  const glyphs = [];
  const rules = [];
  const vrules = [];
  const shapes = []; // small closed shapes: candidates for tick boxes
  const images = []; // where pictures are drawn
  let paints = 0;
  const seen = new Map(); // font id -> { name, widths }
  const stack = [];
  let st = {
    ctm: IDENTITY, fill: [0, 0, 0], stroke: [0, 0, 0], lineWidth: 1,
    fontName: null, font: null, fontSize: 0, fontDir: 1,
    charSpacing: 0, wordSpacing: 0, hScale: 1, leading: 0, rise: 0, mode: 0,
    tm: IDENTITY, x: 0, y: 0, lineX: 0, lineY: 0,
  };
  let path = [];
  let sub = null;

  const setFont = (name, size) => {
    st.fontName = name;
    st.font = fonts.get(name) || null;
    st.fontDir = size < 0 ? -1 : 1;
    st.fontSize = Math.abs(size);
  };
  const moveText = (x, y) => {
    st.lineX += x;
    st.lineY += y;
    st.x = st.lineX;
    st.y = st.lineY;
  };
  const point = (x, y) => apply(st.ctm, x, y);

  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const a = argsArray[i];
    switch (fn) {
      case OPS.save:
        stack.push({ ...st });
        break;
      case OPS.restore:
        if (stack.length) st = stack.pop();
        break;
      case OPS.transform:
        st.ctm = multiply(st.ctm, a);
        break;
      case OPS.paintFormXObjectBegin:
        stack.push({ ...st });
        if (Array.isArray(a[0]) || ArrayBuffer.isView(a[0])) st.ctm = multiply(st.ctm, a[0]);
        break;
      case OPS.paintFormXObjectEnd:
        if (stack.length) st = stack.pop();
        break;
      case OPS.setFillRGBColor:
        st.fill = [a[0], a[1], a[2]];
        break;
      case OPS.setStrokeRGBColor:
        st.stroke = [a[0], a[1], a[2]];
        break;
      case OPS.setFillColorN: // a pattern or shading: not a plain colour
        st.fill = null;
        break;
      case OPS.setStrokeColorN:
        st.stroke = null;
        break;
      case OPS.setLineWidth:
        st.lineWidth = a[0];
        break;
      case OPS.setGState:
        for (const [key, value] of a[0]) {
          if (key === "LW") st.lineWidth = value;
          else if (key === "Font") setFont(value[0], value[1]);
        }
        break;

      // Text state.
      case OPS.beginText:
        st.tm = IDENTITY;
        st.x = st.y = st.lineX = st.lineY = 0;
        break;
      case OPS.setFont:
        setFont(a[0], a[1]);
        break;
      case OPS.setTextMatrix:
        st.tm = [a[0], a[1], a[2], a[3], a[4], a[5]];
        st.x = st.y = st.lineX = st.lineY = 0;
        break;
      case OPS.moveText:
        moveText(a[0], a[1]);
        break;
      case OPS.setLeadingMoveText:
        st.leading = a[1];
        moveText(a[0], a[1]);
        break;
      case OPS.setLeading:
        st.leading = -a[0];
        break;
      case OPS.nextLine:
        moveText(0, st.leading);
        break;
      case OPS.setCharSpacing:
        st.charSpacing = a[0];
        break;
      case OPS.setWordSpacing:
        st.wordSpacing = a[0];
        break;
      case OPS.setHScale:
        st.hScale = a[0] / 100;
        break;
      case OPS.setTextRise:
        st.rise = a[0];
        break;
      case OPS.setTextRenderingMode:
        st.mode = a[0];
        break;
      case OPS.showText:
        if (!showText(a[0])) return null;
        if (glyphs.length > MAX_GLYPHS) return null;
        break;

      // Pictures.
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageMaskXObject:
        if (images.length < MAX_IMAGES) addImage(fn, a);
        break;

      // Paths.
      case OPS.constructPath:
        addPath(a[0], a[1]);
        break;
      case OPS.endPath:
        path = [];
        sub = null;
        break;
      default:
        if (STROKE_OPS.has(fn) || FILL_OPS.has(fn)) {
          paint(STROKE_OPS.has(fn), FILL_OPS.has(fn));
          path = [];
          sub = null;
          if (rules.length + vrules.length > MAX_RULES) return null;
        }
    }
  }
  return { glyphs, rules, vrules, shapes: shapes.length <= MAX_SHAPES ? shapes : [], images, fonts: seen };

  function showText(items) {
    const font = st.font;
    if (font && font.vertical) return false;
    const size = st.fontSize;
    if (!size) return true;
    const m = multiply(st.ctm, st.tm);
    const height = size * Math.hypot(m[2], m[3]);
    const upright =
      m[0] > 0 && m[3] > 0 && Math.abs(m[1]) <= 0.02 * m[0] && Math.abs(m[2]) <= 0.02 * m[3];
    // Fill modes paint with the fill colour, stroke-only modes with the
    // stroke colour; modes 3 and 7 are invisible (e.g. an OCR text layer).
    const color = st.mode === 3 || st.mode === 7 ? null : st.mode === 1 || st.mode === 5 ? st.stroke : st.fill;
    const fm = (font && font.fontMatrix) || DEFAULT_FONT_MATRIX;
    const hScale = st.hScale * st.fontDir;
    let info = seen.get(st.fontName);
    if (!info) seen.set(st.fontName, (info = { name: (font && font.name) || "", widths: {} }));
    // Filled and outlined at once: how some tools fake bold.
    const fakeBold = st.mode === 2 || st.mode === 6;
    const ink = inkHex(color);
    let x = 0;
    for (const g of items) {
      if (typeof g === "number") {
        x -= (g * size) / 1000;
        continue;
      }
      const advance = (g.width || 0) * size * fm[0];
      const ch = normalizeChar(g.unicode);
      if (ch) {
        if (RTL_RE.test(ch)) return false;
        if (LETTER_RE.test(ch) && !info.widths[ch] && g.width > 0) info.widths[ch] = Math.round(g.width * fm[0] * 1000);
        const [x0, y0] = apply(m, st.x + x * hScale, st.y + st.rise);
        const [x1] = apply(m, st.x + (x + advance) * hScale, st.y + st.rise);
        glyphs.push({
          ch,
          x0: Math.min(x0, x1),
          x1: Math.max(x0, x1),
          y: y0,
          size: height,
          color,
          ink,
          fakeBold,
          fontName: st.fontName,
          upright,
          space: /^\s+$/.test(ch),
          struck: false,
          strikeColor: null,
          under: null,
        });
      }
      x += advance + ((g.isSpace ? st.wordSpacing : 0) + st.charSpacing) * st.fontDir;
    }
    st.x += x * hScale;
    return true;
  }

  function addPath(ops, coords) {
    let k = 0;
    for (const op of ops) {
      switch (op) {
        case OPS.moveTo:
          sub = { pts: [point(coords[k], coords[k + 1])], closed: false, curved: false };
          path.push(sub);
          k += 2;
          break;
        case OPS.lineTo:
          if (!sub) path.push((sub = { pts: [], closed: false, curved: false }));
          sub.pts.push(point(coords[k], coords[k + 1]));
          k += 2;
          break;
        case OPS.curveTo:
          if (sub) {
            sub.curved = true;
            sub.pts.push(point(coords[k + 4], coords[k + 5]));
          }
          k += 6;
          break;
        case OPS.curveTo2:
        case OPS.curveTo3:
          if (sub) {
            sub.curved = true;
            sub.pts.push(point(coords[k + 2], coords[k + 3]));
          }
          k += 4;
          break;
        case OPS.closePath:
          if (sub) sub.closed = true;
          break;
        case OPS.rectangle: {
          const [x, y, w, h] = [coords[k], coords[k + 1], coords[k + 2], coords[k + 3]];
          path.push({
            pts: [point(x, y), point(x + w, y), point(x + w, y + h), point(x, y + h)],
            closed: true,
            curved: false,
          });
          sub = null;
          k += 4;
          break;
        }
        default:
          break;
      }
    }
  }

  // Record the thin horizontal and vertical parts of the current path: stroked
  // line segments, and filled bars (Word draws strike-through, and table
  // borders, as thin rectangles).
  function paint(stroked, filled) {
    const scale = Math.sqrt(Math.abs(st.ctm[0] * st.ctm[3] - st.ctm[1] * st.ctm[2])) || 1;
    paints++;
    for (const s of path) {
      if (s.pts.length >= 3 && shapes.length <= MAX_SHAPES) addShape(s, stroked, filled);
      if (s.curved || s.pts.length < 2) continue;
      if (stroked && st.stroke) {
        const thick = Math.max(st.lineWidth * scale, 0.1);
        const pts = s.closed ? [...s.pts, s.pts[0]] : s.pts;
        for (let j = 1; j < pts.length; j++) {
          const [ax, ay] = pts[j - 1];
          const [bx, by] = pts[j];
          if (Math.abs(by - ay) <= 0.5 && Math.abs(bx - ax) >= 0.8) {
            rules.push({ x0: Math.min(ax, bx), x1: Math.max(ax, bx), y: (ay + by) / 2, thick, color: st.stroke });
          } else if (Math.abs(bx - ax) <= 0.5 && Math.abs(by - ay) >= 0.8) {
            vrules.push({ x: (ax + bx) / 2, y0: Math.min(ay, by), y1: Math.max(ay, by), thick, color: st.stroke });
          }
        }
      }
      if (filled && st.fill && s.pts.length >= 3) {
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (const [px, py] of s.pts) {
          x0 = Math.min(x0, px);
          x1 = Math.max(x1, px);
          y0 = Math.min(y0, py);
          y1 = Math.max(y1, py);
        }
        const h = y1 - y0;
        const w = x1 - x0;
        if (h <= 3 && w >= 0.8 && w >= 2 * h) {
          rules.push({ x0, x1, y: (y0 + y1) / 2, thick: h, color: st.fill });
        } else if (w <= 3 && h >= 0.8 && h >= 2 * w) {
          vrules.push({ x: (x0 + x1) / 2, y0, y1, thick: w, color: st.fill });
        }
      }
    }
  }

  // A picture: what it is (an id pdf.js knows it by, or its data) and the
  // box it's drawn in — the unit square, through the current transform.
  function addImage(fn, a) {
    const corners = [point(0, 0), point(1, 0), point(0, 1), point(1, 1)];
    const xs = corners.map((c) => c[0]);
    const ys = corners.map((c) => c[1]);
    images.push({
      src: a[0],
      mask: fn === OPS.paintImageMaskXObject,
      fill: st.fill,
      x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys),
      // Drawn the right way up (not turned or mirrored; a slant too small to
      // see, as some PDF makers leave, is fine).
      upright: st.ctm[0] > 0 && st.ctm[3] > 0 && Math.abs(st.ctm[1]) < 0.01 * st.ctm[0] && Math.abs(st.ctm[2]) < 0.01 * st.ctm[3],
    });
  }

  // A small shape, with how it was painted.
  function addShape(s, stroked, filled) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [px, py] of s.pts) {
      x0 = Math.min(x0, px);
      x1 = Math.max(x1, px);
      y0 = Math.min(y0, py);
      y1 = Math.max(y1, py);
    }
    if (x1 - x0 > 24 || y1 - y0 > 24 || x1 - x0 < 1 || y1 - y0 < 1) return;
    const pts = s.pts;
    const rect = !s.curved && (pts.length === 4 || pts.length === 5) &&
      pts.every((p, j) => {
        const q = pts[(j + 1) % pts.length];
        return Math.abs(p[0] - q[0]) <= 0.2 || Math.abs(p[1] - q[1]) <= 0.2;
      });
    // A square outline drawn as one filled shape: its middle isn't filled,
    // and all of it lies close to its edges.
    const w = Math.max(x1 - x0, y1 - y0);
    const ring = !!filled && !s.curved && pts.length > 5 &&
      winding(pts, (x0 + x1) / 2, (y0 + y1) / 2) === 0 &&
      pts.every(([px, py]) => Math.min(px - x0, x1 - px, py - y0, y1 - py) <= 0.15 * w);
    shapes.push({
      x0, x1, y0, y1, rect, ring, curved: s.curved, op: paints,
      stroke: stroked && st.stroke ? st.stroke : null,
      fill: filled && st.fill ? st.fill : null,
    });
  }
}

// --- Tick boxes ------------------------------------------------------------
// A small square drawn on the page — a form's tick box, flattened into it —
// becomes a ☐ in the text, or a ☑ (☒ for a cross) when there's a mark drawn
// or typed inside it. It takes the baseline and size of the text beside it,
// and is crossed out when that text is.
const TICKS = /^[✓✔✗✘×xXvV•●■◼✖]$/;
const CROSSES = /^[✗✘×xX✖]$/;
function addTickBoxes(glyphs, shapes, rules) {
  const isSquare = (s) => {
    const w = s.x1 - s.x0;
    const h = s.y1 - s.y0;
    return w >= 5 && h >= 5 && w <= 16 && h <= 16 && Math.abs(w - h) <= 0.2 * Math.max(w, h);
  };
  const within = (a, b, tol) => a.x0 >= b.x0 - tol && a.x1 <= b.x1 + tol && a.y0 >= b.y0 - tol && a.y1 <= b.y1 + tol;
  const visible = (s) => (s.stroke && !nearWhite(s.stroke)) || (s.fill && !nearWhite(s.fill));
  const squares = shapes.filter((s) => isSquare(s) && visible(s)).sort((a, b) => b.x1 - b.x0 - (a.x1 - a.x0));
  const boxes = [];
  for (const sq of squares) if (!boxes.some((b) => within(sq, b, 1))) boxes.push(sq);
  if (!boxes.length || boxes.length > 500) return 0;
  let added = 0;

  const text = glyphs.filter((g) => g.upright && !g.space && g.size > 0);
  for (const box of boxes) {
    const size = box.x1 - box.x0;
    const inner = shapes.filter((s) => s !== box && within(s, box, 0.6));
    const border = (s) => Math.max(s.x1 - s.x0, s.y1 - s.y0) >= 0.7 * size && (s.rect || s.curved);
    // A filled square is a box when something lighter is inside it, or when
    // it's a ring (filled together with a square cut out of it); otherwise
    // it's a bullet.
    if (!box.stroke && !box.ring && !inner.some((s) => (s.fill && nearWhite(s.fill)) || (s.op === box.op && border(s)))) continue;
    const typed = text.filter((g) => within({ x0: (g.x0 + g.x1) / 2, x1: (g.x0 + g.x1) / 2, y0: g.y + 0.3 * g.size, y1: g.y + 0.3 * g.size }, box, 0.5));
    if (typed.some((g) => !TICKS.test(g.ch))) continue; // text in a cell, not a tick box
    const drawn = inner.some((s) => {
      if (!visible(s) || s.op === box.op) return false;
      const ratio = Math.max(s.x1 - s.x0, s.y1 - s.y0) / size;
      return !(ratio >= 0.8 && (s.rect || s.curved)); // a second border
    });
    const ch = typed.some((g) => CROSSES.test(g.ch)) ? "☒" : typed.length || drawn ? "☑" : "☐";
    for (const g of typed) glyphs.splice(glyphs.indexOf(g), 1);

    // The text beside it, on the same line: its baseline and size.
    const h = box.y1 - box.y0;
    let near = null;
    let nearDist = Infinity;
    for (const g of text) {
      if (typed.includes(g) || g.y < box.y0 - 0.6 * h || g.y > box.y0 + 0.6 * h) continue;
      const dist = g.x0 >= box.x1 - 1 ? g.x0 - box.x1 : box.x0 - g.x1;
      if (dist >= -1 && dist <= 4 * h && dist < nearDist) {
        near = g;
        nearDist = dist;
      }
    }
    const y = near ? near.y : box.y0 + 0.15 * h;
    const crossing = rules.find((r) => r.x0 < box.x0 - 1 && r.x1 > box.x1 + 1 && r.y > box.y0 + 0.25 * h && r.y < box.y1 - 0.25 * h && r.thick <= 3);
    const struck = crossing || (near && near.struck ? { color: near.strikeColor } : null);
    glyphs.push({
      ch, x0: box.x0, x1: box.x1, y, size: near ? near.size : 0.8 * h,
      color: null, ink: inkHex(box.stroke || box.fill), fakeBold: false, fontName: "", upright: true, space: false,
      struck: !!struck, strikeColor: struck ? struck.color : null, under: null, syn: "box",
    });
    added++;
  }
  return added;
}

// How many times a closed outline winds around a point (0: the point is
// outside it, so not filled).
function winding(pts, x, y) {
  let n = 0;
  for (let i = 0; i < pts.length; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[(i + 1) % pts.length];
    if ((ay <= y) !== (by <= y)) {
      const cx = ax + ((y - ay) * (bx - ax)) / (by - ay);
      if (cx > x) n += by > ay ? 1 : -1;
    }
  }
  return n;
}

function nearWhite(rgb) {
  return Math.min(rgb[0], rgb[1], rgb[2]) >= 235;
}

// --- Table borders -----------------------------------------------------
// A horizontal line that meets vertical lines at both ends is a side of a
// box or a table's cell, however close it runs under the text in it: never an
// underline.
function markEdges(rules, vrules) {
  if (!rules.length || !vrules.length) return;
  const byX = new Map(); // whole points -> the vertical lines there
  for (const v of vrules) {
    const k = Math.round(v.x);
    if (!byX.has(k)) byX.set(k, []);
    byX.get(k).push(v);
  }
  const meets = (x, y) => {
    for (let k = Math.round(x) - 2; k <= Math.round(x) + 2; k++) {
      for (const v of byX.get(k) || []) if (Math.abs(v.x - x) <= 2 && y >= v.y0 - 2 && y <= v.y1 + 2) return true;
    }
    return false;
  };
  for (const r of rules) if (meets(r.x0, r.y) && meets(r.x1, r.y)) r.edge = true;
}

// --- Strike-through and underline detection ---------------------------
// A strike line crosses a glyph 6–65% of the font size above its baseline
// (some tools draw it quite low); an underline sits on or below the baseline. The line must cover at least
// half the glyph's width and be thin compared with the text.
function markLines(glyphs, rules) {
  if (!rules.length) return;
  const rows = glyphs.filter((g) => g.upright && g.size > 0).sort((a, b) => a.y - b.y);
  if (!rows.length) return;
  const ys = rows.map((g) => g.y);
  let maxSize = 0;
  for (const g of rows) maxSize = Math.max(maxSize, Math.min(g.size, 96));

  for (const r of rules) {
    if (r.edge) continue;
    const lo = r.y - 0.65 * maxSize;
    const hi = r.y + 0.5 * maxSize;
    const under = [];
    for (let i = lowerBound(ys, lo); i < rows.length && rows[i].y <= hi; i++) {
      const g = rows[i];
      const w = g.x1 - g.x0;
      const overlap = Math.min(g.x1, r.x1) - Math.max(g.x0, r.x0);
      if (w > 0 ? overlap < 0.5 * w : g.x0 < r.x0 || g.x0 > r.x1) continue;
      if (r.thick > Math.max(3, 0.35 * g.size)) continue;
      const rel = (r.y - g.y) / g.size;
      if (rel >= 0.06 && rel <= 0.65) {
        g.struck = true;
        g.strikeColor = r.color;
        r.used = true;
      } else if (rel < 0.06 && rel >= -0.45) {
        under.push(g);
      }
    }
    if (under.length && !isBorder(r, under)) {
      for (const g of under) (g.under ||= new Set()).add(Math.round(r.y * 2));
      r.used = true;
    }
  }
}

// A line that runs well past the text above it is a border (e.g. under a
// title) or a form field's line, not that text's underline.
function isBorder(r, glyphs) {
  let x0 = Infinity;
  let x1 = -Infinity;
  let size = 0;
  for (const g of glyphs) {
    if (g.space) continue;
    x0 = Math.min(x0, g.x0);
    x1 = Math.max(x1, g.x1);
    size = Math.max(size, g.size);
  }
  if (x1 <= x0) return false;
  return Math.max(0, x0 - r.x0) + Math.max(0, r.x1 - x1) > Math.max(2 * size, 0.25 * (x1 - x0));
}

// --- Glyphs -> text items ------------------------------------------------
// Joins glyphs into items the way getTextContent() does: a gap of more than
// ~0.1 em is a space, a gap of more than 0.6 em (or a new line) starts a new
// item. Items also split wherever the colour, font, or strike-through changes.
function toItems(glyphs) {
  const items = [];
  const strikeColors = new Map();
  let struck = 0;
  let colored = 0;
  let item = null;
  let prev = null;

  for (const g of glyphs) {
    const color = colorKey(g.color);
    const dbl = !!(g.under && g.under.size >= 2);
    const under = !!(color && g.under); // only matters for coloured text
    if (!g.space) {
      if (g.struck) {
        struck++;
        const sk = colorKey(g.strikeColor);
        if (sk) strikeColors.set(sk, (strikeColors.get(sk) || 0) + 1);
      }
      if (color) colored++;
    }
    const style = `${g.fontName}|${color}|${g.struck}|${dbl}|${under}|${!!g.annDel}|${!!g.hl}|${g.syn || ""}|${g.ink}|${!!g.under}|${g.fakeBold}`;
    const size = g.size || 1;
    const sameLine = prev && g.upright && prev.upright && Math.abs(g.y - prev.y) <= 0.25 * Math.max(size, prev.size);
    const gap = prev ? g.x0 - prev.x1 : 0;
    const spaced = prev && !g.space && !prev.space && gap > 0.102 * size;

    if (item && sameLine && style === item.style && gap > -0.2 * size && gap <= 0.6 * size) {
      if (spaced) item.str += " ";
      item.str += g.ch;
      item.x1 = Math.max(item.x1, g.x1);
      item.glyphs.push({ ch: (spaced ? " " : "") + g.ch, x0: g.x0, x1: g.x1 });
    } else {
      item = {
        style,
        glyphs: [{ ch: g.ch, x0: g.x0, x1: g.x1 }],
        str: g.ch,
        x: g.x0,
        x1: g.x1,
        y: g.y,
        size: g.size,
        fontName: g.fontName || "",
        color,
        struck: g.struck,
        dbl,
        under,
        annDel: !!g.annDel,
        hl: !!g.hl,
        inserted: !!g.inserted,
        comment: !!g.comment,
        field: !!g.field,
        ink: g.ink || null,
        uline: !!g.under,
        fakeBold: !!g.fakeBold,
        // A word gap at a style change (e.g. just before struck text) would
        // otherwise be lost, since it's smaller than the line builder's own
        // space threshold.
        spaceBefore: !!(sameLine && spaced && gap <= 0.6 * size),
      };
      items.push(item);
    }
    prev = g;
  }
  fillBlanks(items);

  return {
    items: items.map(({ style, x1, glyphs, ...it }) => ({ ...it, width: x1 - it.x })),
    struck,
    colored,
    strikeColors,
  };
}

// A value typed onto a blank (a date on "__________, 2023", as a form
// filled in on the computer often has): it takes the blank's place, and its
// line, underlined. Otherwise the line reads "______, 2023 (the October", the
// value after all of the text it was typed over.
function fillBlanks(items) {
  for (const b of [...items]) {
    if (b.str.includes("_") || !/[\p{L}\p{N}]/u.test(b.str)) continue;
    for (const a of [...items]) {
      if (a === b || !a.str.includes("__") || b.x >= a.x1 || b.x1 <= a.x) continue;
      if (Math.abs(a.y - b.y) > 0.3 * Math.max(a.size || 1, b.size || 1)) continue;
      const gl = a.glyphs;
      const isU = (k) => gl[k].ch.trim() === "_";
      const joined = (k) => gl[k].ch === "_"; // no space before it: the run goes on
      // The underscores under the value: most of its width, in one run.
      let i0 = -1;
      let i1 = -1;
      let under = 0;
      for (let k = 0; k < gl.length; k++) {
        const o = Math.min(gl[k].x1, b.x1) - Math.max(gl[k].x0, b.x);
        if (o <= 0 || !isU(k)) continue;
        under += o;
        if (i0 < 0) i0 = k;
        i1 = k;
      }
      if (i0 < 0 || under < 0.5 * (b.x1 - b.x)) continue;
      while (i0 > 0 && joined(i0) && isU(i0 - 1)) i0--;
      while (i1 < gl.length - 1 && joined(i1 + 1)) i1++;
      let one = true; // one blank, not two
      for (let k = i0 + 1; k <= i1; k++) one &&= joined(k);
      if (!one) continue;
      const before = gl.slice(0, i0);
      const after = gl.slice(i1 + 1);
      b.x = Math.min(b.x, gl[i0].x0);
      b.x1 = Math.max(b.x1, gl[i1].x1);
      b.uline = true;
      const at = items.indexOf(a);
      const parts = [];
      if (before.length) parts.push({ ...a, glyphs: before, str: before.map((g) => g.ch).join(""), x1: before[before.length - 1].x1 });
      if (after.length) {
        const str = after.map((g) => g.ch).join("");
        parts.push({ ...a, glyphs: after, str: str.trimStart(), x: after[0].x0, spaceBefore: /^\s/.test(str) });
      }
      items.splice(at, 1, ...parts);
      break;
    }
  }
}

// --- Helpers -------------------------------------------------------------
function normalizeChar(u) {
  if (!u) return "";
  if (u === "­") return "-"; // a drawn "soft" hyphen is a real hyphen
  if (u === " ") return " ";
  if (/[ﬀ-ﬆ]/.test(u)) return u.normalize("NFKC"); // ﬁ ﬂ ligatures
  if (/^[\u0000-\u001F\u007F]+$/.test(u)) return "";
  return u;
}

// "rrggbb" for any colour but (near) black; null for black or unknown.
function inkHex(rgb) {
  if (!rgb) return null;
  const c = [0, 1, 2].map((i) => Math.max(0, Math.min(255, Math.round(rgb[i]))));
  if (Math.max(...c) <= 24) return null;
  return c.map((v) => v.toString(16).padStart(2, "0")).join("");
}

const LETTER_RE = /^[A-Za-z]$/;

// "r,g,b" for a real colour; null for black, grey, white, or unknown.
function colorKey(rgb) {
  if (!rgb) return null;
  const r = Math.round(rgb[0]);
  const g = Math.round(rgb[1]);
  const b = Math.round(rgb[2]);
  if (Math.max(r, g, b) - Math.min(r, g, b) < 48) return null;
  return `${r},${g},${b}`;
}

function toHsv(key) {
  const [r, g, b] = key.split(",").map((n) => Number(n) / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  return { h: (h + 360) % 360, s: max ? d / max : 0, v: max };
}

function hueDistance(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// Same as pdf.js's Util.transform: apply m2, then m1.
function multiply(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function apply(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function lowerBound(arr, value) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
