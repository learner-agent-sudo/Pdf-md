// Turn positioned PDF text into Markdown: group text into lines, spot
// headings by font size, rebuild paragraphs, drop running headers and
// footers, and join pages. Text read from redlines (see pdf-markup.js) keeps
// its changes as CriticMarkup: {--deleted--} and {++inserted++}. The same
// paragraphs, with each piece of text's position and style, are what
// pdf-to-docx.js lays out as a Word file.

// A clause or list number at the start of a line: "1.", "1.2(a)", "(b)",
// "iv)", "•".
const ENUM_START = /^(?:\(?(?:\d{1,3}(?:\.\d{1,3})*|[A-Za-z]|[ivxlcdmIVXLCDM]{1,6})[.)]|\d{1,3}(?:\.\d{1,3})+(?:\([A-Za-z0-9]{1,4}\))*|\([A-Za-z0-9]{1,5}\)|[•·▪◦‣●○■□➢►✓✔–-])\s/;
// Ends like a sentence or clause (allowing closing quotes and brackets).
const ENDS_SENTENCE = /[.!?:;。！？：；]["'”’)\]]*$/;

// Bullets from Word's Symbol and Wingdings fonts arrive as private-use
// characters; show them as the bullets they are.
const PUA_BULLETS = { "\uf0b7": "•", "\uf0a7": "▪", "\uf0d8": "➢", "\uf0fc": "✓", "\uf076": "❖", "\uf0a8": "•" };
const PUA_RE = /[\uf0b7\uf0a7\uf0d8\uf0fc\uf076\uf0a8]/g;
// A bullet glyph starting a paragraph becomes a Markdown list item.
const BULLET_START = /^[•◦▪●‣➢►❖]\s+/;

const OPEN = { del: "{--", ins: "{++", hl: "{==" };
const CLOSE = { del: "--}", ins: "++}", hl: "==}" };

// pdf.js getTextContent() items -> the plain item shape used here.
export function textContentItems(content) {
  return content.items
    .filter((it) => "str" in it)
    .map((it) => ({
      str: it.str,
      x: it.transform[4],
      y: it.transform[5],
      width: it.width,
      // pdf.js transform = [a, b, c, d, e, f]; font size ≈ |(c, d)|.
      size: Math.hypot(it.transform[2], it.transform[3]) || it.height || 10,
      fontName: it.fontName || "",
    }));
}

// Group items that share roughly the same baseline into lines, top to
// bottom, left to right. Each line keeps its pieces ("segs") so redline
// status can be applied later; `keepSegs: false` drops them to save memory.
export function buildLines(items, { keepSegs = true } = {}) {
  const raw = [];
  for (const it of items) {
    let line = raw.find((l) => Math.abs(l.y - it.y) <= 3);
    if (!line) raw.push((line = { y: it.y, parts: [] }));
    line.parts.push(it);
  }
  raw.sort((a, b) => b.y - a.y);

  return raw.map(({ y, parts }) => {
    parts.sort((a, b) => a.x - b.x);
    for (const part of parts) part.str = part.str.replace(PUA_RE, (c) => PUA_BULLETS[c]);
    const segs = [];
    let text = "";
    let prev = null;
    let x0 = Infinity;
    let x1 = -Infinity;
    let maxSize = 0;
    for (const part of parts) {
      let space = false;
      if (prev) {
        const gap = part.x - (prev.x + prev.width);
        // CJK scripts don't use spaces between characters; positional gaps
        // there are just glyph spacing, so don't inject spaces between them.
        const cjkBoundary = isCJK(text.slice(-1)) && isCJK(part.str.charAt(0));
        space =
          (gap > prev.size * 0.25 || !!part.spaceBefore) &&
          !cjkBoundary && !/\s$/.test(text) && !/^\s/.test(part.str);
      }
      if (space) text += " ";
      text += part.str;
      if (keepSegs) {
        segs.push({
          text: part.str,
          space,
          x: part.x,
          width: part.width,
          y: part.y,
          fontName: part.fontName || "",
          ink: part.ink || null,
          uline: !!part.uline,
          fakeBold: !!part.fakeBold,
          size: part.size,
          color: part.color || null,
          struck: !!part.struck,
          dbl: !!part.dbl,
          under: !!part.under,
          annDel: !!part.annDel,
          hl: !!part.hl,
          inserted: !!part.inserted,
          comment: !!part.comment,
          pictured: !!part.pictured,
          field: !!part.field,
          scan: !!part.scan,
        });
      }
      // A comment (a note put in at this point) isn't part of the line's
      // extent: a note in the margin doesn't make a short line full width.
      if (!part.comment) {
        x0 = Math.min(x0, part.x);
        x1 = Math.max(x1, part.x + part.width);
      }
      maxSize = Math.max(maxSize, part.size);
      prev = part;
    }
    if (x1 < x0) {
      x0 = parts[0].x;
      x1 = parts[parts.length - 1].x + parts[parts.length - 1].width;
    }
    return {
      y,
      x0,
      x1,
      size: median(parts.map((p) => p.size)),
      maxSize,
      bold: parts.some((p) => /bold|black|heavy|semibold/i.test(p.fontName)),
      text: text.replace(/[ \t]+/g, " ").trim(),
      segs: keepSegs ? segs : null,
    };
  });
}

// Build a whole document's Markdown from its pages.
//   pages: [{ lines, bottom, height, note? } | { fragment }]  (fragment = ready text, e.g. OCR;
//          note = a line about the page, after its text)
//   opts:  { headings, pageBreaks, statusOf(seg) -> "same"|"del"|"ins" | null, keepChanges }
export function assemblePdf(pages, opts) {
  return layoutPdf(pages, opts).md;
}

// The same, also returning each page's paragraphs (for a Word file):
//   { md, pages: [{ paras: [{ lines, heading }], margins, bodySize, first, last }
//                 | { fragment }],
//     joins: [whether page i+1's first paragraph carries on page i's last],
//     running: [{ key, top, hits: [[page index, line]] }] (running headers and
//              footers; the one first appearance kept in the text has
//              line.running = key) }
// Each line's segs get the status their text was shown with (seg.status).
export function layoutPdf(pages, opts) {
  const running = dropRunningLines(pages);
  for (const g of running) for (const [, line] of g.hits) if (!line.running) renderLine(line, opts);

  const rendered = pages.map((p) => {
    const r = p.lines ? renderPage(p.lines, opts) : { md: p.fragment || "", fragment: p.fragment || "", first: null, last: null };
    // A note about the page ("scanned page — turn on OCR…"), after its text.
    if (p.note) r.md = r.md ? `${r.md}\n\n${p.note}` : p.note;
    return r;
  });

  let md = "";
  const joins = [];
  // How far up its page a line is (0 at the foot, 1 at the top).
  const up = (p, line) => (p.height ? (line.y - p.bottom) / p.height : 0.5);
  rendered.forEach((page, i) => {
    if (i > 0) {
      const prev = rendered[i - 1];
      // A sentence that runs on to the next page stays one paragraph: from
      // the foot of one page to the top of the next. (Text that stops well
      // up the page, a title above a plan, say, ends there.)
      const join = !opts.pageBreaks && !!prev.last && !!page.first &&
        up(pages[i - 1], prev.last) <= 0.3 && up(pages[i], page.first) >= 0.6 && continuesOnNextPage(prev.last, page.first);
      joins.push(join);
      if (opts.pageBreaks) md += "\n\n---\n\n";
      else md += join ? "\n" : "\n\n";
    }
    md += page.md;
  });

  // A change spanning several lines becomes one span rather than one per line.
  md = md
    .replace(/--\}([ \n])\{--/g, "$1")
    .replace(/\+\+\}([ \n])\{\+\+/g, "$1")
    .replace(/==\}([ \n])\{==/g, "$1");
  return { md, pages: rendered, joins, running };
}

// --- Running headers & footers ----------------------------------------
// A line near the top or bottom edge whose text (ignoring numbers, so
// "Page 3 of 20" matches "Page 4 of 20") repeats on several pages is a
// running header or footer — page numbers, form codes, "Initials ____"
// lines. Footers go; a running header keeps its first appearance, which is
// often the title of that part of the document. Returns the running lines
// found, by key, for the Word file's headers and footers.
function dropRunningLines(pages) {
  const textPages = pages.filter((p) => p.lines);
  if (textPages.length < 2) return [];
  const seen = new Map(); // key -> set of page indexes
  const tagged = [];
  pages.forEach((p, i) => {
    if (!p.lines || !p.height) return;
    for (const line of p.lines) {
      const rel = (line.y - p.bottom) / p.height;
      if (rel > 0.12 && rel < 0.9) continue;
      // (A mark where a picture is says so on every page it is on.)
      if (line.segs && line.segs.length && line.segs.every((s) => s.pictured)) continue;
      const norm = line.text.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
      if (!norm) continue;
      const key = (rel <= 0.12 ? "bottom|" : "top|") + norm;
      if (!seen.has(key)) seen.set(key, new Set());
      seen.get(key).add(i);
      tagged.push([line, key, i]);
    }
  });
  // Page numbers and copyright lines only need to repeat twice (e.g. a
  // two-page schedule inside a longer PDF); anything else needs three pages,
  // or both pages of a two-page document.
  const FURNITURE = /\bpage # of #|©|\(c\) #|copyright|all rights reserved/;
  const need = Math.min(3, textPages.length);
  // Lines read off a scan (by OCR) are page furniture only where they are on
  // at least half the scanned pages from the first to the last they are on:
  // a heading that happens to start a few of the scan's pages ("ARTICLE 5",
  // and a contents page's "ARTICLE 12") is text.
  const scanned = (line) => !!line.segs && line.segs.length > 0 && line.segs.every((s) => s.scan);
  const read = pages.map((p) => !!p.lines && p.lines.some(scanned));
  const notScanned = new Set(tagged.filter(([line]) => !scanned(line)).map(([, key]) => key));
  const sparse = new Set();
  for (const [key, on] of seen) {
    if (notScanned.has(key)) continue;
    const from = Math.min(...on);
    const to = Math.max(...on);
    let pagesRead = 0;
    for (let i = from; i <= to; i++) if (read[i]) pagesRead++;
    if (on.size < 0.5 * pagesRead) sparse.add(key);
  }
  const running = new Set();
  const groups = new Map();
  for (const [line, key, i] of tagged) {
    if (seen.get(key).size < (FURNITURE.test(key) ? 2 : need) || sparse.has(key)) continue;
    if (!groups.has(key)) groups.set(key, { key, top: key.startsWith("top|"), hits: [] });
    const g = groups.get(key);
    if (g.top && !g.hits.length) line.running = key;
    else running.add(line);
    g.hits.push([i, line]);
  }
  if (running.size) for (const p of pages) if (p.lines) p.lines = p.lines.filter((l) => !running.has(l));
  return [...groups.values()];
}

// --- One page ------------------------------------------------------------
function renderPage(lines, opts) {
  const out = [];
  let above = null; // the line drawn above, even one whose text was all deleted
  for (const line of lines) {
    const r = renderLine(line, opts);
    if (r) out.push({ ...line, ...r, above });
    above = line;
  }
  if (!out.length) return { md: "", first: null, last: null, paras: [] };

  // Body font size = the most common line size, used as the heading baseline.
  // Changed text (often a different font) doesn't count towards it.
  const bodySize = mode(out.map((l) => Math.round(l.hsize ?? l.size)));
  const margins = pageMargins(out);

  // Split the page into paragraphs, then render each: a heading on one line,
  // or the lines joined by line breaks.
  const paras = [];
  let prev = null;
  for (const line of out) {
    line.short = isShortLine(line, margins);
    line.heading = false;
    if (!prev || startsParagraph(prev, line, margins)) paras.push([]);
    paras[paras.length - 1].push(line);
    prev = line;
  }
  const plan = paras.map((para) => ({ lines: para, heading: opts.headings ? headingOf(para, bodySize) : null }));
  const md = plan
    .map(({ lines, heading }) => {
      if (heading === null) return lines.map((l) => l.md).join("\n").replace(BULLET_START, "- ");
      for (const l of lines) l.heading = true;
      const text = lines.map((l) => l.md).join(" ");
      return heading ? `${"#".repeat(heading)} ${text}` : `**${text}**`;
    })
    .join("\n\n");
  return { md, first: out[0], last: out[out.length - 1], paras: plan, margins, bodySize };
}

// A paragraph of up to three lines, all in larger text than the body (a title
// may wrap), is a heading; its level comes from the smallest of them. A single
// short, fully bold line is a minor heading. Size is judged on unchanged text
// (hsize), so a line that's large only because of an insertion or a typed-in
// form value isn't one. Returns the level (1–3), 0 for a minor heading, or
// null.
function headingOf(para, bodySize) {
  const plain = para.map((l) => l.plain).join(" ");
  if (para.length > 3 || plain.length > 120 * para.length) return null;
  const ratio = Math.min(...para.map((l) => (l.hsize == null ? 1 : l.hsize / bodySize)));
  if (plain.length <= 160) {
    if (ratio >= 2.0) return 1;
    if (ratio >= 1.5) return 2;
    if (ratio >= 1.18) return 3;
  }
  const [line] = para;
  if (para.length === 1 && line.bold && line.short && /[A-Za-z]/.test(plain) && plain.length <= 80) return 0;
  return null;
}

// The line's Markdown, with changes marked (or applied, when keepChanges is
// off). Returns null when nothing is left (e.g. a fully deleted line).
//   md:    the text, with {--…--} / {++…++} / {==…==} marks and {>>…<<} comments
//   plain: the visible text without marks
//   hsize: median size of the unchanged (preferably black) text, for spotting
//          headings; null if all of it changed
//   bsize: median size of the unchanged black text only; null if none
function renderLine(line, { statusOf, keepChanges }) {
  if (!line.segs || !statusOf) {
    return line.text ? { md: line.text, plain: line.text, hsize: line.size, bsize: line.size } : null;
  }
  let md = "";
  let plain = "";
  let open = "same";
  let carrySpace = false;
  const sizes = []; // unchanged text
  const black = []; // unchanged text that isn't coloured (e.g. not a form fill-in)
  for (const s of line.segs) {
    let status = statusOf(s);
    // With changes applied, an insertion is just text (in the Word file
    // without the redline's colour and underline).
    s.applied = !keepChanges && status === "ins";
    if (!keepChanges) {
      if (status === "del" || status === "comment") {
        s.status = "skip";
        carrySpace ||= s.space;
        continue;
      }
      status = "same";
    }
    s.status = status;
    if (status === "comment") {
      // A comment follows the text it's about, as a {>>…<<} of its own.
      if (open !== "same") md += CLOSE[open];
      open = "same";
      md += `{>>${s.text.trim().replace(/\\/g, "\\\\")}<<}`;
      carrySpace ||= s.space;
      continue;
    }
    const blank = !s.text.trim();
    if (blank) status = s.status = open; // spaces belong to the change around them
    let space = s.space || (carrySpace && !/^[,.;:!?)\]}]/.test(s.text));
    carrySpace = false;
    if (space) plain += " ";
    plain += s.text;
    if (status !== open) {
      if (open !== "same") md += CLOSE[open];
      if (space) md += " ";
      space = false;
      if (status !== "same") md += OPEN[status];
      open = status;
    }
    if (space) md += " ";
    md += s.text.replace(/\\/g, "\\\\"); // a bare "\" would escape a closing mark
    if ((status === "same" || status === "hl") && !blank && !s.field) {
      sizes.push(s.size);
      if (!s.color) black.push(s.size);
    }
  }
  if (open !== "same") md += CLOSE[open];

  plain = plain.replace(/[ \t]+/g, " ").trim();
  if (!plain && !md.includes("{>>")) return null;
  md = md
    .replace(/\{(--|\+\+|==)(\s+)/g, "$2{$1") // keep spaces outside the marks
    .replace(/(\s+)(--|\+\+|==)\}/g, "$2}$1")
    .replace(/--\}(\s*)\{--/g, "$1") // merge neighbouring spans of one kind
    .replace(/\+\+\}(\s*)\{\+\+/g, "$1")
    .replace(/==\}(\s*)\{==/g, "$1")
    .replace(/\s+\{>>/g, "{>>") // a comment sits right after its text
    .replace(/[ \t]+/g, " ")
    .trim();
  const hs = black.length ? black : sizes;
  return {
    md,
    plain,
    hsize: hs.length ? median(hs) : null,
    bsize: black.length ? median(black) : null,
  };
}

// --- Paragraphs -----------------------------------------------------------
// The page's usual left edge (most common line start) and right edge (90th
// percentile of line ends), from lines long enough to be body text.
function pageMargins(lines) {
  const body = lines.filter((l) => l.plain.length >= 15);
  const use = body.length ? body : lines;
  const left = mode(use.map((l) => Math.round(l.x0)));
  const rights = use.map((l) => l.x1).sort((a, b) => a - b);
  const right = rights[Math.min(rights.length - 1, Math.floor(rights.length * 0.9))];
  return { left, right, width: Math.max(right - left, 1) };
}

// A line that stops well short of the right edge ends its paragraph.
function isShortLine(line, { right, width }) {
  return line.x1 < right - Math.max(4 * line.size, 0.1 * width);
}

function startsParagraph(prev, line, margins) {
  // A noticeably larger vertical gap than line spacing. (Measured from the
  // line above as drawn, so deleted lines that were left out don't count.)
  const above = line.above || prev;
  if (above.y - line.y > 1.6 * Math.max(above.maxSize, line.maxSize)) return true;
  // The previous line stopped early, and this one doesn't carry on a sentence.
  if (prev.short && !/^[a-z]/.test(line.plain)) return true;
  // A change of text size, e.g. from a title to the text under it. Judged on
  // plain black text only: a line made up of a typed-in form value or an
  // insertion (often a different font size) stays in its paragraph.
  if (prev.bsize && line.bsize && Math.max(prev.bsize, line.bsize) >= 1.18 * Math.min(prev.bsize, line.bsize)) return true;
  // A new clause: an indented, numbered line; or after a finished sentence,
  // a numbered or an indented line.
  const indent = line.x0 - margins.left;
  const indented = indent > 1.2 * line.size && indent < 0.4 * margins.width;
  const numbered = ENUM_START.test(line.plain);
  if (numbered && indented) return true;
  return ENDS_SENTENCE.test(prev.plain) && (numbered || indented);
}

function continuesOnNextPage(last, first) {
  return (
    !last.heading && !first.heading && !last.short &&
    !ENDS_SENTENCE.test(last.plain) && !ENUM_START.test(first.plain)
  );
}

// --- Helpers -------------------------------------------------------------
// Is this character in a CJK block (Chinese/Japanese/Korean ideographs & kana)?
export function isCJK(ch) {
  if (!ch) return false;
  const c = ch.codePointAt(0);
  return (
    (c >= 0x3040 && c <= 0x30ff) || // hiragana + katakana
    (c >= 0x3400 && c <= 0x4dbf) || // CJK ext A
    (c >= 0x4e00 && c <= 0x9fff) || // CJK unified ideographs
    (c >= 0xac00 && c <= 0xd7a3) || // Hangul syllables
    (c >= 0xf900 && c <= 0xfaff) // CJK compatibility ideographs
  );
}

function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function mode(nums) {
  if (!nums.length) return 10;
  const counts = new Map();
  let best = nums[0];
  let bestCount = 0;
  for (const n of nums) {
    const c = (counts.get(n) || 0) + 1;
    counts.set(n, c);
    if (c > bestCount) {
      bestCount = c;
      best = n;
    }
  }
  return best;
}
