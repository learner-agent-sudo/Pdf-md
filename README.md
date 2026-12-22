# PDF / Word → Markdown

A tiny, self-contained website that converts **PDF, Word (`.docx`), and image**
files into **Markdown (`.md`) or Word (`.docx`)** — handy for feeding large
documents into Claude or editing them further. Drop in several files at once
and download them individually or as a zip. Scanned/image files can be read
with optional **OCR**.

**Everything runs in your browser, offline.** Files are read locally with
Mozilla's [pdf.js](https://mozilla.github.io/pdf.js/) (PDF),
[mammoth.js](https://github.com/mwilliamson/mammoth.js) +
[Turndown](https://github.com/mixmark-io/turndown) (Word in),
[Tesseract.js](https://github.com/naptha/tesseract.js) (OCR), and
[marked](https://github.com/markedjs/marked) +
[docx](https://github.com/dolanmiu/docx) (Word out) — all bundled into this
repo, so there are **no external network calls at all**. The page also ships a
strict Content-Security-Policy that forbids any outbound connection, so the
browser will physically refuse to upload your files. This matters for documents
containing signatures or private data.

## How to use it

You don't need to install anything, and after the files are on your machine it
works with no internet connection.

Because the tool uses ES modules and a web worker, browsers require it to be
**served over `http`** rather than opened with a raw `file://` path. Two easy
ways:

**A) Run a one-line local server** (fully private, offline):

```bash
cd Pdf-md
python3 -m http.server 8000
# then open http://localhost:8000 in your browser
```

**B) Use the GitHub Pages link** (see *Hosting* below) if you'd rather have a URL.

Then:

1. Drag one or more PDF / `.docx` files onto the drop zone — or click
   **Choose files**.
2. Wait for the progress bar (each file is processed in turn; large PDFs go
   page by page).
3. Each file gets its own result card — click **Download .md** or **Copy**.
   With two or more files, **Download all (.zip)** saves them together. The
   download format follows the **Output** setting (`.md` or `.docx`).

## Options

- **Output** — choose **Markdown (`.md`)** or **Word (`.docx`)**. Word output
  is a genuine OOXML document (real headings, bold/italic, lists, and tables)
  that opens in Word, Google Docs, LibreOffice, and Pages — not an HTML file
  renamed to `.docx`. Changes marked in the Markdown (`{++added++}`,
  `{--removed--}`, `{>>comment<<}`) become real Word **tracked changes** and
  **comments**, ready to accept or reject; `{==highlighted==}` text is
  highlighted, and a comment written `{>>Name: text<<}` is credited to Name.
  A PDF's Word file also keeps the PDF's look: fonts, spacing, headers and
  footers, pictures and ruled tables (see *PDF → Word* below).
- **Detect headings from font sizes** *(PDF)* — bigger text becomes `#`, `##`,
  `###`. Word headings come straight from the document's own styles.
- **Insert page-break markers** *(PDF)* — adds a `---` between pages. In a
  Word download, each PDF page starts a new page (one that runs a little
  long in Word, such as a page number set low, has the space between its
  paragraphs tightened to fit).
- **Mark image/signature regions** — flags images/signatures with a marker
  instead of dropping them silently (applies to both PDF and Word).
- **OCR scanned pages & images** *(off by default)* — reads text off image
  pixels using Tesseract.js. Turn this on for scanned PDFs and image files.
  The **OCR language** defaults to **Auto-detect** (handles pages that mix
  English with another language); you can also force a specific language
  (English, French, German, Spanish, Italian, Portuguese, Chinese
  Simplified/Traditional, Japanese, Korean). OCR is noticeably slower (a few
  seconds per page), so leave it off for normal text PDFs.
- **Keep tracked changes & comments** *(on by default, Word and PDF
  redlines)* — when converting a Word file, insertions are marked
  `{++like this++}`, deletions are kept as `{--like this--}`, and comments are
  inlined as `{>>note<<}`
  ([CriticMarkup](http://fletcher.github.io/MultiMarkdown-4/CriticMarkup)). A
  PDF that was marked up directly — struck-through text and red insertions —
  is read the same way (see *PDF redlines* below). Download as Word to get them
  back as real tracked changes. Turn the option off to get the clean,
  changes-accepted text instead.
- **Compare 2 files → tracked-changes Word** — upload the original file, then
  the revised one, to get a Word `.docx` **redline** (see below).
- **Remove personal & commercial information** — strip personal identifiers,
  sensitive personal data, and commercial terms, plus any words you list.
  **On by default for Markdown, off for Word.** See *Removing personal &
  commercial information* below.

## What converts well (and what doesn't)

| Content                          | Result                                             |
| -------------------------------- | -------------------------------------------------- |
| Text-based PDFs (Word, LaTeX…)   | ✅ Clean text, headings, paragraphs                 |
| PDF → Word                       | ✅ Same fonts, spacing, headers/footers, pictures  |
| PDF redlines (struck / red text) | ✅ Tracked changes in Word, CriticMarkup in `.md`   |
| Non-English text (French, 中文…) | ✅ Extracted directly; scans need OCR + the language |
| Word `.docx`                     | ✅ Headings, bold/italic, lists, and tables         |
| Scanned PDFs / images + OCR      | ✅ Printed text extracted (turn OCR on, pick language)|
| Scanned pages inside a typed PDF | ✅ With OCR, editable text in Word; signatures and plans kept as pictures |
| Acrobat comments & sticky notes  | ✅ Strike-outs, inserts, highlights, notes, replies |
| Filled-in PDF forms              | ✅ Typed values, ☒ ticked boxes, ◉ chosen options   |
| Tick boxes printed on a form     | ✅ ☐ empty, ☑ ticked, ☒ crossed                    |
| Pen marks on scans (with OCR)    | ✅ Struck/scribbled-out words, circles, highlighter |
| Very long PDFs (100+ pages)      | ✅ Processed page by page with live progress         |
| Multi-column / complex PDF layout| ⚠️ Usable, but reading order may need tidying      |
| PDF tables                       | ⚠️ Ruled tables rebuilt in Word; `.md` gets text only |
| Handwriting (even with OCR)      | ⚠️ Not read; flagged in place as a comment to check |
| Old binary `.doc`                | ❌ Not supported — save as `.docx` first            |
| Signatures (e.g. DocuSign)       | ⚠️ Not text: `.md` gets a marker; a PDF's Word file keeps the picture |

In PDFs, running headers and footers (page numbers, form codes, "Initials ____"
lines) are removed, and a sentence that runs across a page break is rejoined.
A PDF's Word file puts them back as its own header and footer, with page
numbers that count themselves.

### About OCR

OCR uses [Tesseract.js](https://github.com/naptha/tesseract.js). The first time
you run it in a session, the browser loads the engine (~3 MB WASM) and the
chosen language's data (~0.6–2 MB) from the local `vendor/` folder — no network.
Only the selected language is downloaded. A scanned PDF page with no text layer
(or one whose text is garbled because its font lacks a Unicode map) is
rasterized and read automatically when OCR is on; image files (PNG/JPG/WebP)
are OCR'd whole.

A PDF often mixes typed pages with a scanned document (an agreement with an
older lease attached, signed through DocuSign). A page that is mostly one
scanned picture is read by OCR too, even when it carries a line or two of
real text on top, such as a signing service's envelope ID, a page number or
a stamp. That text stays as it is, and the scan under it is read. (A
picture put on a typed page beside its text, such as a plan under a
heading, isn't a scan: it stays a picture.) Up to four
pages are read at once, depending on the computer's cores and memory: about
three and a half minutes for a 96-page PDF with 80 scanned pages on a
4-core computer.

Before reading, each scan is turned to grey (so a word on a yellow or green
box isn't lost), boxes filled in over words are painted out, and so are long
lines struck through a passage (they are still found where they were, so the
words come out struck through). A contents page is read a second time with
its dot leaders painted out, as a row of dots makes OCR misread the words and
page numbers beside it, and the dots are put back. Words read with low
confidence are cut out and read again on their own, and specks of dust read
as a line of letters are left out. A scan's own page numbers and running
lines are left out of the text too, but only where they are on most of its
pages: a heading that happens to start a few of them ("ARTICLE 5") stays.
A struck word whose letters lost a stroke with the line through them ("tho
Torm") is corrected from the document's own words ("the Term"). With OCR
off, a scanned page keeps its scan as a picture in the Word file, and the
Markdown says the page is a scan.

### Word (.docx) fidelity

Word stores some things in ways a naïve converter loses. The tool restores them
before conversion:

- **Auto-numbering** — Word's list/heading numbers (`1.`, `1.1.`, `a)`) are
  generated on the fly, not stored as text, so a plain conversion drops them (or
  renumbers nested items as `1., 2.`). The tool computes each number from the
  document's numbering definitions and writes it out literally, so `1.1`, `1.2`,
  `2.` survive — and cross-references still line up.
- **Tracked changes & comments** — instead of silently accepting insertions and
  discarding deletions and comments, they're preserved as CriticMarkup (see the
  option above).
- **Merged table cells** — a cell spanning columns/rows is expanded into aligned
  empty cells so the Markdown table stays lined up instead of shifting.

### PDF → Word

A PDF downloaded as Word is built from where everything sits on each page,
not from the Markdown, so it looks like the PDF. It still edits like a normal
document: the text flows and wraps, with no fixed text boxes.

- **Text** — each typeface, size, bold and italic, colour and underline. A
  PDF often scrambles its font names; the typeface is then recognised from
  its letter widths.
- **Paragraphs** — alignment (left, centred, right, justified), indents,
  hanging numbers and bullets, columns lined up with tabs, line spacing and
  the space between paragraphs.
- **Pages** — paper size, orientation and margins, changing where the PDF's
  do (a Letter addendum after a Legal form). With *Insert page-break
  markers* on, each PDF page starts a new Word page.
- **Headers and footers** — running lines (a title, "Page 3 of 20", form
  codes) and a letterhead's logo become the Word file's own header and
  footer, with live page numbers.
- **Pictures** — logos, signatures, charts and photos, at their size and
  place: on a line of their own, beside the text they sat next to, or at the
  top or bottom of the page. A picture used on many pages is stored once.
- **Tables and lines** — a table drawn with lines becomes a real Word table:
  rows and columns as drawn, merged cells, and borders only where the PDF
  draws them. A line across the page (under a title, for a signature) stays.
- **Tick boxes** — as ☐ / ☑ / ☒.
- **Redlines and comments** — as tracked changes and Word comments (see
  below). With *Keep tracked changes* off, the changes are applied and the
  new wording takes the look of the text around it.
- **Scanned pages** (with OCR) — read into normal, editable text, in the
  size it was printed, with or without serifs as printed, bold where the
  strokes are heavier, centring and indents, highlighting, contents pages'
  dot leaders, and passages struck through (as deletions). What isn't text
  (a signature, a plan, a stamp) is cut out of the scan and kept as a
  picture where it was, with any words on it (a plan's labels stay on the
  plan), and a box filled in over words (blacked or coloured out) stays a
  solid bar (█). A page that is all picture, such as a photo or a page-size
  redaction, is kept whole, and a page whose plan and text together are
  taller than the Word page has its pictures made smaller to fit, rather
  than run on to the next page. In Markdown, which has no pictures, *Mark
  image/signature regions* puts `*(image omitted)*` where a picture is.
  Typed pages and the scanned document after them each keep their own
  margins.

Limits: drawings other than lines (diagrams, shapes), background shading and
cell colours are not drawn. A table drawn without lines stays as text lined
up with tabs. A blank drawn as a line rather than typed ("Phone: ____")
loses its line. A typeface missing from the computer opening the file is
replaced by a similar one. When removing personal or commercial information
from a Word file, pictures are left out (a signature or a logo may be what
should go), and their space is left blank. Words read off a scan are only as
good as the OCR: a smudged word, a postcode or a figure can come out wrong,
so check names and numbers against the original. A table on a scan comes out
as text in its ruled lines, or as a picture where OCR can't read it well.

### PDF redlines

Contracts are often edited on the PDF itself: deleted words are struck through
and new wording is typed in red. pdf.js's text extraction drops colour and
drawn lines, so the tool also reads each page's drawing instructions, places
every character itself, and checks which ones a line is drawn through or
under. Then:

- **Struck-through text** (in any colour) is a deletion → `{--…--}`.
- **Text in the strike lines' colour** — red in a typical redline, and red when
  the strike lines are black — is an insertion → `{++…++}`. This applies only
  in a document that also has struck-through text, so a normal PDF with a red
  heading is left alone.
- **Word / LibreOffice "show markup" PDFs** — deletions struck and insertions
  underlined in a reviewer's colour (blue, green…) — are recognised too. In a
  colour other than red the text must also be underlined, so a title that
  happens to share the colour stays normal. Double-underlined text (as
  comparison tools mark insertions) counts as inserted.
- **Form fill-ins** (typically blue, underlined) and links stay normal text.

Download as **Word** to get the edits back as real tracked changes that can be
accepted or rejected one by one, or keep them as CriticMarkup in Markdown.
With the option off, the edits are applied: deletions dropped, insertions kept.

Limits: insertions must be red, or in the deletions' colour; text added in some
other colour without any strike-through in the document isn't flagged. Side-by-
side columns such as signature blocks are read line by line, across both
columns.

#### Acrobat comments and form fields

Edits made with Acrobat's (or Preview's, Edge's…) comment tools are stored
next to the page rather than in it. They are read too, and snapped to the
words they cover:

- **Strike-out** → deletion. **Insert text** (the caret) → insertion, and a
  caret paired with a strike-out → a replacement.
- **Highlight, underline, squiggly** → `{==highlighted==}`, with the note
  typed on it attached as a comment.
- **Sticky notes, text boxes and replies** → comments placed where they sit
  on the page, credited to their author (`{>>Alice Wong: …<<}`), which a Word
  download keeps as the comment's author.
- **Pen (ink) drawings and shapes**: a line through words deletes them, and a
  circle or box around words highlights them.
- **Form fields** that were filled in but not flattened: typed values,
  ticked boxes (☒ / ☐), and the chosen radio option (◉ / ○).

The result card lists anything it found but could not place (e.g. a stamp).

#### Marks on scanned pages

With OCR on, a scanned or photographed page is also checked for what a
person marked on it by hand, and the marks are read the same way:

- **A pen line through words** (any colour) or **words scribbled out** →
  deletion.
- **Highlighter**, **a circle drawn round words**, or **a pen underline** →
  `{==highlighted==}`.
- **Handwritten notes** in the margin or between lines can't be read
  reliably, so each becomes a comment where it sits,
  `{>>Handwritten note — check the original<<}`, and the result card counts
  them.

The marks are lifted off a copy of the page before it is read again, so the
words under them come out whole. Limits: black pen marks other than lines
through words and scribbles (a black circle, say) aren't detected, as they
look like print; handwritten insertions aren't read, only flagged; and
tables on scans are read poorly by the OCR engine itself.

### Auto-detect language

With OCR set to **Auto-detect**, the tool runs a quick English probe on the
first page needing OCR. If the script is Latin, a small heuristic (accents +
common words) picks the European language; otherwise a combined pass decides
between Chinese, Japanese, and Korean. English is always kept in the mix, so
pages that mix English with Chinese/French still read correctly. For a document
in one known language, forcing that language in the dropdown is fastest and most
accurate.

## Comparing two files (track changes)

Tick **Compare 2 files** and upload the **original** first, then the **revised**
version (each may be PDF, Word `.docx`, `.md`, or `.txt`). The tool produces a
single Word `.docx` with real **tracked changes** (`<w:ins>` / `<w:del>`) that
you accept or reject in Word, Google Docs, or LibreOffice, plus an on-screen
`+`/`−` preview.

The redline preserves the formatting that survives conversion — **heading
levels (relative font sizes), bullets, numbered lists, and bold / italic /
inline-code** — and carries that styling onto the tracked changes themselves
(a changed bold word stays bold in both its deletion and its insertion). It
compares word by word (character by character for Chinese/Japanese).

What it can't reproduce is formatting that Markdown doesn't carry: exact fonts,
colors, and absolute point sizes. Those would require parsing the Word OOXML
run-by-run (a Word-only path). For a pixel-perfect compare of two `.docx`
files, Word's own *Review → Compare* is still the specialist; this tool's edge
is a quick, portable redline **across mixed formats** (e.g. a PDF vs. a Word
draft), which Word can't do. Note also that a change to *formatting alone*
(identical words, different styling) is applied in the output but not marked as
a separate tracked revision.

## Removing personal & commercial information

The **Remove from the output** panel replaces each detected item with a
labelled placeholder, so the text still reads sensibly, e.g. when pasted into
Claude:

> Dear [PERSON 1], the Client shall pay [AMOUNT] per year with a [RATE]
> discount, payable [TERMS]. Contact [PERSON 2] at [EMAIL].

| Option | What it removes |
| ------ | --------------- |
| **Personal identifiers** | Names, emails, phone numbers, postal addresses, dates of birth, ID numbers (passport, HKID, China ID, SSN, UK NI, NRIC…), bank accounts / IBANs, card numbers, IP addresses, social-profile links |
| **Sensitive personal data** | Sentences or table cells about health, religion, ethnicity, sexuality, political views, union membership, biometric/genetic data, or criminal records |
| **Commercial terms** | Money amounts (any currency, in figures or words, incl. `人民币100万元`), percentages and rates, payment terms (`Net 30`, "within 30 days of invoice"), and values of fields/columns like *Price*, *Fee*, *Total*, *Budget*, *ARR* |
| **Also remove** | Any words you type, comma-separated (client names, project code names…). They become `[REDACTED 1]`, `[REDACTED 2]` in the order you list them |

- **Defaults follow the output format.** Markdown is usually shared or fed to
  AI tools, so all three options start ticked. Word is usually your own
  working copy, so they start unticked. Each format remembers your choices
  while the page is open. A comparison redline counts as Word.
- **Changes apply instantly**, without converting again. The preview, **Copy**,
  downloads, and the zip all use the redacted text. Each result says what was
  removed, e.g. *Removed 17 items: 4 people (5 mentions) · 3 emails · 3 amounts*.
- **The same person keeps the same number** (`[PERSON 2]`) throughout a
  document: "Mr Smith" and "Smith" match an earlier "John Smith". When
  comparing two files, both share the numbering, so the redline shows real
  changes only.
- **File names are cleaned too.** Your custom words and detected names are
  also removed from the download's file name.

**How detection works, and its limits.** This is pattern matching, not AI.
Nothing leaves the browser. A name is found when something points to it:
a label (`Name:`, `Signed by:`, `姓名：`), a title (`Mr`, `Dr`, `陈先生`),
a greeting or sign-off, or a *Name/Owner/Contact* table column. Once found,
every other mention of it is removed. A name standing alone in running text
("Alice will send it") is missed unless it also appears somewhere with a cue,
so add such names to **Also remove**. ID and card numbers are checked against
their checksums to avoid false hits. Sensitive-data detection skips policy
wording that lists several categories ("…regardless of race, religion or
disability") and names of laws ("the Americans with Disabilities Act").
Ordinary business terms such as "customer health score" or "race condition"
are left alone, and tracked-change marks are never cut by a rule. PDF tables
lose their columns, so column-based detection only works for Word tables.
**Always check the preview before sharing.**

### Long documents

Large PDFs are processed one page at a time with a live progress bar, and each
page's memory is released as it goes. If a single page can't be read, it's
marked `*(page N could not be read)*` and the rest of the document still
converts — the result's label notes how many pages (if any) were unreadable.

## Hosting (optional)

This repo includes a GitHub Actions workflow
(`.github/workflows/deploy-pages.yml`) that publishes the site to **GitHub
Pages** automatically on every push to `main`.

**One-time setup:** in the repo, go to **Settings → Pages** and set
**Source → GitHub Actions**. After the next push (or a manual run from the
**Actions** tab), the site is live at
`https://<your-user>.github.io/<repo>/`. The workflow re-deploys on each push,
so the link always reflects the latest code.

Prefer no hosting at all? The site is fully static — just run the local server
described above.

### Uptime monitoring (healthchecks.io)

The workflow `.github/workflows/healthcheck.yml` tests the live site every hour
(and after each deploy) with `scripts/healthcheck.sh`, then reports the result
to [healthchecks.io](https://healthchecks.io). The test checks that the page
loads, that the no-upload Content-Security-Policy is still intact, and that every
file the converter needs (scripts, workers, OCR engine, language packs) is
served. You get an alert if a check fails, **or if checks stop arriving**.

**One-time setup:**

1. In healthchecks.io, **Add Check**. Set **Period = 1 hour** and **Grace = 1
   hour**, because GitHub's scheduled runs are often 10–30 minutes late.
2. Copy the check's **ping URL** (`https://hc-ping.com/…`).
3. In this repo, go to **Settings → Secrets and variables → Actions → New
   repository secret**. Name it `HEALTHCHECKS_PING_URL` and paste the ping URL.
   Keep it a secret, because anyone who has it can send fake pings.
4. In the **Actions** tab, open **Site health check** and click **Run workflow**.
   The check should turn green within a minute. Each ping includes the
   file-by-file report, which you can see in the check's event log.
5. In healthchecks.io → **Integrations**, choose how you want to be alerted
   (email is on by default).

If you use a custom domain, add a repository *variable* named `SITE_URL`
with that domain. You can also run the test by hand:
`scripts/healthcheck.sh https://<your-user>.github.io/<repo>/`.

The monitoring runs only on GitHub's servers. The page itself still makes no
outbound connections and reports nothing about visitors or their files. Note:
GitHub pauses scheduled workflows in a repo with no activity for 60 days.
healthchecks.io will then alert you that pings have stopped, and you can
re-enable the workflow from the Actions tab.

### Is it safe to host publicly?

Yes. There is no server, database, account, or secret — just static files.
A PDF you convert is processed entirely inside *your* browser and is never
transmitted, so a public link does not expose any of your documents; it only
lets other people run the same converter on *their own* files. Making the repo
private hides the (harmless) source code but adds no protection for your data.
If you want a hosted link only you can reach, that requires private GitHub
Pages (a paid plan); otherwise just run it locally with the command above.

## Files

- `index.html` — page, UI, and Content-Security-Policy
- `app.js` — drag/drop, batch handling, PDF/Word/image/MD → Markdown logic
- `pdf-layout.js` — PDF text lines → paragraphs, headings, running-footer removal
- `pdf-to-docx.js` — PDF → Word laid out like the PDF (paragraphs, headers and footers, pictures, tables)
- `pdf-fonts.js` — recognises a PDF font's typeface, bold and italic for the Word file
- `pdf-images.js` — copies a PDF page's pictures for the Word file
- `pdf-markup.js` — reads redlines drawn on a PDF (struck-through and coloured text), tick boxes and ruled lines
- `pdf-annots.js` — reads Acrobat comments (strike-outs, inserts, highlights, notes) and form fields
- `scan-marks.js` — finds pen marks, highlighter, and handwriting on scanned pages
- `scan-page.js` — reads a scanned page for Word: OCR passes, typeface, bold and sizes, filled-in boxes, and the pictures cut out of it
- `md-to-docx.js` — Markdown → real OOXML `.docx`, CriticMarkup → tracked changes (via marked + docx)
- `compare.js` — two-file diff → tracked-changes `.docx` (via marked + diff + docx)
- `docx-enrich.js` — restores Word numbering, tracked changes & comments pre-mammoth
- `redact.js` — removes personal identifiers, sensitive data & commercial terms
- `style.css` — styling
- `scripts/healthcheck.sh` — live-site smoke test (used by the health check workflow)
- `.github/workflows/` — `deploy-pages.yml` (publish) and `healthcheck.yml` (monitor)
- `vendor/` — bundled libraries, all local (no CDN):
  - `pdf.min.mjs`, `pdf.worker.min.mjs` — pdf.js (PDF parsing)
  - `mammoth.browser.min.js` — Word `.docx` → HTML
  - `turndown.js`, `turndown-plugin-gfm.js` — HTML → Markdown (with tables)
  - `jszip.min.js` — bundle multiple `.md` files into a zip
  - `tesseract.min.js`, `tesseract-worker.min.js`,
    `tesseract-core-simd-lstm.wasm(.js)` — OCR engine
  - `*.traineddata.gz` — OCR language data (eng, fra, deu, spa, ita, por,
    chi_sim, chi_tra, jpn, kor)
  - `marked.umd.js` — Markdown parser, and `docx.umd.js` — Word `.docx` writer
  - `diff.min.js` — text diffing for the two-file comparison
