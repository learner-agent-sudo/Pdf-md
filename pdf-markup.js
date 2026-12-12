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
//                    spaceBefore, annDel, hl, inserted, comment, field }]
//   struck:       number of struck-through characters (drawn into the page)
//   colored:      number of characters in a colour (not black or grey)
//   strikeColors: Map of strike-line colour ("r,g,b") -> characters it crosses
//   marks:        changes and comments made with comment tools (annotations)
//   fields:       form fields whose values were added
//   unread:       comment-tool marks that couldn't be interpreted
export async function readPageMarkup(page) {
  const opList = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
  const fonts = await loadFonts(page, opList);
  const drawn = layOut(opList, fonts);
  if (!drawn) return null;
  markLines(drawn.glyphs, drawn.rules);
  const annots = await readAnnotations(page);
  const stats = applyAnnotations(drawn.glyphs, annots);
  return { ...toItems(drawn.glyphs), ...stats };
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
// horizontal line or bar in page coordinates (PDF units, y pointing up).
function layOut({ fnArray, argsArray }, fonts) {
  const glyphs = [];
  const rules = [];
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
          if (rules.length > MAX_RULES) return null;
        }
    }
  }
  return { glyphs, rules };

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
        const [x0, y0] = apply(m, st.x + x * hScale, st.y + st.rise);
        const [x1] = apply(m, st.x + (x + advance) * hScale, st.y + st.rise);
        glyphs.push({
          ch,
          x0: Math.min(x0, x1),
          x1: Math.max(x0, x1),
          y: y0,
          size: height,
          color,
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

  // Record the thin horizontal parts of the current path: stroked line
  // segments, and filled bars (Word draws strike-through as a thin rectangle).
  function paint(stroked, filled) {
    const scale = Math.sqrt(Math.abs(st.ctm[0] * st.ctm[3] - st.ctm[1] * st.ctm[2])) || 1;
    for (const s of path) {
      if (s.curved || s.pts.length < 2) continue;
      if (stroked && st.stroke) {
        const thick = Math.max(st.lineWidth * scale, 0.1);
        const pts = s.closed ? [...s.pts, s.pts[0]] : s.pts;
        for (let j = 1; j < pts.length; j++) {
          const [ax, ay] = pts[j - 1];
          const [bx, by] = pts[j];
          if (Math.abs(by - ay) <= 0.5 && Math.abs(bx - ax) >= 0.8) {
            rules.push({ x0: Math.min(ax, bx), x1: Math.max(ax, bx), y: (ay + by) / 2, thick, color: st.stroke });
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
        if (h <= 3 && x1 - x0 >= 0.8 && x1 - x0 >= 2 * h) {
          rules.push({ x0, x1, y: (y0 + y1) / 2, thick: h, color: st.fill });
        }
      }
    }
  }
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
      } else if (rel < 0.06 && rel >= -0.45) {
        under.push(g);
      }
    }
    if (under.length && !isBorder(r, under)) {
      for (const g of under) (g.under ||= new Set()).add(Math.round(r.y * 2));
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
    const style = `${g.fontName}|${color}|${g.struck}|${dbl}|${under}|${!!g.annDel}|${!!g.hl}|${g.syn || ""}`;
    const size = g.size || 1;
    const sameLine = prev && g.upright && prev.upright && Math.abs(g.y - prev.y) <= 0.25 * Math.max(size, prev.size);
    const gap = prev ? g.x0 - prev.x1 : 0;
    const spaced = prev && !g.space && !prev.space && gap > 0.102 * size;

    if (item && sameLine && style === item.style && gap > -0.2 * size && gap <= 0.6 * size) {
      if (spaced) item.str += " ";
      item.str += g.ch;
      item.x1 = Math.max(item.x1, g.x1);
    } else {
      item = {
        style,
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
        // A word gap at a style change (e.g. just before struck text) would
        // otherwise be lost, since it's smaller than the line builder's own
        // space threshold.
        spaceBefore: !!(sameLine && spaced && gap <= 0.6 * size),
      };
      items.push(item);
    }
    prev = g;
  }

  return {
    items: items.map(({ style, x1, ...it }) => ({ ...it, width: x1 - it.x })),
    struck,
    colored,
    strikeColors,
  };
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
