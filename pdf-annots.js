// Comments and marks added with a PDF viewer's comment tools (Acrobat,
// Preview, Edge…), plus filled-in form fields. They sit on top of the page
// content, so pdf.js's text and drawing instructions leave them out; this
// module reads them (getAnnotations) and applies them to the glyphs
// underneath, the way a person reading the page would take them:
//
//   cross-out; a pen or line stroke through text  -> deleted
//   insert text (caret); typed-on text            -> inserted at that spot
//   replace text (cross-out + caret)              -> deleted, then inserted
//   highlight, underline, a pen circle or box     -> highlighted
//   sticky notes, text boxes, a mark's own note   -> a comment at that spot
//   replies to any of these                       -> further comments
//   form fields                                   -> their values, as text
//
// Glyphs are the ones laid out by pdf-markup.js ({ ch, x0, x1, y, size, … }
// in PDF units, y up). Marked glyphs get annDel / hl; inserted text,
// comments, and field values become extra "synthetic" glyphs spliced in at
// their position, so the rest of the pipeline places them in reading order.

const HIDDEN = 0x02;
const NOVIEW = 0x20;
const CLOSING_PUNCT = /^[,.;:!?)\]}’”'"]/;

// The page's visible annotations (pop-up windows and links aside).
export async function readAnnotations(page) {
  let list;
  try {
    list = await page.getAnnotations({ intent: "display" });
  } catch {
    return [];
  }
  return list.filter(
    (a) => !(a.annotationFlags & (HIDDEN | NOVIEW)) && a.subtype !== "Popup" && a.subtype !== "Link"
  );
}

// Apply annotations to the glyphs. Returns { marks, fields, unread }: the
// number of changes and comments found, of form values added, and of marks
// that couldn't be interpreted (e.g. a drawing that touches no text).
export function applyAnnotations(glyphs, annots) {
  const stats = { marks: 0, fields: 0, unread: 0 };
  if (!annots.length) return stats;
  const text = glyphs.filter((g) => g.upright && !g.space && g.size > 0);
  let words = null; // glyph -> the glyphs of its word, built when first needed
  const wordOf = (g) => (words ||= wordIndex(text)).get(g) || [g];
  let synId = 0;
  const syn = (props) => ({
    x1: props.x0, color: null, fontName: "", upright: true, space: false, struck: false,
    strikeColor: null, under: null, syn: ++synId, ...props,
  });

  // Group the parts of one edit (Acrobat's "replace text" is a cross-out and
  // a caret grouped together) and collect replies under their thread.
  const byId = new Map(annots.map((a) => [a.id, a]));
  const primary = (a) => {
    const seen = new Set();
    while (a.replyType === "Group" && byId.has(a.inReplyTo) && !seen.has(a.id)) {
      seen.add(a.id);
      a = byId.get(a.inReplyTo);
    }
    return a;
  };
  const groups = new Map();
  const replies = new Map();
  for (const a of annots) {
    if (a.subtype === "Widget") continue;
    if (a.inReplyTo && a.replyType !== "Group" && byId.has(a.inReplyTo)) {
      let root = byId.get(a.inReplyTo);
      for (let n = 0; n < 50 && root.inReplyTo && byId.has(root.inReplyTo); n++) root = byId.get(root.inReplyTo);
      root = primary(root);
      if (!replies.has(root.id)) replies.set(root.id, []);
      replies.get(root.id).push(a);
      continue;
    }
    const p = primary(a);
    if (!groups.has(p.id)) groups.set(p.id, []);
    groups.get(p.id).push(a);
  }

  for (const [id, members] of groups) {
    const head = byId.get(id) || members[0];
    let anchor = null; // where the group's comments go: { line, idx } or { x, y }
    let noteUsed = false;
    const caret = members.find((m) => m.subtype === "Caret");

    for (const m of members) {
      switch (m.subtype) {
        case "StrikeOut": {
          const hit = markQuads(text, m, (g) => (g.annDel = true));
          if (hit.length) {
            stats.marks++;
            anchor ||= after(text, hit);
          } else stats.unread++;
          break;
        }
        case "Highlight":
        case "Underline":
        case "Squiggly": {
          const hit = markQuads(text, m, (g) => (g.hl = true));
          if (hit.length) {
            stats.marks++;
            anchor ||= after(text, hit);
          } else stats.unread++;
          break;
        }
        case "Ink":
        case "Line":
        case "PolyLine":
        case "Polygon":
        case "Square":
        case "Circle": {
          const hit = penMarks(text, m, wordOf);
          if (hit.length) {
            stats.marks++;
            anchor ||= after(text, hit);
          } else if (!noteOf(head)) stats.unread++;
          break;
        }
        default:
          break;
      }
    }

    if (caret) {
      // Inserted (or replacement) text: the caret's own note, or the note of
      // the group it belongs to.
      const ins = clean(noteOf(caret) || noteOf(head));
      noteUsed = true;
      const at = lineAt(text, centerX(caret.rect), centerY(caret.rect), 1.5);
      if (ins && at) {
        insertText(at, ins, centerX(caret.rect), { inserted: true });
        stats.marks++;
      } else stats.unread++;
    }

    if (head.subtype === "FreeText") {
      const words = clean((head.textContent || []).join(" ") || noteOf(head));
      // Typed straight onto the page ("add text", typewriter): an insertion.
      // A bordered text box or callout is a note about the page.
      const typed = head.it === "FreeTextTypeWriter" || (head.it !== "FreeTextCallout" && !(head.borderStyle?.width > 0));
      noteUsed = typed;
      if (words && typed) {
        const r = head.rect;
        const at = lineAt(text, r[0] + 1, (r[1] + r[3]) / 2, 0.6);
        const size = head.defaultAppearanceData?.fontSize || Math.min(12, Math.max(6, (r[3] - r[1]) * 0.7));
        if (at) {
          insertText(at, words, r[0], { inserted: true });
        } else {
          glyphs.push(syn({ ch: words, x0: r[0], x1: r[0] + 0.5 * size * words.length, y: r[1] + 0.25 * (r[3] - r[1]), size, inserted: true }));
        }
        stats.marks++;
      }
      anchor ||= { x: head.rect[0], y: (head.rect[1] + head.rect[3]) / 2 };
    }

    // The group's own note (unless it was the inserted text), then replies.
    const notes = [];
    if (!noteUsed && noteOf(head)) notes.push(head);
    for (const r of (replies.get(id) || []).sort(byDate)) if (noteOf(r)) notes.push(r);
    if (notes.length) {
      anchor ||= { x: head.rect ? head.rect[0] : 0, y: head.rect ? centerY(head.rect) : 0 };
      for (const n of notes) addComment(n, anchor);
    }
  }

  for (const a of annots) {
    if (a.subtype !== "Widget") continue;
    const value = fieldText(a);
    if (!value) continue;
    const r = a.rect;
    const h = r[3] - r[1];
    const size = a.defaultAppearanceData?.fontSize || Math.min(11, Math.max(6, h * 0.6));
    const rows = value.split("\n");
    rows.forEach((row, k) => {
      if (!row.trim()) return;
      const y = rows.length > 1 ? r[3] - (k + 1) * 1.2 * size : r[1] + Math.max(1, (h - size) / 2) + 0.2 * size;
      const at = lineAt(text, r[0] + 1, y + 0.35 * size, 0.3);
      if (at && Math.abs(at.y - y) < 0.5 * size) {
        insertText(at, row, r[0] + 1, { field: true });
      } else {
        glyphs.push(syn({ ch: row, x0: r[0] + 1, x1: r[0] + 1 + 0.5 * size * row.length, y, size, field: true }));
      }
    });
    stats.fields++;
  }
  return stats;

  // A comment at a spot in a line (or on its own, near where the note sits).
  function addComment(note, where) {
    const body = clean(noteOf(note));
    const who = clean(note.titleObj?.str || "");
    const str = who ? `${who}: ${body}` : body;
    const at = where.line ? where : lineAt(text, where.x, where.y, 2.5);
    if (at) place(glyphs, at, syn({ ch: str, y: at.y, size: at.size, comment: true }), "after");
    else glyphs.push(syn({ ch: str, x0: where.x, y: where.y, size: 10, comment: true }));
    stats.marks++;
  }

  // Inserted text (or a field value) at x in a line: after the word before x
  // or before the word after it, whichever is nearer, with the space it needs.
  function insertText(at, str, x, props) {
    const prev = at.idx > 0 ? at.line[at.idx - 1] : null;
    const next = at.idx < at.line.length ? at.line[at.idx] : null;
    const { text: ch, side } = spacedInsert(str, prev, next, x);
    place(glyphs, at, syn({ ch, y: at.y, size: at.size, ...props }), side);
  }
}

// --- Finding text ------------------------------------------------------
// Glyphs whose centre lies inside the annotation's quadrilaterals (or rect).
function markQuads(text, a, mark) {
  const boxes = [];
  const q = a.quadPoints;
  if (q && q.length >= 8) {
    for (let i = 0; i + 7 < q.length; i += 8) {
      const xs = [q[i], q[i + 2], q[i + 4], q[i + 6]];
      const ys = [q[i + 1], q[i + 3], q[i + 5], q[i + 7]];
      boxes.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
    }
  } else if (a.rect) boxes.push(a.rect);
  const hit = [];
  for (const g of text) {
    const cx = (g.x0 + g.x1) / 2;
    const cy = g.y + 0.35 * g.size;
    if (boxes.some(([x0, y0, x1, y1]) => cx >= x0 - 0.5 && cx <= x1 + 0.5 && cy >= y0 - 1 && cy <= y1 + 1)) {
      mark(g);
      hit.push(g);
    }
  }
  return hit;
}

// Pen strokes, lines, and shapes. A stroke running through the middle of the
// letters (not just touching them) strikes them out — straight, wavy, or a
// scribble. A closed loop or a box around text highlights it. A hand-drawn
// mark is imprecise, so it applies to whole words: a word counts when most of
// it is covered.
function penMarks(text, a, wordOf) {
  const strokes = strokesOf(a);
  if (!strokes.length) return [];
  const hit = new Set();
  const byWord = (touched, share, mark) => {
    const done = new Set();
    for (const g of touched) {
      const word = wordOf(g);
      if (done.has(word)) continue;
      done.add(word);
      const width = (list) => list.reduce((w, x) => w + (x.x1 - x.x0), 0);
      if (width(word.filter((x) => touched.has(x))) < share * width(word)) continue;
      for (const x of word) {
        mark(x);
        hit.add(x);
      }
    }
  };
  for (const pts of strokes) {
    if (isLoop(pts)) {
      const touched = new Set(text.filter((g) => inside(pts, (g.x0 + g.x1) / 2, g.y + 0.35 * g.size)));
      byWord(touched, 0.6, (g) => (g.hl = true));
      continue;
    }
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const [x, y] of pts) {
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    const touched = new Set();
    for (const g of text) {
      if (g.x1 < x0 || g.x0 > x1 || g.y + g.size < y0 || g.y > y1) continue;
      const lo = g.y + 0.08 * g.size;
      const hi = g.y + 0.7 * g.size;
      let cover = 0;
      for (let j = 1; j < pts.length; j++) cover += coverage(pts[j - 1], pts[j], g.x0, g.x1, lo, hi);
      if (cover >= 0.5 * (g.x1 - g.x0)) touched.add(g);
    }
    byWord(touched, 0.5, (g) => (g.annDel = true));
  }
  return [...hit];
}

// Words on the page: glyphs on one line with no word gap between them.
function wordIndex(text) {
  const map = new Map();
  const sorted = [...text].sort((a, b) => b.y - a.y || a.x0 - b.x0);
  const lines = [];
  for (const g of sorted) {
    const line = lines.find((l) => Math.abs(l.y - g.y) <= 0.3 * g.size);
    if (line) line.glyphs.push(g);
    else lines.push({ y: g.y, glyphs: [g] });
  }
  for (const { glyphs } of lines) {
    glyphs.sort((a, b) => a.x0 - b.x0);
    let word = [];
    for (let i = 0; i < glyphs.length; i++) {
      const g = glyphs[i];
      if (i && g.x0 - glyphs[i - 1].x1 > 0.12 * g.size) word = [];
      word.push(g);
      map.set(g, word);
    }
  }
  return map;
}

function strokesOf(a) {
  const pairs = (arr) => {
    const out = [];
    for (let i = 0; i + 1 < arr.length; i += 2) out.push([arr[i], arr[i + 1]]);
    return out;
  };
  switch (a.subtype) {
    case "Ink":
      return (a.inkLists || []).map((l) => pairs(Array.from(l))).filter((p) => p.length >= 2);
    case "Line":
      return a.lineCoordinates ? [pairs(Array.from(a.lineCoordinates))] : [];
    case "PolyLine":
    case "Polygon": {
      const pts = (a.vertices || []).length && typeof a.vertices[0] === "number"
        ? pairs(Array.from(a.vertices))
        : (a.vertices || []).map((v) => [v.x, v.y]);
      if (a.subtype === "Polygon" && pts.length) pts.push(pts[0]);
      return pts.length >= 2 ? [pts] : [];
    }
    case "Square":
    case "Circle": {
      const [x0, y0, x1, y1] = a.rect;
      return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]];
    }
    default:
      return [];
  }
}

// How much of [gx0, gx1] the segment spends inside the band lo..hi.
function coverage([ax, ay], [bx, by], gx0, gx1, lo, hi) {
  if (bx < ax) [ax, ay, bx, by] = [bx, by, ax, ay];
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dy = by - ay;
  if (dx === 0) return 0;
  t0 = Math.max(t0, (gx0 - ax) / dx);
  t1 = Math.min(t1, (gx1 - ax) / dx);
  if (dy !== 0) {
    const ta = (lo - ay) / dy;
    const tb = (hi - ay) / dy;
    t0 = Math.max(t0, Math.min(ta, tb));
    t1 = Math.min(t1, Math.max(ta, tb));
  } else if (ay < lo || ay > hi) return 0;
  return t1 > t0 ? (t1 - t0) * dx : 0;
}

// A stroke that comes back to where it started, around an area.
function isLoop(pts) {
  if (pts.length < 4) return false;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [x, y] of pts) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  const diag = Math.hypot(x1 - x0, y1 - y0);
  const [sx, sy] = pts[0];
  const [ex, ey] = pts[pts.length - 1];
  return diag > 6 && y1 - y0 > 4 && Math.hypot(ex - sx, ey - sy) <= 0.25 * diag;
}

function inside(pts, x, y) {
  let c = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

// The text line nearest to (x, y), within `reach` line heights, as
// { line: glyphs left to right, y, size, idx: insertion index for x }.
function lineAt(text, x, y, reach) {
  let best = null;
  let bestD = Infinity;
  for (const g of text) {
    const dy = Math.abs(g.y + 0.35 * g.size - y);
    if (dy > reach * g.size) continue;
    const dx = x < g.x0 ? g.x0 - x : x > g.x1 ? x - g.x1 : 0;
    const d = dy + 0.02 * dx;
    if (d < bestD) {
      bestD = d;
      best = g;
    }
  }
  if (!best) return null;
  const line = text.filter((g) => Math.abs(g.y - best.y) <= 0.3 * best.size).sort((a, b) => a.x0 - b.x0);
  return { line, y: best.y, size: best.size, idx: insertionIndex(line, x) };
}

function insertionIndex(line, x) {
  const i = line.findIndex((g) => (g.x0 + g.x1) / 2 > x);
  return i < 0 ? line.length : i;
}

// Just after the last of these glyphs, in its line.
function after(text, hit) {
  const last = hit.reduce((a, b) => (b.y < a.y - 0.3 * a.size || (Math.abs(b.y - a.y) <= 0.3 * a.size && b.x1 > a.x1) ? b : a));
  const at = lineAt(text, last.x1, last.y + 0.35 * last.size, 0.5);
  return at ? { ...at, idx: insertionIndex(at.line, last.x1 - 0.01) } : null;
}

// Put a synthetic glyph into the drawing order right after the glyph before
// the spot ("after"), or right before the glyph after it ("before"), so it
// splits the text there; its x keeps it in place when the line is sorted.
// Several glyphs placed at one spot keep the order they were placed in.
function place(glyphs, { line, idx }, g, side) {
  const prev = idx > 0 ? line[idx - 1] : null;
  const next = idx < line.length ? line[idx] : null;
  if (side === "after" && !prev) side = "before";
  if (side === "before" && !next) side = "after";
  let at;
  if (side === "after") {
    g.x0 = g.x1 = (prev.x0 + prev.x1) / 2;
    at = glyphs.indexOf(prev) + 1;
    while (at > 0 && at < glyphs.length && glyphs[at].syn) at++;
  } else {
    g.x0 = g.x1 = next.x0 - 0.01;
    at = glyphs.indexOf(next);
  }
  glyphs.splice(at < 0 ? glyphs.length : at, 0, g);
}

// Inserted words need a space on one side when they go between words:
// "costs ^declined" + "sharply" -> "costs sharply declined". Inside a word
// ("recieve" + "i"), or right after crossed-out words (a replacement), the
// text goes in as typed. Returns the text and which word it attaches to.
function spacedInsert(str, prev, next, x) {
  const size = (prev || next)?.size || 10;
  const gap = prev && next ? next.x0 - prev.x1 : Infinity;
  if (prev && next && gap <= 0.12 * size) return { text: str, side: "before" }; // inside a word
  const nearPrev = !next || (prev && x - prev.x1 <= next.x0 - x);
  if (nearPrev) {
    const lead = !prev.annDel && !prev.struck && !CLOSING_PUNCT.test(str);
    return { text: (lead ? " " : "") + str, side: "after" };
  }
  const trail = !CLOSING_PUNCT.test(next.ch);
  return { text: str + (trail ? " " : ""), side: "before" };
}

// --- Values --------------------------------------------------------------
function noteOf(a) {
  return (a && (a.contentsObj?.str || a.richText?.str)) || "";
}

function clean(s) {
  return String(s || "")
    .replace(/\s+/g, " ")
    .replace(/<<\}|\+\+\}|--\}|==\}/g, (m) => m.split("").join("​")) // can't close a mark early
    .trim();
}

// What a filled-in form field shows: its text, ☒/☐ for a checkbox, ◉/○ for a
// radio button, the chosen item(s) of a list.
function fieldText(a) {
  const v = a.fieldValue;
  if (a.fieldType === "Tx") return typeof v === "string" ? v.replace(/\r\n?/g, "\n").trim() : "";
  if (a.fieldType === "Btn") {
    if (a.pushButton) return "";
    const on = v != null && v !== "Off" && v !== "" && (a.radioButton ? v === a.buttonValue : a.exportValue ? v === a.exportValue : true);
    if (a.checkBox) return on ? "☒" : "☐";
    if (a.radioButton) return on ? "◉" : "○";
    return "";
  }
  if (a.fieldType === "Ch") return (Array.isArray(v) ? v : [v]).filter(Boolean).join(", ");
  return "";
}

function centerX(r) {
  return (r[0] + r[2]) / 2;
}

function centerY(r) {
  return (r[1] + r[3]) / 2;
}

function byDate(a, b) {
  return String(a.creationDate || a.modificationDate || "").localeCompare(String(b.creationDate || b.modificationDate || ""));
}
