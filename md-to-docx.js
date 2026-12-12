// Markdown → .docx, entirely in the browser.
//
// We lex the Markdown with `marked` and map the tokens to real docx elements
// (Paragraph / TextRun / Table / …), then Packer serializes a genuine OOXML
// Word file — one that opens correctly in Word, Google Docs, LibreOffice, and
// Pages (unlike the HTML-in-a-.docx trick some libraries use).
//
// CriticMarkup — {++inserted++}, {--deleted--}, {==highlighted==},
// {>>comment<<} — becomes real tracked changes, highlights, and comments, so a
// redline converted to Markdown comes back as a redline you can accept or
// reject in Word. A comment right after a highlight is attached to that text.

const { marked, docx } = window;

const AUTHOR = "Redline";
const CRITIC_RE = /(\{\+\+|\+\+\}|\{--|--\}|\{==|==\}|\{>>|<<\})/;

export async function markdownToDocxBlob(markdown) {
  const {
    Document, Packer, Paragraph, TextRun, ExternalHyperlink,
    HeadingLevel, Table, TableRow, TableCell, WidthType, BorderStyle,
    LevelFormat, AlignmentType, InsertedTextRun, DeletedTextRun,
    CommentRangeStart, CommentRangeEnd, CommentReference,
  } = docx;

  const D = { Paragraph, TextRun, ExternalHyperlink, HeadingLevel, Table,
    TableRow, TableCell, WidthType, BorderStyle, InsertedTextRun, DeletedTextRun,
    CommentRangeStart, CommentRangeEnd, CommentReference };

  // {~~old~>new~~} (a substitution) is the same as {--old--}{++new++}.
  const md = String(markdown || "").replace(/\{~~([\s\S]*?)~>([\s\S]*?)~~\}/g, "{--$1--}{++$2++}");
  const tokens = marked.lexer(md);
  const blocks = [];
  const numbering = []; // ordered-list numbering configs, one per ordered list
  // Shared state for tracked changes: the open change, and comments so far.
  D.critic = { mode: "same", comment: null, nextId: 1, comments: [], date: new Date().toISOString() };

  for (const token of tokens) blocksFromToken(token, blocks, numbering, D, { LevelFormat, AlignmentType });

  const tracked = /\{\+\+|\{--/.test(md);
  const doc = new Document({
    ...(tracked ? { features: { trackRevisions: true } } : {}), // keep tracking new edits
    ...(D.critic.comments.length ? { comments: { children: D.critic.comments } } : {}),
    numbering: { config: numbering },
    styles: {
      default: { document: { run: { font: "Calibri", size: 22 } } }, // 11pt
    },
    sections: [{ children: blocks.length ? blocks : [new Paragraph({})] }],
  });

  return Packer.toBlob(doc);
}

// --- Block-level mapping ----------------------------------------------
function blocksFromToken(token, out, numbering, D, enums) {
  switch (token.type) {
    case "space":
      break;

    case "heading": {
      const depth = Math.min(Math.max(token.depth, 1), 6);
      out.push(new D.Paragraph({
        heading: D.HeadingLevel[`HEADING_${depth}`],
        children: inlineRuns(token.tokens, {}, D),
      }));
      break;
    }

    case "paragraph":
      out.push(new D.Paragraph({ children: inlineRuns(token.tokens, {}, D) }));
      break;

    case "text":
      out.push(new D.Paragraph({
        children: token.tokens ? inlineRuns(token.tokens, {}, D) : [new D.TextRun(token.text || "")],
      }));
      break;

    case "hr":
      out.push(new D.Paragraph({
        border: { bottom: { style: D.BorderStyle.SINGLE, size: 6, space: 1, color: "999999" } },
        children: [],
      }));
      break;

    case "blockquote": {
      const inner = [];
      for (const t of token.tokens) blocksFromToken(t, inner, numbering, D, enums);
      // Indent and italicize the quoted paragraphs.
      for (const p of inner) out.push(p);
      break;
    }

    case "code": {
      const lines = String(token.text).split("\n");
      const children = [];
      lines.forEach((line, i) => {
        children.push(new D.TextRun({ text: line, font: "Consolas", size: 20, break: i ? 1 : 0 }));
      });
      out.push(new D.Paragraph({
        shading: { type: "clear", fill: "F2F2F2" },
        spacing: { before: 60, after: 60 },
        children,
      }));
      break;
    }

    case "list":
      renderList(token, 0, out, numbering, D, enums);
      break;

    case "table":
      out.push(buildTable(token, D));
      break;

    case "html":
      break; // ignore stray HTML

    default:
      if (token.tokens) out.push(new D.Paragraph({ children: inlineRuns(token.tokens, {}, D) }));
      else if (token.text) out.push(new D.Paragraph(String(token.text)));
  }
}

function renderList(token, level, out, numbering, D, enums) {
  let reference = null;
  if (token.ordered) {
    reference = `ord-${numbering.length}`;
    // Keep the document's own numbers: a list that starts at "4." stays 4.
    numbering.push(orderedConfig(reference, enums, Number(token.start) || 1));
  }

  for (const item of token.items) {
    const inline = [];
    const nested = [];
    for (const t of item.tokens || []) {
      if (t.type === "list") nested.push(t);
      else if (t.type === "text") inline.push(...(t.tokens || [{ type: "text", text: t.text }]));
      else if (t.type === "paragraph") inline.push(...t.tokens);
      else if (t.text) inline.push({ type: "text", text: t.text });
    }

    const children = inlineRuns(inline, {}, D);
    if (item.task) children.unshift(new D.TextRun(item.checked ? "☑ " : "☐ "));

    out.push(new D.Paragraph({
      children,
      ...(token.ordered ? { numbering: { reference, level } } : { bullet: { level } }),
    }));

    for (const n of nested) renderList(n, level + 1, out, numbering, D, enums);
  }
}

function buildTable(token, D) {
  const widthPct = (n) => ({ size: Math.floor(10000 / n) / 100, type: D.WidthType.PERCENTAGE });
  const cols = token.header.length || 1;

  const headerRow = new D.TableRow({
    tableHeader: true,
    children: token.header.map((cell) =>
      new D.TableCell({
        width: widthPct(cols),
        shading: { type: "clear", fill: "F2F2F2" },
        children: [new D.Paragraph({ children: inlineRuns(cell.tokens, { bold: true }, D) })],
      })
    ),
  });

  const bodyRows = token.rows.map((row) =>
    new D.TableRow({
      children: row.map((cell) =>
        new D.TableCell({
          width: widthPct(cols),
          children: [new D.Paragraph({ children: inlineRuns(cell.tokens, {}, D) })],
        })
      ),
    })
  );

  return new D.Table({
    width: { size: 100, type: D.WidthType.PERCENTAGE },
    rows: [headerRow, ...bodyRows],
  });
}

// --- Inline mapping ----------------------------------------------------
// `top` marks a block's own run list: tracked-change state never carries over
// from one paragraph, heading, list item, or cell into the next.
function inlineRuns(tokens, style, D, top = true) {
  if (top) {
    D.critic.mode = "same";
    D.critic.comment = null;
    D.critic.hl = null;
    D.critic.lastHl = null;
  }
  const runs = [];
  for (const t of mergeText(tokens)) {
    if (t.type !== "text") D.critic.lastHl = null;
    switch (t.type) {
      case "text":
        criticRuns(t.text, style, D, runs);
        break;
      case "strong":
        runs.push(...inlineRuns(t.tokens, { ...style, bold: true }, D, false));
        break;
      case "em":
        runs.push(...inlineRuns(t.tokens, { ...style, italics: true }, D, false));
        break;
      case "del":
        runs.push(...inlineRuns(t.tokens, { ...style, strike: true }, D, false));
        break;
      case "codespan":
        runs.push(textRun(t.text, { font: "Consolas", ...style }, D));
        break;
      case "br":
        runs.push(new D.TextRun({ break: 1 }));
        break;
      case "link":
        runs.push(new D.ExternalHyperlink({
          link: t.href,
          children: [new D.TextRun({
            text: t.text || t.href,
            style: "Hyperlink",
            color: "0563C1",
            underline: {},
            ...style,
          })],
        }));
        break;
      case "image":
        runs.push(textRun(t.text ? `[${t.text}]` : "[image]", { italics: true, ...style }, D));
        break;
      default:
        if (t.tokens) runs.push(...inlineRuns(t.tokens, style, D, false));
        else if (t.text) criticRuns(t.text, style, D, runs);
    }
  }
  if (!top) return runs;
  // A highlight's start mark becomes the start of its comment's range, or
  // goes if no comment followed it.
  const out = runs.filter((r) => !(r instanceof HighlightStart) || r.id !== null);
  for (let i = 0; i < out.length; i++) {
    if (out[i] instanceof HighlightStart) out[i] = new D.CommentRangeStart(out[i].id);
  }
  return out.length ? out : [new D.TextRun("")];
}

class HighlightStart {
  id = null;
}

// marked splits plain text at characters like "<", which can cut a "<<}"
// in two; join neighbouring text pieces back together first.
function mergeText(tokens) {
  const out = [];
  for (const t of tokens || []) {
    const isText = t.type === "text" || t.type === "escape";
    const last = out[out.length - 1];
    if (isText && last && last.type === "text" && !last.tokens) last.text += t.text;
    else out.push(isText && !t.tokens ? { type: "text", text: t.text } : t);
  }
  return out;
}

// Plain text that may contain CriticMarkup: emit runs in the current change
// state, switching state at each mark; comment text becomes a Word comment.
function criticRuns(text, style, D, runs) {
  const c = D.critic;
  for (const piece of String(text).split(CRITIC_RE)) {
    if (!piece) continue;
    if (c.comment !== null) {
      if (piece === "<<}") {
        addComment(c.comment.trim(), D, runs, c.commentOn);
        c.comment = null;
      } else c.comment += piece;
      continue;
    }
    const lastHl = c.lastHl;
    c.lastHl = null;
    if (piece === "{++") c.mode = "ins";
    else if (piece === "{--") c.mode = "del";
    else if (piece === "++}" || piece === "--}") c.mode = "same";
    else if (piece === "{==") {
      if (!c.hl) runs.push((c.hl = new HighlightStart()));
    } else if (piece === "==}") {
      c.lastHl = c.hl;
      c.hl = null;
    } else if (piece === "{>>") {
      c.comment = "";
      c.commentOn = lastHl;
    } else {
      const opts = c.hl ? { ...style, highlight: "yellow" } : style;
      runs.push(textRun(piece.replace(/\n/g, " "), opts, D)); // soft break = space
    }
  }
}

function textRun(text, opts, D) {
  const c = D.critic;
  if (c.mode === "same") return new D.TextRun({ text, ...opts });
  const change = { id: c.nextId++, author: AUTHOR, date: c.date, text, ...opts };
  return c.mode === "ins" ? new D.InsertedTextRun(change) : new D.DeletedTextRun(change);
}

// A comment, on the highlight just before it when there is one. "Name: text"
// (as PDF notes are written) is shown under that name.
function addComment(text, D, runs, on) {
  if (!text) return;
  const c = D.critic;
  const id = c.comments.length;
  const { author, body } = commentAuthor(text, AUTHOR);
  c.comments.push({
    id,
    author,
    initials: initialsOf(author),
    date: new Date(c.date),
    children: [new D.Paragraph({ children: [new D.TextRun(body)] })],
  });
  if (on && on.id === null) on.id = id;
  else runs.push(new D.CommentRangeStart(id));
  runs.push(new D.CommentRangeEnd(id), new D.TextRun({ children: [new D.CommentReference(id)] }));
}

// Who wrote a comment: "Alice Wong: text" is Alice Wong's (as PDF notes are
// written), "Note: text" is no one's. Returns { author, body }.
export function commentAuthor(text, fallback) {
  const named = text.match(NAMED_RE);
  return named && !LABEL_RE.test(named[1]) ? { author: named[1], body: named[2] } : { author: fallback, body: text };
}

// "Alice Wong: …", "J. Smith: …", "张伟: …" — but not "Note: …".
const NAMED_RE = /^((?:\p{Lu}[\p{L}.'’-]*|\p{Lo}+)(?: (?:\p{Lu}[\p{L}.'’-]*|\p{Lo}+|de|van|von|da|di|del|le|la|bin|al)){0,3}): (\S[\s\S]*)$/u;
const LABEL_RE = /^(note|nb|n\.b\.|important|question|comment|todo|fixme|fix|warning|reply|answer|re|q|a|edit|update|action|remark|suggestion|caution|tip|example|hint|summary|issue|response|status|reason|see|also|ok|done|draft|new|old)$/i;

function initialsOf(name) {
  const letters = name.split(/\s+/).filter(Boolean).map((w) => w[0].toUpperCase());
  return letters.slice(0, 3).join("") || "R";
}

function orderedConfig(reference, { LevelFormat, AlignmentType }, start = 1) {
  return {
    reference,
    levels: [0, 1, 2, 3].map((level) => ({
      level,
      format: LevelFormat.DECIMAL,
      text: `%${level + 1}.`,
      alignment: AlignmentType.LEFT,
      start: level === 0 ? start : 1,
      style: { paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } } },
    })),
  };
}
