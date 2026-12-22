// PDF → Word that looks like the PDF. Each piece of text keeps its font, size,
// bold and italic, colour and underline; each paragraph its alignment,
// indents and spacing; the document its page size and margins. Paragraphs
// reflow (Word wraps the lines), except rows laid out with wide gaps, such as
// a table drawn without a grid, which keep their lines and get tab stops.
// Redlines become tracked changes, highlights and comments, as in
// md-to-docx.js. Running headers and footers go into Word's own, with page
// numbers as fields; pictures go where they are on the page.
//
// Input: the layout pdf-layout.js's layoutPdf() returns, plus
//   boxes:  each page's [left, bottom, width, height] in PDF units
//   images: each page's pictures, [{ x0, y0, x1, y1, file, key }] (see
//           pdf-images.js)
//   fonts:  Map of font id -> { name, widths } (see pdf-markup.js)
//   pageBreaks: start each PDF page on a new page

import { describeFont } from "./pdf-fonts.js";
import { commentAuthor } from "./md-to-docx.js";

const { docx, Diff } = window;

const AUTHOR = "Redline";
const DEFAULT_FONT = "Calibri";

// "Single" line spacing of common typefaces, as a multiple of the font size.
const NATURAL = {
  Calibri: 1.22, "Calibri Light": 1.22, Cambria: 1.172, "Times New Roman": 1.15, Arial: 1.149,
  "Arial Narrow": 1.149, "Courier New": 1.133, Georgia: 1.136, Verdana: 1.215, Tahoma: 1.207,
  "Segoe UI": 1.33, Garamond: 1.12, "Book Antiqua": 1.17, "Century Gothic": 1.23,
  "DejaVu Sans": 1.164, "DejaVu Serif": 1.164, "DejaVu Sans Mono": 1.164,
};

// A bullet or clause number standing alone before a gap.
const LIST_MARKER = /^(?:[•◦▪●‣➢►❖✓✔■□○∙·–-]|\(?(?:\d{1,3}(?:\.\d{1,3})*|[A-Za-z]|[ivxlcdmIVXLCDM]{1,6})[.):]|\d{1,3}(?:\.\d{1,3})+|\([A-Za-z0-9]{1,5}\)|§\s?\d[\d.]*)$/;
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7a3\uf900-\ufaff\uff00-\uffef]/;
const PUA_RE = /[\ue000-\uf8ff]/;
// Bullets drawn in a symbol font arrive as Unicode; in Word they go back to
// the symbol font's own characters, which look like the original.
const SYMBOL_CHARS = {
  "\u2022": ["Symbol", "\uf0b7"], "\u25aa": ["Wingdings", "\uf0a7"], "\u27a2": ["Wingdings", "\uf0d8"],
  "\u2713": ["Wingdings", "\uf0fc"], "\u2756": ["Wingdings", "\uf076"],
};
const BOX_RE = /^[☐☑☒]$/;
// How far below the baseline text reaches, as a share of its size.
const DESCENT = 0.22;
// How far above the baseline a single-spaced line reaches.
const ASCENT = 0.95;
// The size of the (empty) text in a paragraph that only holds a picture.
const MARK = 1;
// How tall the (empty) paragraph is whose border draws a line across the page.
const RULE_ROOM = 1;

// The text of the Word file's paragraphs, blank-line separated, with changes
// marked as in the Markdown — for redaction, whose result goes back in
// through pdfLayoutToDocxBlob's `redacted`. Headers and footers come last.
export function pdfLayoutText(layout) {
  return textParas(buildParagraphs(layout)).map((p) => markedText(p).text).join("\n\n");
}

export async function pdfLayoutToDocxBlob(layout, { redacted = null } = {}) {
  const built = buildParagraphs(layout);
  const { body } = built;
  let { paras, sections } = built;
  if (redacted != null) {
    const list = textParas(built);
    const clones = new Map(list.map((p) => [p, { ...p, pieces: p.pieces.map((x) => ({ ...x })) }]));
    applyRedaction([...clones.values()], redacted);
    // Pictures are left out (a signature or a logo may be just what was to
    // go); one that stood on its own keeps its room, empty.
    const swap = (p) => {
      const copy = { ...(clones.get(p) || p), floats: null };
      if (p.table) copy.table = { ...p.table, cells: p.table.cells.map((c) => ({ ...c, specs: c.specs.map(swap) })) };
      return copy;
    };
    paras = paras.map(swap);
    sections = sections.map((s) => {
      const copy = { ...s };
      for (const side of SIDES) if (s[side]) copy[side] = s[side].map(swap);
      return copy;
    });
  }

  const {
    Document, Packer, Paragraph, TextRun, Tab, AlignmentType, HeadingLevel, LineRuleType,
    TabStopType, PageOrientation, InsertedTextRun, DeletedTextRun, CommentRangeStart,
    CommentRangeEnd, CommentReference, Header, Footer, SimpleField, SectionType, ImageRun,
    RunProperties, HorizontalPositionRelativeFrom, VerticalPositionRelativeFrom, TextWrappingType,
    TextWrappingSide, Table, TableRow, TableCell, WidthType, TableLayoutType, HeightRule, BorderStyle,
    VerticalAlignTable,
  } = docx;
  const D = {
    TextRun, Tab, InsertedTextRun, DeletedTextRun, CommentRangeStart, CommentRangeEnd, CommentReference, Paragraph,
    SimpleField,
  };
  const state = { nextId: 1, comments: [], date: new Date().toISOString(), tracked: false };
  const ALIGN = { left: AlignmentType.LEFT, center: AlignmentType.CENTER, right: AlignmentType.RIGHT, both: AlignmentType.JUSTIFIED };

  // A picture's run, sized as on the page: in the text (a paragraph of its
  // own), or floating at a place on the page or by its paragraph.
  const WRAP = {
    none: TextWrappingType.NONE, behind: TextWrappingType.NONE, square: TextWrappingType.SQUARE,
    topAndBottom: TextWrappingType.TOP_AND_BOTTOM,
  };
  let pictures = 0;
  const pictureRun = (img, f = null) => {
    const id = ++pictures; // each its own (Word can refuse a file where two share one)
    const run = new ImageRun({
      type: img.file.type,
      data: img.file.data,
      transformation: { width: px(img.x1 - img.x0), height: px(img.y1 - img.y0) },
      altText: { id, name: `Picture ${id}` },
      ...(f
        ? {
            floating: {
              horizontalPosition: { relative: HorizontalPositionRelativeFrom.PAGE, offset: emu(f.x) },
              verticalPosition: {
                relative: f.rel === "page" ? VerticalPositionRelativeFrom.PAGE : VerticalPositionRelativeFrom.LINE,
                offset: emu(f.y),
              },
              wrap: { type: WRAP[f.wrap], side: TextWrappingSide.BOTH_SIDES },
              margins: { top: emu(f.distT || 0), bottom: emu(f.distB || 0), left: 0, right: 0 },
              allowOverlap: true,
              behindDocument: f.wrap === "behind",
            },
          }
        : {}),
    });
    // In a line of its own, the picture's line has no room under it for text.
    if (!f && run.root[0] instanceof RunProperties) run.root[0] = new RunProperties({ size: 2 * MARK });
    return run;
  };
  const spacingOf = (p) => ({ before: tw(p.before), after: 0, line: Math.round(240 * p.line), lineRule: LineRuleType.AUTO });
  // An empty paragraph exactly this tall: room before a table (which can't
  // have space above it), or between two tables, which would otherwise run
  // together.
  const spacer = (h, pageBreak = false) =>
    new Paragraph({
      children: [],
      spacing: { before: 0, after: 0, line: tw(Math.max(h, 0.5)), lineRule: LineRuleType.EXACT },
      run: { size: 2 * MARK },
      ...(pageBreak ? { pageBreakBefore: true } : {}),
    });
  const NO_LINE = { style: BorderStyle.NIL, size: 0, color: "auto" };
  const lineLook = (r) => (r ? { style: BorderStyle.SINGLE, size: eighths(r.thick), color: hexOf(r.color) } : NO_LINE);
  // A grid of the page's, as a table: columns and rows sized as drawn, each
  // side of a cell ruled where the PDF draws a line along it.
  const toTable = (p) => {
    const { xs, ys, cells } = p.table;
    const rows = ys.slice(1).map(() => []);
    for (const cell of cells) rows[cell.r].push(cell);
    return new Table({
      rows: rows.map((list, r) =>
        new TableRow({
          height: { value: tw(ys[r] - ys[r + 1]), rule: HeightRule.ATLEAST },
          children: list.map((cell) =>
            new TableCell({
              children: cell.specs.length ? cell.specs.map(toParagraph) : [spacer(MARK)],
              ...(cell.span > 1 ? { columnSpan: cell.span } : {}),
              ...(cell.rows > 1 ? { rowSpan: cell.rows } : {}),
              width: { size: tw(xs[cell.c + cell.span] - xs[cell.c]), type: WidthType.DXA },
              verticalAlign: VerticalAlignTable.TOP,
              borders: {
                top: lineLook(cell.sides.top), bottom: lineLook(cell.sides.bottom),
                left: lineLook(cell.sides.left), right: lineLook(cell.sides.right),
              },
            })),
        })),
      columnWidths: xs.slice(1).map((x, c) => tw(x - xs[c])),
      width: { size: tw(xs[xs.length - 1] - xs[0]), type: WidthType.DXA },
      layout: TableLayoutType.FIXED,
      indent: { size: tw(p.left), type: WidthType.DXA },
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      borders: { top: NO_LINE, bottom: NO_LINE, left: NO_LINE, right: NO_LINE, insideHorizontal: NO_LINE, insideVertical: NO_LINE },
    });
  };
  // The Word blocks for a run of paragraphs: tables get the room above them
  // from a spacer, and never start or end a run (two tables in a row, or a
  // table last, would run into what follows).
  const toBlocks = (list) => {
    const out = [];
    list.forEach((p, i) => {
      if (!p.table) {
        out.push(toParagraph(p));
        return;
      }
      if (p.before >= 0.5 || p.pageBreak || (i > 0 && list[i - 1].table)) out.push(spacer(p.before, p.pageBreak));
      out.push(toTable(p));
      if (i === list.length - 1) out.push(spacer(MARK));
    });
    return out;
  };
  const toParagraph = (p) => {
    if (p.rule) {
      // A line drawn across the page: the bottom border of a paragraph
      // that's hardly there.
      return new Paragraph({
        children: [],
        indent: { left: tw(p.left), right: tw(p.right) },
        spacing: { before: tw(p.before), after: 0, line: tw(RULE_ROOM), lineRule: LineRuleType.EXACT },
        border: { bottom: { ...lineLook(p.rule), space: 0 } },
        run: { size: 2 * MARK },
        ...(p.pageBreak ? { pageBreakBefore: true } : {}),
      });
    }
    if (p.image) {
      const breakBefore = p.pageBreak ? { pageBreakBefore: true } : {};
      if (redacted != null) {
        // The room the picture took, left empty.
        const room = { ...spacingOf(p), line: tw(p.image.y1 - p.image.y0), lineRule: LineRuleType.EXACT };
        return new Paragraph({ children: [], spacing: room, ...breakBefore });
      }
      return new Paragraph({
        children: [pictureRun(p.image)],
        alignment: ALIGN[p.align],
        ...(p.left ? { indent: { left: tw(p.left) } } : {}),
        spacing: spacingOf(p),
        run: { size: 2 * MARK },
        ...breakBefore,
      });
    }
    return new Paragraph({
      children: [...(p.floats || []).map((f) => pictureRun(f.img, f)), ...(p.mark ? [] : runsOf(p, D, state))],
      ...(p.heading ? { heading: HeadingLevel[`HEADING_${p.heading}`], keepNext: true } : {}),
      alignment: ALIGN[p.align],
      indent: {
        ...(p.left ? { left: tw(p.left) } : {}),
        ...(p.right ? { right: tw(p.right) } : {}),
        ...(p.first > 0 ? { firstLine: tw(p.first) } : p.first < 0 ? { hanging: tw(-p.first) } : {}),
      },
      spacing: spacingOf(p),
      ...(p.tabs.length ? { tabStops: p.tabs.map((x) => ({ type: TabStopType.LEFT, position: tw(x) })) } : {}),
      ...(p.pageBreak ? { pageBreakBefore: true } : {}),
      ...(p.mark ? { run: { size: 2 * MARK } } : {}),
    });
  };
  // Every section says what its header and footer are (an empty one too), so
  // none carries on from the section before.
  const withSides = sections.some((s) => SIDES.some((side) => s[side] && s[side].length));
  // A section with no header or footer still has one (or it would carry on
  // the section before's), with a paragraph that takes no room: a blank line
  // in a footer as low as the margin would raise the foot of the page.
  const blank = () => new Paragraph({
    children: [],
    spacing: { before: 0, after: 0, line: tw(MARK), lineRule: LineRuleType.EXACT },
    run: { size: 2 * MARK },
  });
  const side = (Kind, list) => new Kind({ children: list && list.length ? list.map(toParagraph) : [blank()] });

  // Headings look as the PDF has them (each run says so), not like a
  // template's: the style itself is plain body text.
  const headingStyle = {
    run: { font: body.font, size: body.half, bold: false, italics: false },
    paragraph: { spacing: { before: 0, after: 0 } },
  };
  // Each section's paper size and margins (they change with the PDF's).
  const pageProps = (page) => ({
    size: {
      width: tw(Math.min(page.width, page.height)),
      height: tw(Math.max(page.width, page.height)),
      orientation: page.width > page.height ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT,
    },
    margin: {
      top: tw(page.top), right: tw(page.right), bottom: tw(page.bottom), left: tw(page.left),
      header: tw(page.header), footer: tw(page.footer),
    },
  });
  const doc = new Document({
    styles: {
      default: {
        document: { run: { font: body.font, size: body.half }, paragraph: { spacing: { after: 0 } } },
        heading1: headingStyle,
        heading2: headingStyle,
        heading3: headingStyle,
      },
    },
    sections: sections.map((s, k) => {
      const children = toBlocks(paras.filter((p) => p.section === k));
      return {
        properties: {
          ...(k > 0 ? { type: SectionType.NEXT_PAGE } : {}),
          ...(s.title ? { titlePage: true } : {}),
          page: { ...pageProps(s.page), ...(s.start != null ? { pageNumbers: { start: s.start } } : {}) },
        },
        ...(withSides
          ? {
              headers: { default: side(Header, s.header), ...(s.title ? { first: side(Header, s.firstHeader) } : {}) },
              footers: { default: side(Footer, s.footer), ...(s.title ? { first: side(Footer, s.firstFooter) } : {}) },
            }
          : {}),
        children: children.length ? children : [new Paragraph({})],
      };
    }),
    // Known only once the paragraphs above have been made.
    ...(state.tracked ? { features: { trackRevisions: true } } : {}),
    ...(state.comments.length ? { comments: { children: state.comments } } : {}),
  });
  return Packer.toBlob(doc);
}

const SIDES = ["header", "firstHeader", "footer", "firstFooter"];

// The paragraphs with text (a table's, cell by cell), the headers' and
// footers' after the body's.
function textParas(built) {
  const list = [];
  const add = (p) => {
    if (p.table) for (const cell of p.table.cells) cell.specs.forEach(add);
    else if (p.pieces.length) list.push(p);
  };
  built.paras.forEach(add);
  for (const s of built.sections) for (const side of SIDES) if (s[side]) s[side].forEach(add);
  return list;
}

// --- From the layout to paragraphs ---------------------------------------
// Each paragraph: { pieces, align, left, right, first, before, line, tabs,
// heading, pageBreak, section, floats } — lengths in points, line spacing as
// a multiple of single. A piece is { kind: "text", text, status, fmt } |
// { kind: "tab" } | { kind: "break" } | { kind: "comment", text } |
// { kind: "field", field, fmt } (a page number). A paragraph that is just a
// picture has `image` instead of pieces; `floats` are pictures anchored to
// a paragraph: [{ img, x, y, rel: "page" | "line", wrap, distT, distB }].
function buildParagraphs(layout) {
  if (layout._built) return layout._built;
  // What is there for Markdown only — a note on handwriting, or a mark where
  // a picture is, both kept in a picture here — isn't in the Word file: a
  // line of nothing else isn't a line here.
  const markOnly = (l) => !!l.segs && l.segs.length > 0 && l.segs.every((s) => s.pictured);
  for (const pg of layout.pages) {
    if (!pg.paras) continue;
    for (const para of pg.paras) para.lines = para.lines.filter((l) => !markOnly(l));
    pg.paras = pg.paras.filter((p) => p.lines.length);
    const lines = pg.paras.flatMap((p) => p.lines);
    pg.first = lines[0] || null;
    pg.last = lines[lines.length - 1] || null;
  }
  const everyLine = [
    ...layout.pages.flatMap((pg) => (pg.paras || []).flatMap((p) => p.lines)),
    ...(layout.running || []).flatMap((g) => g.hits.map(([, line]) => line)),
  ];
  for (const line of everyLine) for (const s of line.segs || []) if (s.pictured) s.status = "skip";
  const descs = new Map();
  const fontOf = (id) => {
    if (!descs.has(id)) {
      const f = layout.fonts.get(id);
      descs.set(id, f ? describeFont(f.name, f.widths) : { family: null, bold: false, italic: false, symbol: false });
    }
    return descs.get(id);
  };
  const body = bodyStyle(layout, fontOf);
  const setupOf = pageSetups(layout); // each page's size and margins in Word
  const ctx = { fontOf, body };

  // Running headers and footers go into the Word file's own, so the one
  // kept in the text comes out of it; so does a picture at the top or foot of
  // the pages (a letterhead's logo), unless that would break the file up.
  const lineGroups = layout.running || [];
  let pictureGroups = runningPictures(layout);
  let plan = planSections(layout, [...lineGroups, ...pictureGroups]);
  if (!plan && pictureGroups.length) {
    pictureGroups = [];
    plan = planSections(layout, lineGroups);
  }
  const sections = splitBySize(plan || [{ from: 0, to: layout.pages.length - 1 }], pageRuns(layout));
  const sectionOf = [];
  sections.forEach((s, k) => {
    s.page = setupOf[s.from];
    for (let i = s.from; i <= s.to; i++) sectionOf[i] = k;
  });
  // (What OCR read at the top or foot of scanned pages doesn't go into them,
  // so the one kept in the text stays there.)
  const moved = new Set(plan ? lineGroups.filter((g) => !scanOnly(g)).map((g) => g.key) : []);
  const movedPictures = new Set(plan ? pictureGroups.flatMap((g) => g.hits.map(([, img]) => img)) : []);
  if (plan) for (const s of sections) addSides(s, layout, s.page, ctx);

  const paras = [];
  const firstOnPage = []; // each page's first line, and its paragraph
  const floats = []; // pictures to float by the text, once its spacing is known
  const crowded = []; // pages reaching lower than Word's margins, with page breaks
  const specOf = new Map(); // line -> the paragraph it went into
  let last = null; // the paragraph before, and the line it ended on
  layout.pages.forEach((pg, pi) => {
    const section = sectionOf[pi];
    const newSection = pi > 0 && section !== sectionOf[pi - 1];
    if (!pg.paras) {
      for (const block of (pg.fragment || "").split(/\n{2,}/)) {
        const text = block.replace(/\s*\n\s*/g, " ").trim();
        if (!text) continue;
        const italic = /^\*\(.*\)\*$/.test(text);
        const spec = plainParagraph(italic ? text.slice(1, -1) : text, italic, ctx);
        spec.section = section;
        paras.push(spec);
      }
      last = null;
      return;
    }
    let joined = pi > 0 && layout.joins[pi - 1] && !newSection;
    let parts = [];
    for (const para of pg.paras) {
      const lines = para.lines.filter((l) => !(l.running && moved.has(l.running)));
      if (lines.length) parts.push({ para, lines });
    }
    let pictures = ((layout.images && layout.images[pi]) || []).filter((img) => !movedPictures.has(img));
    // Ruled grids take the text (and pictures) inside them, as tables. A
    // paragraph carried on from the page before isn't, if a table took its start.
    let { grids, loose } = findGrids(layout.art && layout.art[pi]);
    if (grids.length) {
      const start = parts.length ? parts[0].lines[0] : null;
      parts = takeGridLines(parts, grids);
      grids = grids.filter((g) => g.cells.some((c) => c.lines.length));
      if (joined && (!parts.length || parts[0].lines[0] !== start)) joined = false;
      pictures = pictures.filter((img) => !putInGrid(img, grids));
      for (const g of grids) fillCells(g, ctx);
    }
    const page = setupOf[pi];
    // Where the page's text runs (to judge what's centred, or full width),
    // and where Word's margins are (indents are measured from them: a page
    // set narrower than the others of its section keeps its place). A page
    // with no text on it (all pictures) goes by Word's.
    const box = layout.boxes[pi];
    const word = { origin: box[0] + page.left, end: box[0] + box[2] - page.right };
    const M = { left: word.origin, right: word.end, width: Math.max(1, box[2] - page.left - page.right), ...pg.margins, ...word };
    const rules = looseRules(loose, parts, M, layout.boxes[pi], page);
    const { blocks, floating } = sortPictures(pictures, parts, layout.boxes[pi], page, joined);
    // A picture of its own, a table or a line across the page goes in among
    // the paragraphs where it comes down the page; a paragraph carried on
    // from the page before still comes first.
    const queue = [
      ...blocks.map((img) => ({ img, top: img.y1, bottom: img.y0 })),
      ...grids.map((grid) => ({ grid, top: grid.ys[0], bottom: grid.ys[grid.ys.length - 1] })),
      ...rules.map((rule) => ({ rule, top: rule.at + rule.thick / 2, bottom: rule.at - rule.thick / 2 })),
    ].sort((a, b) => b.top - a.top);
    const items = [];
    for (const part of parts) {
      const top = part.lines[0].y + ASCENT * lineSize(part.lines[0]);
      while (queue.length && queue[0].bottom >= top - 2) items.push(queue.shift());
      items.push(part);
    }
    items.push(...queue);
    if (joined && items.length && !items[0].lines) {
      const at = items.findIndex((it) => it.lines);
      if (at > 0) items.unshift(...items.splice(at, 1));
    }

    // A page whose pictures and text together are taller than Word's page
    // (a plan under its heading, reaching into the margins) has its pictures
    // made smaller to fit, rather than run on to the next page — where the
    // pictures are a good part of the page and half their size or more is
    // enough (a quarter for boxes filled in plain, redactions, which have no
    // detail to lose). (With some room to spare: text can take a little more
    // room in Word than it did in the PDF.)
    const room = box[3] - page.top - page.bottom - 6;
    let fit = 1;
    const tall = items.reduce((sum, it) => sum + (it.img ? it.img.y1 - it.img.y0 : 0), 0);
    const tops = items.map((it) => (it.lines ? it.lines[0].y + ASCENT * lineSize(it.lines[0]) : it.top));
    const ends = items.map((it) => (it.lines ? it.lines[it.lines.length - 1].y - DESCENT * lineSize(it.lines[it.lines.length - 1]) : it.bottom));
    const extent = items.length ? Math.max(...tops) - Math.min(...ends) : 0;
    if (tall >= 0.25 * room) {
      const k = (0.95 * room - 1.1 * Math.max(0, extent - tall)) / tall;
      const least = items.every((it) => !it.img || it.img.plain) ? 0.25 : 0.5;
      if (extent > room && k >= least) fit = Math.min(1, k);
    }

    const onPage = []; // the paragraphs that start on this page
    for (const item of items) {
      const first = !onPage.length && !(joined && last && last.joinedOn === pi);
      let spec;
      let lines;
      if (!item.lines) {
        if (item.img) spec = imageParagraph(item.img, M, ctx, { box, width: box[2] - 36, height: Math.min(room, fit * (item.img.y1 - item.img.y0)) });
        else if (item.grid) spec = tableParagraph(item.grid, M);
        else spec = ruleParagraph(item.rule, M, layout.boxes[pi][2] - page.left - page.right);
        lines = spec.lastLine ? [spec.firstLine, spec.lastLine] : [spec.firstLine];
      } else {
        lines = item.lines;
        if (first && joined && last && isText(last.spec)) {
          // Carries on from the page before: same paragraph.
          appendLines(last.spec, lines, ctx);
          for (const l of lines) specOf.set(l, last.spec);
          firstOnPage.push({ spec: last.spec, line: lines[0], pi });
          last = { spec: last.spec, line: lines[lines.length - 1], joinedOn: pi };
          continue;
        }
        spec = paragraphOf({ ...item.para, lines }, M, ctx);
        if (!spec) continue;
        spec.firstLine = lines[0];
      }
      for (const l of lines) specOf.set(l, spec);
      spec.section = section;
      spec.page = pi;
      if (first) firstOnPage.push({ spec, line: lines[0], pi });
      // How far down from the line before it starts (on the same page), and
      // how much of that the bigger or smaller text below that line takes.
      if (!first && last) {
        spec.drop = last.line.y - lines[0].y;
        spec.dropFix = DESCENT * (lineSize(last.line) - lineSize(lines[0]));
      }
      if (first && pi > 0 && paras.length && !joined && !newSection) {
        const prev = layout.pages[pi - 1];
        const box = layout.boxes[pi - 1];
        // A new page in the PDF starts one in Word when asked, or when the
        // page before ended well short of its foot (a chapter's end).
        const free = prev.last ? prev.last.y - box[1] - setupOf[pi - 1].bottom : 0;
        spec.pageBreak = layout.pageBreaks || (!!prev.last && free > 0.25 * box[3]);
      }
      paras.push(spec);
      onPage.push(spec);
      // The spacing below is measured from the lower of this and what came
      // before it on the page: a picture that starts beside a paragraph's
      // first lines and ends above its last comes after it, but the space
      // under it is the paragraph's.
      const end = lines[lines.length - 1];
      last = { spec, line: !first && last && last.line.y < end.y ? last.line : end };
    }
    for (const f of floating) floats.push({ ...f, page: pi, onPage });
    // (Less the room a picture floating at the page's foot or top takes, such
    // as a box filled in under the last paragraph: the text is kept clear of it.)
    let textTop = box[1] + box[3] - page.top;
    let textFoot = box[1] + page.bottom;
    for (const f of floating) {
      if (f.kind === "bottom") textFoot = Math.max(textFoot, f.img.y1 + f.gap);
      else if (f.kind === "top") textTop = Math.min(textTop, f.img.y0 - f.gap);
    }
    const lost = box[3] - page.top - page.bottom - (textTop - textFoot);
    const over = extent - (1 - fit) * tall - (room - lost - 4);
    if (layout.pageBreaks && over > 0) crowded.push({ onPage, over });
  });

  // The space above a paragraph is what's left of the drop from the line
  // before. (One-line paragraphs are single spaced: Word and LibreOffice put
  // the extra room of wider spacing in different places, above or below the
  // line, so it would land them in different places.)
  for (const p of paras) {
    if (p.drop) p.before = Math.max(0, roundHalf(p.drop - p.pitch - (p.dropFix || 0)));
  }
  // With each PDF page on a page of its own, a page whose text reaches
  // lower than Word's margins (a page number near the foot, set lower than
  // on most pages) has the space between its paragraphs made smaller to fit,
  // rather than run on to a page of its own.
  for (const { onPage, over } of crowded) {
    const rest = onPage.slice(1);
    const space = rest.reduce((sum, p) => sum + p.before, 0);
    if (!space) continue;
    const k = Math.max(0, 1 - over / space);
    for (const p of rest) p.before = Math.floor(2 * p.before * k) / 2;
  }
  for (const f of floats) placeFloat(f, specOf, layout.boxes[f.page]);
  // Word puts the extra room of wider line spacing above each line, so a page
  // whose first paragraph is spaced out starts that much lower.
  const extras = new Map(); // page setup -> its pages' extra room
  for (const { spec, line, pi } of firstOnPage) {
    const list = extras.get(setupOf[pi]) || [];
    list.push(Math.max(0, spec.line - 1) * naturalHeight(line, spec.size, spec.font, ctx));
    extras.set(setupOf[pi], list);
  }
  for (const [page, list] of extras) {
    page.top = Math.max(18, page.top - median(list));
    page.header = Math.min(page.header, page.top);
  }

  const built = {
    paras: paras.filter((p) => !isText(p) || p.floats || p.pieces.some((x) => x.kind !== "text" || x.text.trim())),
    body,
    sections,
  };
  layout._built = built;
  return built;
}

// The document's main font and size: those of most of its text.
function bodyStyle(layout, fontOf) {
  const families = new Map();
  const sizes = new Map();
  for (const pg of layout.pages) {
    for (const para of pg.paras || []) {
      for (const line of para.lines) {
        for (const s of line.segs || []) {
          if (s.status && s.status !== "same") continue;
          const n = s.text.trim().length;
          if (!n) continue;
          const d = fontOf(s.fontName);
          if (d.family && !d.symbol) families.set(d.family, (families.get(d.family) || 0) + n);
          const half = Math.round(s.size * 2);
          sizes.set(half, (sizes.get(half) || 0) + n);
        }
      }
    }
  }
  const top = (m, fallback) => [...m].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;
  const half = Math.min(144, Math.max(12, top(sizes, 22)));
  return { font: top(families, DEFAULT_FONT), half };
}

// Page size and margins for these pages (PDF page indexes): the first one's
// size, and the margins most of them have around their text (the fuller
// pages' at top and bottom, so Word's pages hold as much); where headers and
// footers sit. What the pages can't tell comes from `fallback`.
function pageSetup(layout, pages, fallback = null) {
  const [, , width, height] = layout.boxes[pages[0]] || [0, 0, 612, 792];
  const sides = { left: [], right: [], top: [], bottom: [] };
  const sizes = [];
  for (const i of pages) {
    const pg = layout.pages[i];
    if (!pg.paras || !pg.paras.length || !layout.boxes[i]) continue;
    const [, y0, , h] = layout.boxes[i];
    const lines = pg.paras.flatMap((p) => p.lines).filter((l) => !l.running);
    if (lines.length < 3) continue;
    sizes.push(pg.bodySize);
    const across = textSides(pg, layout.boxes[i]);
    if (across) {
      sides.left.push(across[0]);
      sides.right.push(across[1]);
    }
    sides.top.push(y0 + h - Math.max(...lines.map((l) => l.y + ASCENT * lineSize(l))));
    sides.bottom.push(Math.min(...lines.map((l) => l.y - DESCENT * lineSize(l))) - y0);
  }
  const mine = new Set(pages);
  const heads = new Map();
  const feet = new Map();
  for (const g of layout.running || []) {
    for (const [i, line] of g.hits) {
      if (!mine.has(i) || !layout.boxes[i]) continue;
      const [, y0, , h] = layout.boxes[i];
      if (g.top) heads.set(i, Math.min(heads.get(i) ?? Infinity, y0 + h - line.y - ASCENT * lineSize(line)));
      else feet.set(i, Math.min(feet.get(i) ?? Infinity, line.y - DESCENT * lineSize(line) - y0));
    }
  }
  const side = (list, other, q = 0.5) => Math.min(144, Math.max(18, list.length ? quantile(list, q) : other));
  const top = side(sides.top, fallback ? fallback.top : 72, 0.25);
  // A little room to spare at the foot, so a page's last line, should it come
  // out a touch lower in Word, doesn't go over to the next page.
  const bottom = side(sides.bottom.map((v) => v - 0.4 * (sizes.length ? median(sizes) : 10)), fallback ? fallback.bottom : 72, 0.25);
  const edge = (map, margin, other) =>
    Math.min(margin, Math.max(9, map.size ? median([...map.values()]) : other ?? Math.min(36, margin / 2)));
  return {
    width: width || 612,
    height: height || 792,
    left: side(sides.left, fallback ? fallback.left : 72),
    right: side(sides.right, fallback ? fallback.right : 72),
    top,
    bottom,
    header: edge(heads, top, fallback && fallback.header),
    footer: edge(feet, bottom, fallback && fallback.footer),
  };
}

// Pages of one run (pageRuns()) share a page setup. Returns each page's.
function pageSetups(layout) {
  const all = layout.pages.map((_, i) => i);
  const whole = pageSetup(layout, all);
  const keys = pageRuns(layout);
  if (new Set(keys).size < 2) return all.map(() => whole);
  const setups = new Map();
  for (const key of new Set(keys)) setups.set(key, pageSetup(layout, all.filter((i) => keys[i] === key), whole));
  return keys.map((key) => setups.get(key));
}

// Runs of pages to set up alike, one Word section each (or more): each
// paper size, and within one, pages whose text spans the page differently
// from those before them from then on — a scanned document after a typed
// one, its text set in twice as far. One set of margins for both would
// squeeze the one's lines or spread the other's. (A page that differs, a
// cover or a signature page, doesn't start a run.) Returns each page's run,
// as a key.
function pageRuns(layout) {
  const sizes = sizeKeys(layout);
  const sides = layout.pages.map((pg, i) => textSides(pg, layout.boxes[i]));
  const fits = (a, b) => Math.abs(a[0] - b[0]) <= 36 && Math.abs(a[1] - b[1]) <= 36;
  let run = 0;
  let seen = [];
  let ref = null;
  return sides.map((s, i) => {
    let start = i > 0 && sizes[i] !== sizes[i - 1];
    if (!start && s && ref && !fits(s, ref)) {
      // Most of the next few pages (or all that are left) are like this one.
      const next = [];
      for (let j = i + 1; j < sides.length && next.length < 3 && sizes[j] === sizes[i]; j++) if (sides[j]) next.push(sides[j]);
      start = next.filter((v) => fits(v, s) && !fits(v, ref)).length >= Math.min(2, next.length);
    }
    if (start) {
      run++;
      seen = [];
      ref = null;
    }
    if (s && (!ref || fits(s, ref))) {
      seen.push(s);
      ref = [median(seen.map((v) => v[0])), median(seen.map((v) => v[1]))];
    }
    return `${sizes[i]}#${run}`;
  });
}

// How far in from the left and right edges of the page its text goes, as
// [left, right], or null for a page with too little text to tell. Its
// fuller lines' (a page number or a few words can sit anywhere): the one
// furthest out on the left (most lines are often indented), and most of
// them on the right.
function textSides(pg, box) {
  if (!pg.paras || !box) return null;
  const lines = pg.paras.flatMap((p) => p.lines).filter((l) => !l.running && (l.plain || "").length >= 15);
  if (lines.length < 3) return null;
  const [x0, , w] = box;
  const rights = lines.map((l) => l.x1).sort((a, b) => a - b);
  return [Math.min(...lines.map((l) => l.x0)) - x0, x0 + w - rights[Math.floor(0.9 * (rights.length - 1))]];
}

// Each page's paper size, as "612x792" (a page without one takes the size of
// the page before it).
function sizeKeys(layout) {
  const keys = layout.pages.map((_, i) => {
    const b = layout.boxes[i];
    return b ? `${Math.round(b[2])}x${Math.round(b[3])}` : null;
  });
  const first = keys.find(Boolean) || "612x792";
  keys.forEach((k, i) => (keys[i] = k || (i ? keys[i - 1] : first)));
  return keys;
}

// The sections split where the paper size changes (a Letter addendum after a
// Legal form): Word sets the size, and the margins, section by section. The
// part after a split carries on the section's header, footer and numbering.
function splitBySize(sections, keys) {
  const out = [];
  for (const s of sections) {
    let from = s.from;
    for (let i = s.from + 1; i <= s.to + 1; i++) {
      if (i <= s.to && keys[i] === keys[i - 1]) continue;
      out.push(from === s.from ? { ...s, to: i - 1 } : { ...s, from, to: i - 1, title: false, start: undefined });
      from = i;
    }
  }
  return out;
}

// --- Headers and footers --------------------------------------------------
// The Word file's sections: where the PDF's running headers and footers
// change, or their page numbers start again, a new section starts with its
// own header and footer. A first page without some of what the pages after
// it have at the top or foot is that section's title page. Returns null when
// there are none, or so many that the file would break up page by page.
//   [{ from, to, title, start }] (PDF page indexes; start: the first page's
//   number, when Word's own count wouldn't give it)
//   groups: the running lines (and pictures), as layoutPdf's `running`
function planSections(layout, groups) {
  const n = layout.pages.length;
  if (!groups.length || n < 2) return null;
  const on = Array.from({ length: n }, () => new Map()); // page -> group -> line
  groups.forEach((g, gi) => {
    // What OCR read at the top or foot of scanned pages (their page numbers)
    // is left out: read a little differently from page to page, it would
    // break the file into sections, each with a header or footer that is
    // right for one page.
    if (scanOnly(g)) return;
    for (const [i, line] of g.hits) if (!on[i].has(gi)) on[i].set(gi, line);
  });
  const sig = on.map((m) => [...m.keys()].sort((a, b) => a - b).join(","));
  const starts = [0];
  for (let i = 1; i < n; i++) {
    let split = sig[i] !== sig[i - 1];
    for (const [gi, line] of on[i]) {
      if (split) break;
      const a = numbersIn(on[i - 1].get(gi));
      const b = numbersIn(line);
      split = a.length !== b.length || a.some((v, j) => b[j] !== v && b[j] !== v + 1);
    }
    if (split) starts.push(i);
  }
  const secs = [];
  starts.forEach((from, k) => {
    const s = { from, to: (k + 1 < starts.length ? starts[k + 1] : n) - 1, title: false, on, groups };
    const prev = secs[secs.length - 1];
    // The page before was a title page: it had less at its top and foot.
    if (prev && prev.from === prev.to && !prev.title && on[prev.from].size < on[from].size &&
        [...on[prev.from].keys()].every((gi) => on[from].has(gi))) {
      prev.to = s.to;
      prev.title = true;
    } else secs.push(s);
  });
  if (secs.length > 1 + n / 4) return null;

  // Page numbers: the number on the section's first page, when it doesn't
  // carry on from the section before.
  let end = 0; // the PDF's number for the last page so far
  for (const s of secs) {
    s.fields = new Map();
    let start = null;
    for (const gi of new Set([...on[s.from].keys(), ...on[s.to].keys()])) {
      const f = fieldsOf(groups[gi], s, n, secs.length === 1);
      if (!f) continue;
      s.fields.set(gi, f.kinds);
      if (start == null && f.start != null) start = f.start;
    }
    if (start != null && start >= 0) {
      if (start !== end + 1) s.start = start;
      end = start + s.to - s.from;
    } else end += s.to - s.from + 1;
  }
  return secs;
}

// Which numbers in a running line are page numbers, and which the number of
// pages: a number that goes up with the page is the page number; one that
// follows it and stays the same is the page count, if it is the section's or
// the document's.
function fieldsOf(g, s, n, single) {
  const hits = g.hits.filter(([i]) => i >= s.from && i <= s.to).map(([i, line]) => [i, numbersIn(line)]);
  if (hits.length < 2) return null;
  const count = hits[0][1].length;
  if (!count || hits.some(([, v]) => v.length !== count)) return null;
  const kinds = [];
  let start = null;
  for (let j = 0; j < count; j++) {
    const shift = hits[0][1][j] - hits[0][0];
    const v = hits[0][1][j];
    if (hits.every(([i, nums]) => nums[j] - i === shift)) {
      kinds.push("PAGE");
      start ??= s.from + shift;
    } else if (kinds[j - 1] === "PAGE" && hits.every(([, nums]) => nums[j] === v)) {
      kinds.push(v === s.to - s.from + 1 && !single ? "SECTIONPAGES" : v === n ? "NUMPAGES" : null);
    } else kinds.push(null);
  }
  return kinds.some(Boolean) ? { kinds, start } : null;
}

// A line read by OCR off a scanned page.
function fromScan(line) {
  const segs = (line && line.segs) || [];
  return segs.length > 0 && segs.every((s) => s.scan);
}

// Whether a running line's every appearance was read off a scan.
function scanOnly(group) {
  return group.hits.every(([, line]) => fromScan(line));
}

function numbersIn(line) {
  return ((line && line.text && line.text.match(/\d+/g)) || []).map(Number);
}

// A section's header and footer paragraphs (and its title page's), from the
// running lines on its first page (after the title page). Its pictures float
// where they are on the page.
function addSides(s, layout, page, ctx) {
  const make = (pi, top) => {
    const [x0, y0, w, h] = layout.boxes[pi];
    const M = { left: x0 + page.left, right: x0 + w - page.right, width: Math.max(1, w - page.left - page.right) };
    const here = [...s.on[pi]].filter(([gi]) => s.groups[gi].top === top);
    const lines = here.filter(([, item]) => !item.file).sort((a, b) => b[1].y - a[1].y);
    const out = [];
    let prev = null;
    for (const [gi, line] of lines) {
      const spec = paragraphOf({ lines: [line] }, M, ctx);
      if (!spec) continue;
      spec.pieces = spec.pieces.filter((x) => x.kind !== "comment");
      spec.line = 1;
      spec.pitch = spec.firstHeight;
      if (prev) spec.before = Math.max(0, roundHalf(prev.y - line.y - spec.pitch - DESCENT * (lineSize(prev) - lineSize(line))));
      const kinds = s.fields.get(gi);
      if (kinds) addFields(spec, kinds);
      out.push(spec);
      prev = line;
    }
    const pictures = here.filter(([, item]) => item.file).map(([, img]) => img);
    if (pictures.length) {
      if (!out.length) out.push({ ...plainParagraph("", false, ctx), pieces: [], mark: true });
      out[0].floats = pictures.map((img) => ({ img, x: img.x0 - x0, y: y0 + h - img.y1, rel: "page", wrap: "none" }));
    }
    return out;
  };
  const rep = s.title ? s.from + 1 : s.from;
  s.header = make(rep, true);
  s.footer = make(rep, false);
  if (s.title) {
    s.firstHeader = make(s.from, true);
    s.firstFooter = make(s.from, false);
  }
}

// Swap the numbers that are page numbers or page counts for Word's fields.
function addFields(spec, kinds) {
  const found = spec.pieces.reduce((n, x) => n + (x.kind === "text" ? (x.text.match(/\d+/g) || []).length : 0), 0);
  if (found !== kinds.length) return;
  let j = 0;
  const out = [];
  for (const piece of spec.pieces) {
    if (piece.kind !== "text") {
      out.push(piece);
      continue;
    }
    let rest = piece.text;
    let literal = "";
    for (let m = /\d+/.exec(rest); m; m = /\d+/.exec(rest)) {
      const kind = kinds[j++];
      literal += rest.slice(0, m.index);
      if (kind) {
        if (literal) out.push({ ...piece, text: literal });
        out.push({ kind: "field", field: kind, text: m[0], fmt: piece.fmt, status: piece.status });
        literal = "";
      } else literal += m[0];
      rest = rest.slice(m.index + m[0].length);
    }
    literal += rest;
    if (literal) out.push({ ...piece, text: literal });
  }
  spec.pieces = out;
}

// One paragraph of the layout, with its look worked out from where its lines
// sit on the page.
function paragraphOf(para, M, ctx) {
  const lines = para.lines;
  const visible = lines.flatMap((l) => shown(l));
  if (!visible.length && !lines.some((l) => (l.segs || []).some((s) => s.status === "comment"))) return null;
  const size = median(visible.map((s) => s.size)) || lines[0].size || 10;
  const font = mainFont(visible, ctx) || ctx.body.font;
  // Indents and tab stops are measured from Word's margins (M.origin, M.end:
  // the page's own text may run a little in or out from them).
  const O = M.origin ?? M.left;
  const E = M.end ?? M.right;

  // Wide gaps: after a bullet or number, a hanging indent; elsewhere, tabs.
  let marker = null;
  const tabs = [];
  const gaps = new Map(); // seg -> "marker" | "tab"
  lines.forEach((line, li) => {
    // Where a deletion was taken out (changes applied), what follows runs on
    // from the text before it: the room it took is no gap.
    const all = (line.segs || []).filter((s) => s.status !== "comment" && s.text.trim());
    const afterCut = new Set(all.filter((s, k) => k > 0 && s.status !== "skip" && all[k - 1].status === "skip"));
    const segs = all.filter((s) => s.status !== "skip");
    for (let i = 1; i < segs.length; i++) {
      const a = segs[i - 1];
      const b = segs[i];
      if (afterCut.has(b)) continue;
      const gap = b.x - (a.x + a.width);
      if (li === 0 && i === 1 && !marker && gap > 0.5 * size && LIST_MARKER.test(a.text.trim())) {
        marker = b.x;
        gaps.set(b, "marker");
      } else if (gap > 2 * size) {
        gaps.set(b, "tab");
        tabs.push(Math.round(b.x - O));
      }
    }
  });
  const keepLines = tabs.length > 0;
  const align = keepLines ? "left" : alignOf(lines, M, size);

  let left = 0;
  let first = 0;
  let right = 0;
  if (align === "left" || align === "both") {
    const firstX = lines[0].x0;
    const restX = lines.length > 1 ? Math.min(...lines.slice(1).map((l) => l.x0)) : firstX;
    if (marker !== null && !(lines.length > 1 && restX < marker - 0.5 * size)) {
      // A hanging indent: the lines after the first line up with the text
      // after the bullet or number.
      left = marker - O;
      first = firstX - marker;
    } else {
      left = restX - O;
      first = firstX - restX;
      // The lines after the first go back to the left; the text after the
      // number starts at a tab stop.
      if (marker !== null) tabs.push(Math.round(marker - O));
    }
    const end = Math.max(...lines.map((l) => l.x1));
    if (lines.length > 1 && !keepLines) {
      // Lines wrap where they did: short of the page's right margin, or at it
      // (or at the paragraph's longest line, where that goes further: text
      // set ragged has lines longer than most, which must fit too).
      const reach = M.right - end > (align === "both" ? 1 : 4) * size ? end : Math.max(M.right, end);
      right = E - reach;
      // (With a little room to spare, as far as Word's margin: Word's type
      // can run a touch wider than the PDF's, as when a font it lacks is set
      // in a near match, and the longest line would no longer fit.)
      if (right > 0) right = Math.max(0, right - Math.min(0.5 * size, 0.02 * (reach - O)));
    } else if (end + size > E) {
      // A line that reaches into the margin (a page number off to the
      // side) gets room, so it isn't broken up.
      right = E - end - size;
    }
    // Lines kept as they are, read off a scan, get room to spare on the
    // right: the type they're set in may run a little wider than the scan's,
    // and a line too long for its room would leave its last word on a line
    // of its own.
    if (keepLines && lines.some(fromScan)) right = Math.min(right, E - end - Math.min(36, 0.05 * (end - O)));
  } else {
    // Centred, or set right, within the page's text.
    left = align === "center" ? M.left - O : 0;
    right = E - M.right;
  }
  // (Small indents are noise, except in a table's cell: M.fine.)
  const snap = (v) => (Math.abs(v) < (M.fine ? 0.5 : 0.5 * size) ? 0 : roundHalf(v));

  // Line spacing. Word makes each line as tall as its biggest text, times
  // the spacing; the spacing is the one that makes the paragraph as tall as
  // in the PDF (lines with a bigger filled-in value don't spread it out).
  const heights = lines.map((l) => naturalHeight(l, size, font, ctx));
  let drops = 0;
  let natural = 0;
  for (let i = 1; i < lines.length; i++) {
    const d = lines[i - 1].y - lines[i].y;
    if (d > 0.5 * size && d < 3 * size) {
      drops += d - DESCENT * (lineSize(lines[i - 1]) - lineSize(lines[i]));
      natural += heights[i];
    }
  }
  const spacing = natural > 0 ? clamp(drops / natural, 0.75, 3) : 1;

  const spec = {
    pieces: [],
    align,
    left: Math.max(snap(left), -O),
    // (Room past the margin is kept, however little: without it, the
    // paragraph's longest line would no longer fit.)
    right: right < -0.25 ? Math.floor(2 * right) / 2 : snap(right),
    first: snap(first),
    before: 0,
    line: spacing,
    pitch: spacing * heights[0],
    firstHeight: heights[0],
    drop: 0,
    size,
    font,
    tabs: [...new Set(tabs)].sort((a, b) => a - b),
    keepLines,
    heading: para.heading || null,
    pageBreak: false,
    gaps,
  };
  appendLines(spec, lines, ctx);
  return spec;
}

// The pieces of text, tabs and breaks of these lines, added to a paragraph.
function appendLines(spec, lines, ctx) {
  const P = spec.pieces;
  let carrySpace = false;
  for (const line of lines) {
    let joinNext = P.length > 0; // a new line inside the paragraph
    for (const s of line.segs || []) {
      const status = s.status || "same";
      if (status === "skip") {
        carrySpace ||= s.space;
        continue;
      }
      if (status === "comment") {
        P.push({ kind: "comment", text: s.text.trim() });
        carrySpace ||= s.space;
        continue;
      }
      let join = null;
      if (joinNext) {
        join = spec.keepLines ? "break" : "space";
        joinNext = false;
      }
      const gap = spec.gaps && spec.gaps.get(s);
      let space = s.space || (carrySpace && !/^[,.;:!?)\]}]/.test(s.text));
      carrySpace = false;
      if (gap && !join) {
        P.push({ kind: "tab" });
        space = false;
      }
      const { text, fmt } = lookOf(s, status, spec, ctx);
      addText(spec, (space ? " " : "") + text, status, fmt, join);
    }
  }
}

// Add text to the paragraph, after a line break or a space between lines
// when it starts a new line, merging it into the piece before when it looks
// the same.
function addText(spec, text, status, fmt, join) {
  const P = spec.pieces;
  const prev = spec.lastText;
  if (join === "break") P.push({ kind: "break" });
  else if (join === "space" && prev) {
    const a = prev.text.slice(-1);
    const b = text.charAt(0);
    // "well-" + "known" and Chinese text join without a space.
    const glue = /\s/.test(a) || /^\s/.test(text) || (/-$/.test(prev.text) && /\p{L}/u.test(prev.text.slice(-2, -1)) && /\p{L}/u.test(b)) || (CJK_RE.test(a) && CJK_RE.test(b));
    if (!glue) {
      if (prev.status === status && P[P.length - 1] === prev) text = " " + text;
      else P.push({ kind: "text", text: " ", status: prev.status === status ? status : "same", fmt: prev.fmt });
    }
  }
  const last = P[P.length - 1];
  if (last && last.kind === "text" && last.status === status && sameFmt(last.fmt, fmt)) last.text += text;
  else P.push((spec.lastText = { kind: "text", text, status, fmt }));
}

function plainParagraph(text, italic, ctx) {
  const spec = {
    pieces: [], align: "left", left: 0, right: 0, first: 0, before: 0, line: 1,
    pitch: 0, size: ctx.body.half / 2, font: ctx.body.font, tabs: [], keepLines: false,
    heading: null, pageBreak: false, gaps: null,
  };
  spec.pieces.push({ kind: "text", text, status: "same", fmt: italic ? { italic: true } : {} });
  return spec;
}

// What a piece of text looks like in Word: its text (a symbol font's bullet
// back in that font's characters) and formatting. Text in a redline's colour
// got that colour from the redline, so a tracked change goes without it; an
// insertion also takes the paragraph's font, as the tool that typed it in
// often used its own.
function lookOf(seg, status, spec, ctx) {
  const d = ctx.fontOf(seg.fontName);
  // (An insertion looks like the text around it, whether it is tracked or
  // was applied: its colour and underline were the redline's.)
  const change = status === "ins" || status === "del" || seg.applied;
  let text = seg.text;
  let font = d.family;
  if (d.symbol) {
    const sym = SYMBOL_CHARS[text.trim()];
    if (sym) {
      font = sym[0];
      text = text.replace(text.trim(), sym[1]);
    } else if (!PUA_RE.test(text)) font = null; // a symbol now in Unicode
  }
  if (BOX_RE.test(text.trim())) font = "MS Gothic"; // a tick box, as Word draws its own
  let half = Math.round(seg.size * 2);
  if (status === "ins" || seg.applied) {
    font = spec.font;
    half = Math.round(spec.size * 2);
  }
  const fmt = {};
  if (font && font !== ctx.body.font) fmt.font = font;
  if (half !== ctx.body.half && half >= 2) fmt.size = half;
  if (d.bold || seg.fakeBold) fmt.bold = true;
  if (d.italic) fmt.italic = true;
  if (seg.ink && !change) fmt.color = seg.ink.toUpperCase();
  if (seg.uline && !change) fmt.underline = true;
  if (status === "hl") fmt.highlight = true;
  return { text, fmt };
}

function sameFmt(a, b) {
  return a.font === b.font && a.size === b.size && !!a.bold === !!b.bold && !!a.italic === !!b.italic &&
    a.color === b.color && !!a.underline === !!b.underline && !!a.highlight === !!b.highlight;
}

// Left, centred, right, or justified ("both"), from the lines' ends. Centred
// lines sit in the middle and stop short of both edges (or fill the width);
// a full line with an indented start is just a first-line indent.
function alignOf(lines, M, size) {
  const mid = (M.left + M.right) / 2;
  const tol = Math.max(3, 0.03 * M.width);
  const full = (l) => l.x0 <= M.left + 0.5 * size && l.x1 >= M.right - 0.5 * size;
  const inset = (l, by) => l.x0 > M.left + by && l.x1 < M.right - by;
  if (lines.every((l) => Math.abs((l.x0 + l.x1) / 2 - mid) <= tol && (full(l) || inset(l, size))) &&
      lines.some((l) => inset(l, 2 * size))) {
    return "center";
  }
  if (lines.every((l) => Math.abs(l.x1 - M.right) <= Math.max(2, 0.5 * size) && l.x0 > M.left + 0.3 * M.width)) {
    return "right";
  }
  if (lines.length >= 2) {
    const body = lines.slice(0, -1);
    const end = Math.max(...body.map((l) => l.x1));
    if (body.every((l) => end - l.x1 <= 1) && (body.length >= 2 || end >= M.right - Math.max(2, 0.5 * size))) return "both";
  }
  return "left";
}

// The segs of a line that show as text (not left out, not a comment).
function shown(line) {
  return (line.segs || []).filter((s) => s.status !== "skip" && s.status !== "comment");
}

// A line's single-spaced height in Word: that of its biggest text (an
// insertion takes the paragraph's font and size).
function naturalHeight(line, size, font, ctx) {
  let best = null;
  for (const s of shown(line)) {
    if (!s.text.trim()) continue;
    const ins = s.status === "ins";
    const h = (ins ? size : s.size) * (NATURAL[ins ? font : ctx.fontOf(s.fontName).family || ctx.body.font] || 1.17);
    if (!best || h > best) best = h;
  }
  return best || (NATURAL[font] || 1.17) * (line.size || size);
}

// The size of a line's biggest text, which sets its height in Word.
function lineSize(line) {
  let size = 0;
  for (const s of shown(line)) if (s.text.trim()) size = Math.max(size, s.size);
  return size || line.size || 10;
}

function mainFont(segs, ctx) {
  const count = new Map();
  for (const s of segs) {
    if (s.status && s.status !== "same") continue;
    const d = ctx.fontOf(s.fontName);
    if (d.family && !d.symbol) count.set(d.family, (count.get(d.family) || 0) + s.text.length);
  }
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

// --- Pictures ------------------------------------------------------------
// Pictures at the same place on two or more pages, above or below all the
// text there (a letterhead's logo), grouped like layoutPdf's running lines:
// [{ key, top, hits: [[page, picture]] }].
function runningPictures(layout) {
  const groups = [];
  (layout.images || []).forEach((list, pi) => {
    const pg = layout.pages[pi];
    const lines = (pg.paras || []).flatMap((p) => p.lines).filter((l) => !l.running);
    if (!list.length || !lines.length) return;
    const top = Math.max(...lines.map((l) => l.y + ASCENT * lineSize(l)));
    const bottom = Math.min(...lines.map((l) => l.y - DESCENT * lineSize(l)));
    for (const img of list) {
      const above = img.y0 >= top - 1;
      if (!above && img.y1 > bottom + 1) continue;
      const g = groups.find((g) =>
        g.img.key === img.key && g.top === above && Math.abs(g.img.x0 - img.x0) <= 2 && Math.abs(g.img.y1 - img.y1) <= 2);
      if (!g) groups.push({ key: `picture ${groups.length}`, top: above, img, hits: [[pi, img]] });
      else if (!g.hits.some(([i]) => i === pi)) g.hits.push([pi, img]);
    }
  });
  return groups.filter((g) => g.hits.length >= 2);
}

// Which of a page's pictures take room of their own among the paragraphs
// (blocks), and which float: beside text or over it (a signature on its
// line), or mostly in the page's top or bottom margin, above or below all
// the text (a letterhead's). The floating: [{ kind: "beside" | "top" |
// "bottom", img, line, over, gap }] (line: the topmost line beside it; gap:
// the room between it and the text below or above).
function sortPictures(pictures, parts, box, page, joined) {
  const blocks = [];
  const floating = [];
  const lines = parts.flatMap((p) => p.lines);
  const band = (l) => [l.y - DESCENT * lineSize(l), l.y + ASCENT * lineSize(l)];
  const textTop = box[1] + box[3] - page.top; // where Word's text starts
  const textBottom = box[1] + page.bottom;
  const starts = parts.length > (joined ? 1 : 0); // a paragraph starts on this page
  for (const img of pictures) {
    let line = null;
    let over = false;
    for (const l of lines) {
      const [b, t] = band(l);
      if (Math.min(t, img.y1) - Math.max(b, img.y0) <= 0.25 * (t - b)) continue;
      if (!line || l.y > line.y) line = l;
      if (l.x0 < img.x1 - 1 && l.x1 > img.x0 + 1) over = true;
    }
    if (line) {
      floating.push({ kind: "beside", img, line, over });
      continue;
    }
    const above = lines.filter((l) => band(l)[0] >= img.y1);
    const below = lines.filter((l) => band(l)[1] <= img.y0);
    const tall = img.y1 - img.y0;
    if (starts && !above.length && img.y1 > textTop + 2 && img.y1 - textTop >= 0.5 * tall) {
      const gap = below.length ? img.y0 - Math.max(...below.map((l) => band(l)[1])) : 0;
      floating.push({ kind: "top", img, gap: Math.max(0, gap) });
    } else if (starts && !below.length && img.y0 < textBottom - 2 && textBottom - img.y0 >= 0.5 * tall) {
      const gap = above.length ? Math.min(...above.map((l) => band(l)[0])) - img.y1 : 0;
      floating.push({ kind: "bottom", img, gap: Math.max(0, gap) });
    } else blocks.push(img);
  }
  return { blocks, floating };
}

// A paragraph that is just a picture, placed across the page as it is.
// `room`: { box (the page's), width, height } — a picture bigger than that
// (a whole page scanned) is made smaller to fit, as Word cuts a picture off
// at the foot of the page. What comes after a picture made smaller moves up
// by as much: the room it no longer takes is freed, not left blank.
function imageParagraph(img, M, ctx, room = null) {
  const foot = img.y0;
  if (room) {
    const w = img.x1 - img.x0;
    const h = img.y1 - img.y0;
    const k = Math.min(1, room.width / w, room.height / h);
    if (k < 1) {
      const side = (room.box[2] - room.width) / 2;
      const x0 = Math.min(Math.max((img.x0 + img.x1 - k * w) / 2, room.box[0] + side), room.box[0] + room.box[2] - side - k * w);
      img = { ...img, x0, x1: x0 + k * w, y0: img.y1 - k * h };
    }
  }
  const mid = (img.x0 + img.x1) / 2;
  // Placed within the page's text, from Word's margins (as paragraphOf).
  const O = M.origin ?? M.left;
  const E = M.end ?? M.right;
  let align = "left";
  let left = 0;
  let right = 0;
  if (Math.abs(mid - (M.left + M.right) / 2) <= Math.max(3, 0.03 * M.width)) {
    align = "center";
    left = roundHalf(M.left - O);
    right = roundHalf(E - M.right);
  } else if (Math.abs(img.x1 - M.right) <= 3 && img.x0 > M.left + 0.3 * M.width) {
    align = "right";
    right = roundHalf(E - M.right);
  } else left = Math.max(roundHalf(img.x0 - O), -O);
  const h = img.y1 - img.y0;
  return {
    image: img, pieces: [], align, left, right, first: 0, before: 0, line: 1,
    pitch: h, firstHeight: h, drop: 0, size: MARK, font: ctx.body.font, tabs: [], keepLines: false,
    heading: null, pageBreak: false, gaps: null,
    // Its line, for the spacing above it; and its foot as it was, for the
    // spacing of the paragraph after it.
    firstLine: { y: img.y0, size: MARK, segs: [], x0: img.x0, x1: img.x1, text: "" },
    lastLine: { y: foot, size: MARK, segs: [], x0: img.x0, x1: img.x1, text: "" },
  };
}

// Anchor a floating picture: beside text, to the paragraph it's beside,
// placed from the top of that paragraph's first line (which holds, whatever
// becomes of the space above it at the top of a page); at the top or foot
// of a page, to the first or last paragraph starting there, placed on the
// page with the text kept clear of it.
function placeFloat(f, specOf, box) {
  const { img, onPage } = f;
  const pageTop = box[1] + box[3];
  const at = { img, x: img.x0 - box[0], rel: "page", y: pageTop - img.y1 };
  let anchor;
  if (f.kind === "beside") {
    anchor = specOf.get(f.line);
    // Beside a paragraph carried on from the page before: from the first
    // paragraph that starts on this page instead.
    if (anchor && anchor.page !== f.page && onPage.length) anchor = onPage[0];
    if (anchor && anchor.page === f.page) {
      at.rel = "line";
      at.y = lineTop(anchor) - img.y1;
    }
    at.wrap = f.over ? "behind" : "square";
  } else {
    anchor = f.kind === "top" ? onPage[0] : onPage[onPage.length - 1];
    at.wrap = "topAndBottom";
    if (f.kind === "top") at.distB = f.gap;
    else at.distT = f.gap;
  }
  if (anchor) (anchor.floats ||= []).push(at);
}

// Where a paragraph's first line starts, at the top of its line in Word.
function lineTop(spec) {
  return spec.firstLine.y - DESCENT * lineSize(spec.firstLine) + spec.pitch;
}

// A paragraph of text (not a picture, a table, or a line across the page).
function isText(spec) {
  return !spec.image && !spec.table && !spec.rule;
}

// --- Tables and lines ----------------------------------------------------
// Lines drawn on a page: where they make a grid of two or more cells, a
// table holding the text inside it; a long line on its own between
// paragraphs (under a title, say), a paragraph whose border draws it.

const MEET = 2; // how near lines must come to meet, in points

// The grids among a page's lines, and the horizontal lines in none:
//   grids: [{ xs, ys, H, V, cells, owner }] — xs: the column edges, left to
//   right; ys: the row edges, top to bottom; H, V: the lines that make it;
//   cells: [{ r, c, span, rows, lines, images }] (merged where no line
//   divides them); owner[r][c]: the cell over row r, column c.
function findGrids(art) {
  if (!art) return { grids: [], loose: [] };
  const H = joinRules(art.rules.map((r) => ({ at: r.y, lo: r.x0, hi: r.x1, thick: r.thick, color: r.color })));
  const V = joinRules(art.vrules.map((r) => ({ at: r.x, lo: r.y0, hi: r.y1, thick: r.thick, color: r.color })));
  if (!V.length || H.length * V.length > 250000) return { grids: [], loose: H };
  // Lines that meet are in the same grid.
  const parent = [...H, ...V].map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  H.forEach((h, i) => {
    V.forEach((v, j) => {
      if (v.at >= h.lo - MEET && v.at <= h.hi + MEET && h.at >= v.lo - MEET && h.at <= v.hi + MEET) {
        parent[find(i)] = find(H.length + j);
      }
    });
  });
  const sets = new Map();
  [...H, ...V].forEach((r, i) => {
    const k = find(i);
    if (!sets.has(k)) sets.set(k, { H: [], V: [] });
    sets.get(k)[i < H.length ? "H" : "V"].push(r);
  });
  const grids = [];
  const used = new Set();
  for (const { H: gh, V: gv } of sets.values()) {
    const ys = cluster(gh.map((r) => r.at)).sort((a, b) => b - a);
    const xs = cluster(gv.map((r) => r.at)).sort((a, b) => a - b);
    if (ys.length < 2 || xs.length < 2 || (ys.length - 1) * (xs.length - 1) < 2) continue;
    if (xs.length > 40 || ys.length > 120) continue;
    if (xs[xs.length - 1] - xs[0] < 30 || ys[0] - ys[ys.length - 1] < 10) continue;
    const grid = { xs, ys, H: gh, V: gv };
    Object.assign(grid, gridCells(grid));
    grids.push(grid);
    for (const r of gh) used.add(r);
  }
  return { grids, loose: H.filter((r) => !used.has(r)) };
}

// Lines along the same edge, touching or overlapping, as one.
function joinRules(list) {
  const out = [];
  const sorted = list.filter((r) => r.hi - r.lo >= 0.8).sort((a, b) => a.at - b.at || a.lo - b.lo);
  let run = [];
  const flush = () => {
    run.sort((a, b) => a.lo - b.lo);
    let cur = null;
    for (const r of run) {
      if (cur && r.lo <= cur.hi + 1.5) {
        if (r.hi - r.lo > cur.long) {
          cur.long = r.hi - r.lo;
          cur.color = r.color;
        }
        cur.hi = Math.max(cur.hi, r.hi);
        cur.thick = Math.max(cur.thick, r.thick);
      } else {
        cur = { ...r, long: r.hi - r.lo };
        out.push(cur);
      }
    }
    run = [];
  };
  for (const r of sorted) {
    if (run.length && r.at - run[run.length - 1].at > 0.75) flush();
    run.push(r);
  }
  flush();
  return out;
}

// Values within a couple of points of each other, as one (their mean).
function cluster(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const out = [];
  let group = [];
  for (const v of sorted) {
    if (group.length && v - group[group.length - 1] > 2.5) {
      out.push(group.reduce((a, b) => a + b, 0) / group.length);
      group = [];
    }
    group.push(v);
  }
  if (group.length) out.push(group.reduce((a, b) => a + b, 0) / group.length);
  return out;
}

// The line drawn along an edge (at `at`, from lo to hi), if one covers at
// least half of it: the longest piece of it.
function sideRule(rules, at, lo, hi) {
  const pieces = [];
  let best = null;
  for (const r of rules) {
    if (Math.abs(r.at - at) > 2.5) continue;
    const a = Math.max(lo, r.lo);
    const b = Math.min(hi, r.hi);
    if (b <= a) continue;
    pieces.push([a, b]);
    if (!best || b - a > best.len) best = { rule: r, len: b - a };
  }
  pieces.sort((p, q) => p[0] - q[0]);
  let cover = 0;
  let end = -Infinity;
  for (const [a, b] of pieces) {
    if (b > end) {
      cover += b - Math.max(a, end);
      end = b;
    }
  }
  return best && cover >= 0.5 * (hi - lo) ? best.rule : null;
}

// A grid's cells: one per row and column, merged across where no line
// divides them.
function gridCells({ xs, ys, H, V }) {
  const R = ys.length - 1;
  const C = xs.length - 1;
  const owner = Array.from({ length: R }, () => new Array(C).fill(null));
  const cells = [];
  for (let r = 0; r < R; r++) {
    for (let c = 0; c < C; ) {
      let span = 1;
      while (c + span < C && !sideRule(V, xs[c + span], ys[r + 1], ys[r])) span++;
      const above = r > 0 ? owner[r - 1][c] : null;
      let cell;
      if (above && above.c === c && above.span === span && !sideRule(H, ys[r], xs[c], xs[c + span])) {
        cell = above;
        cell.rows++;
      } else {
        cell = { r, c, span, rows: 1, lines: [], images: [], specs: [] };
        cells.push(cell);
      }
      for (let k = c; k < c + span; k++) owner[r][k] = cell;
      c += span;
    }
  }
  return { cells, owner };
}

// Take the lines inside the grids out of the paragraphs, into their cells.
// Returns the paragraphs left, split where a grid took lines from the middle
// of one.
function takeGridLines(parts, grids) {
  const out = [];
  for (const part of parts) {
    let run = [];
    for (const line of part.lines) {
      const grid = grids.find((g) => holds(g, line));
      if (!grid) {
        run.push(line);
        continue;
      }
      if (run.length) out.push({ para: part.para, lines: run });
      run = [];
      gridLine(grid, line);
    }
    if (run.length) out.push({ para: part.para, lines: run });
  }
  return out;
}

function holds({ xs, ys }, line) {
  const mid = (line.x0 + line.x1) / 2;
  return line.y > ys[ys.length - 1] + 1 && line.y < ys[0] - 1 && mid > xs[0] && mid < xs[xs.length - 1];
}

// The row and column a point is in.
function cellAt({ xs, ys, owner }, x, y) {
  let r = 0;
  while (r < ys.length - 2 && y < ys[r + 1]) r++;
  let c = 0;
  while (c < xs.length - 2 && x >= xs[c + 1]) c++;
  return owner[r][c];
}

// A line of the grid's: each piece of it to the cell it starts in.
function gridLine(grid, line) {
  const byCell = new Map();
  for (const s of line.segs || []) {
    const cell = cellAt(grid, s.x + Math.min(2, (s.width || 0) / 2), line.y);
    if (!byCell.has(cell)) byCell.set(cell, []);
    byCell.get(cell).push(s);
  }
  for (const [cell, segs] of byCell) {
    segs[0] = { ...segs[0], space: false };
    const seen = segs.filter((s) => s.status !== "skip" && s.status !== "comment" && s.text.trim());
    const use = seen.length ? seen : segs;
    cell.lines.push({
      ...line,
      running: undefined,
      segs,
      x0: Math.min(...use.map((s) => s.x)),
      x1: Math.max(...use.map((s) => s.x + (s.width || 0))),
      text: segs.map((s) => s.text).join(""),
    });
  }
}

// A picture inside a grid goes in the cell it's in.
function putInGrid(img, grids) {
  const x = (img.x0 + img.x1) / 2;
  const y = (img.y0 + img.y1) / 2;
  const grid = grids.find(({ xs, ys }) => x > xs[0] && x < xs[xs.length - 1] && y > ys[ys.length - 1] && y < ys[0]);
  if (!grid) return false;
  cellAt(grid, x, y).images.push(img);
  return true;
}

// Each cell's paragraphs (and pictures), placed in it as on the page, and
// which of its sides are ruled.
function fillCells(grid, ctx) {
  const { xs, ys, H, V } = grid;
  for (const cell of grid.cells) {
    const left = xs[cell.c];
    const right = xs[cell.c + cell.span];
    const top = ys[cell.r];
    const bottom = ys[cell.r + cell.rows];
    cell.sides = {
      top: sideRule(H, top, left, right),
      bottom: sideRule(H, bottom, left, right),
      left: sideRule(V, left, bottom, top),
      right: sideRule(V, right, bottom, top),
    };
    // Word's cells here have no margins of their own: the room the text
    // keeps from the sides goes in its indents.
    const pad = Math.min(2, 0.1 * (right - left));
    const M = { left: left + pad, right: right - pad, width: Math.max(1, right - left - 2 * pad), fine: true };
    // Lines that fill the cell's width, with another close under them,
    // carry on there; others end their paragraph.
    const groups = [];
    for (const line of cell.lines.sort((a, b) => b.y - a.y)) {
      const g = groups[groups.length - 1];
      const prev = g && g[g.length - 1];
      const size = lineSize(line);
      if (prev && prev.x1 >= M.right - Math.max(2 * size, 0.15 * M.width) && prev.y - line.y < 1.8 * size) g.push(line);
      else groups.push([line]);
    }
    const specs = [];
    for (const g of groups) {
      const spec = paragraphOf({ lines: g }, M, ctx);
      if (!spec) continue;
      spec.firstLine = g[0];
      spec.lastLine = g[g.length - 1];
      specs.push(spec);
    }
    for (const img of cell.images) {
      specs.push(imageParagraph(img, M, ctx));
    }
    specs.sort((a, b) => lineTop(b) - lineTop(a));
    let prev = null;
    for (const spec of specs) {
      spec.left += pad;
      spec.right += pad;
      spec.tabs = spec.tabs.map((t) => t + pad);
      const from = prev
        ? prev.lastLine.y - DESCENT * lineSize(prev.lastLine) // the bottom of the line before
        : top - (cell.sides.top ? cell.sides.top.thick / 2 : 0); // the cell's top
      spec.before = Math.max(0, roundHalf(from - lineTop(spec)));
      prev = spec;
    }
    cell.specs = specs;
  }
}

// Horizontal lines on their own that make a line across the page: long,
// clear of the text, between paragraphs, and not up in a header or down in
// a footer.
function looseRules(loose, parts, M, box, page) {
  const lines = parts.flatMap((p) => p.lines);
  const top = box[1] + box[3] - page.top + 2;
  const bottom = box[1] + page.bottom - 2;
  return loose.filter((r) => {
    if (r.hi - r.lo < Math.max(36, 0.3 * M.width) || r.thick > 4) return false;
    if (r.at > top || r.at < bottom) return false;
    const touches = lines.some((l) => {
      const size = lineSize(l);
      return r.at > l.y - 0.3 * size - 1 && r.at < l.y + ASCENT * size + 1 && l.x1 > r.lo && l.x0 < r.hi;
    });
    if (touches) return false;
    return !parts.some((p) => p.lines.length > 1 && r.at < p.lines[0].y && r.at > p.lines[p.lines.length - 1].y);
  });
}

// A grid, as one item of the page: as tall as drawn.
function tableParagraph(grid, M) {
  const { xs, ys } = grid;
  const bottom = ys[ys.length - 1];
  const h = ys[0] - bottom;
  return {
    table: grid, pieces: [], align: "left", left: roundHalf(xs[0] - (M.origin ?? M.left)), right: 0, first: 0, before: 0,
    line: 1, pitch: h, firstHeight: h, drop: 0, size: MARK, font: null, tabs: [], keepLines: false,
    heading: null, pageBreak: false, gaps: null,
    firstLine: { y: bottom, size: MARK, segs: [], x0: xs[0], x1: xs[xs.length - 1], text: "" },
  };
}

// A line across the page, as a paragraph that is just its bottom border,
// from where the line starts to where it ends (measured, like the text, from
// the left of the page's text, in Word's width for it).
function ruleParagraph(r, M, width) {
  const w = Math.max(0.25, r.thick);
  return {
    rule: r, pieces: [], align: "left", left: roundHalf(r.lo - (M.origin ?? M.left)), right: roundHalf((M.origin ?? M.left) + width - r.hi), first: 0,
    before: 0, line: 1, pitch: RULE_ROOM + w, firstHeight: RULE_ROOM + w, drop: 0, size: MARK, font: null,
    tabs: [], keepLines: false, heading: null, pageBreak: false, gaps: null,
    firstLine: { y: r.at - w / 2, size: MARK, segs: [], x0: r.lo, x1: r.hi, text: "" },
  };
}

// --- Runs ----------------------------------------------------------------
function runsOf(p, D, state) {
  const runs = [];
  let hlStart = -1; // where the highlighted text just before starts, if any
  for (const piece of p.pieces) {
    if (piece.kind === "comment") {
      if (!piece.text) continue;
      const id = state.comments.length;
      const { author, body: text } = commentAuthor(piece.text, AUTHOR);
      state.comments.push({
        id,
        author,
        initials: initialsOf(author),
        date: new Date(state.date),
        children: [new D.Paragraph({ children: [new D.TextRun(text)] })],
      });
      // On the highlight just before it, or at this point.
      runs.splice(hlStart >= 0 ? hlStart : runs.length, 0, new D.CommentRangeStart(id));
      runs.push(new D.CommentRangeEnd(id), new D.TextRun({ children: [new D.CommentReference(id)] }));
      hlStart = -1;
      continue;
    }
    if (piece.kind === "tab") {
      runs.push(new D.TextRun({ children: [new D.Tab()] }));
      hlStart = -1;
      continue;
    }
    if (piece.kind === "break") {
      runs.push(new D.TextRun({ break: 1 }));
      continue;
    }
    if (piece.kind === "field") {
      // Shows the PDF's number until Word works out its own (a reader that
      // can't, such as LibreOffice for a section's page count, keeps it).
      const field = new D.SimpleField(piece.field);
      field.root.push(new D.TextRun({ text: piece.text, ...runLook(piece.fmt) }));
      runs.push(field);
      hlStart = -1;
      continue;
    }
    if (!piece.text) continue;
    if (piece.status === "hl") {
      if (hlStart < 0) hlStart = runs.length;
    } else if (piece.text.trim()) hlStart = -1;
    const opts = { text: piece.text, ...runLook(piece.fmt) };
    if (piece.status === "ins" || piece.status === "del") {
      state.tracked = true;
      const change = { id: state.nextId++, author: AUTHOR, date: state.date, ...opts };
      runs.push(piece.status === "ins" ? new D.InsertedTextRun(change) : new D.DeletedTextRun(change));
    } else {
      runs.push(new D.TextRun(opts));
    }
  }
  return runs.length ? runs : [new D.TextRun("")];
}

function runLook(f) {
  return {
    ...(f.font ? { font: f.font } : {}),
    ...(f.size ? { size: f.size } : {}),
    ...(f.bold ? { bold: true } : {}),
    ...(f.italic ? { italics: true } : {}),
    ...(f.color ? { color: f.color } : {}),
    ...(f.underline ? { underline: {} } : {}),
    ...(f.highlight ? { highlight: "yellow" } : {}),
  };
}

function initialsOf(name) {
  const letters = name.split(/\s+/).filter(Boolean).map((w) => w[0].toUpperCase());
  return letters.slice(0, 3).join("") || "R";
}

// --- Redaction -----------------------------------------------------------
// A paragraph's text with its changes marked, and which piece each character
// came from (-1 for the marks).
function markedText(p) {
  let text = "";
  const owners = [];
  const add = (s, owner) => {
    text += s;
    for (let i = 0; i < s.length; i++) owners.push(owner);
  };
  const OPEN = { del: "{--", ins: "{++", hl: "{==" };
  const CLOSE = { del: "--}", ins: "++}", hl: "==}" };
  p.pieces.forEach((piece, i) => {
    if (piece.kind === "field") return; // a page number: nothing to redact
    if (piece.kind === "tab") add("\t", i);
    else if (piece.kind === "break") add("\n", i);
    else if (piece.kind === "comment") {
      add("{>>", -1);
      add(piece.text, i);
      add("<<}", -1);
    } else if (OPEN[piece.status]) {
      add(OPEN[piece.status], -1);
      add(piece.text, i);
      add(CLOSE[piece.status], -1);
    } else add(piece.text, i);
  });
  return { text, owners };
}

// Put redacted text back into the pieces it came from: what was cut goes,
// and a placeholder takes the place (and look) of the text it replaced.
function applyRedaction(paras, redacted) {
  const parts = redacted.split("\n\n");
  if (parts.length !== paras.length) throw new Error("redacted text no longer lines up with the layout");
  paras.forEach((p, k) => {
    const { text, owners } = markedText(p);
    if (text === parts[k]) return;
    const out = p.pieces.map(() => "");
    let i = 0;
    let lastOwner = -1;
    for (const d of Diff.diffChars(text, parts[k])) {
      if (d.added) {
        let o = lastOwner;
        for (let j = i; o < 0 && j < owners.length; j++) o = owners[j];
        if (o >= 0) out[o] += d.value;
        continue;
      }
      for (let n = 0; n < d.value.length; n++, i++) {
        const o = owners[i];
        if (o < 0) continue;
        lastOwner = o;
        if (!d.removed) out[o] += d.value[n];
      }
    }
    p.pieces.forEach((piece, j) => {
      if (piece.kind === "text" || piece.kind === "comment") piece.text = out[j];
    });
  });
}

// --- Helpers -------------------------------------------------------------
const tw = (pt) => Math.round(pt * 20); // points -> twentieths of a point
const px = (pt) => (pt * 96) / 72; // points -> pixels, as docx sizes pictures
const eighths = (pt) => clamp(Math.round(pt * 8), 2, 96); // a line's width, as Word gives it
const hexOf = (rgb) =>
  rgb ? rgb.slice(0, 3).map((v) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")).join("").toUpperCase() : "000000";
const emu = (pt) => Math.round(pt * 12700); // points -> English Metric Units

function roundHalf(v) {
  return Math.round(v * 2) / 2;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function quantile(values, q) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
