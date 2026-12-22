// Which typeface a PDF font is, for the Word file: its family, and whether
// it's bold or italic. A PDF names its fonts ("ABCDEF+TimesNewRomanPS-BoldMT"),
// which usually says all three. Some tools scramble the names
// ("GPDPKL+zfixbvi,Bold"), so a font is also recognised by the widths of its
// letters, which differ from one typeface to another.

// Family names as written in PDFs (lower case, no spaces) → the family Word
// knows. Free look-alikes that share a font's widths map to the original
// (a LibreOffice export of a Calibri document uses Carlito).
const KNOWN = {};
for (const [family, names] of Object.entries({
  "Times New Roman": "timesnewroman timesnewromanps times timesroman liberationserif tinos nimbusroman nimbusromno9l nimbusromanno9l texgyretermes freeserif",
  Arial: "arial helvetica liberationsans arimo nimbussans nimbussanl texgyreheros freesans",
  "Arial Narrow": "arialnarrow liberationsansnarrow helveticanarrow nimbussansnarrow",
  "Arial Black": "arialblack",
  "Courier New": "couriernew courier liberationmono cousine nimbusmono nimbusmonol nimbusmonops freemono texgyrecursor",
  Calibri: "calibri carlito",
  "Calibri Light": "calibrilight",
  Cambria: "cambria caladea",
  "Cambria Math": "cambriamath",
  Georgia: "georgia gelasio",
  Verdana: "verdana",
  Tahoma: "tahoma",
  "Trebuchet MS": "trebuchetms trebuchet",
  "Segoe UI": "segoeui",
  Garamond: "garamond",
  "Book Antiqua": "bookantiqua",
  "Palatino Linotype": "palatino palatinolinotype urwpalladiol texgyrepagella",
  "Century Gothic": "centurygothic",
  Century: "century",
  "Century Schoolbook": "centuryschoolbook newcenturyschlbk texgyreschola",
  "Bookman Old Style": "bookmanoldstyle bookman urwbookman",
  "Comic Sans MS": "comicsansms",
  Consolas: "consolas",
  "Lucida Console": "lucidaconsole",
  "Lucida Sans": "lucidasans",
  "Lucida Sans Unicode": "lucidasansunicode",
  "Franklin Gothic Book": "franklingothicbook",
  "Franklin Gothic Medium": "franklingothicmedium",
  "Gill Sans MT": "gillsans gillsansmt",
  Aptos: "aptos",
  Candara: "candara",
  Corbel: "corbel",
  Constantia: "constantia",
  Impact: "impact",
  "Helvetica Neue": "helveticaneue",
  "DejaVu Sans": "dejavusans",
  "DejaVu Serif": "dejavuserif",
  "DejaVu Sans Mono": "dejavusansmono",
  SimSun: "simsun songti",
  SimHei: "simhei",
  "Microsoft YaHei": "microsoftyahei",
  "Microsoft JhengHei": "microsoftjhenghei",
  MingLiU: "mingliu",
  PMingLiU: "pmingliu",
  DengXian: "dengxian",
  KaiTi: "kaiti",
  FangSong: "fangsong",
  "MS Mincho": "msmincho",
  "MS PMincho": "mspmincho",
  "MS Gothic": "msgothic",
  "MS PGothic": "mspgothic",
  Meiryo: "meiryo",
  "Yu Gothic": "yugothic",
  "Yu Mincho": "yumincho",
  "Malgun Gothic": "malgungothic",
  Batang: "batang",
  Gulim: "gulim",
  Dotum: "dotum",
  Symbol: "symbol opensymbol symbolmt",
  Wingdings: "wingdings wingdings2 wingdings3 zapfdingbats dingbats webdings",
})) {
  for (const n of names.split(" ")) KNOWN[n] = family;
}

const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

// Fonts that hold symbols in place of letters.
const SYMBOL_FAMILIES = new Set(["Symbol", "Wingdings"]);

// Words after a font's family name that make a family of their own in Word
// ("Calibri Light", "Arial Narrow"), and words that are only a style.
const FAMILY_WORDS = /^(light|thin|extralight|ultralight|semilight|medium|black|narrow|condensed|cond|extended|heavy)$/i;
const BOLD_RE = /bold|black|heavy|semibold|demi|^bd|bdit|extrabold|ultrabold/i;
const ITALIC_RE = /italic|oblique|^it$|bdit|^it[A-Z]|kursiv|slanted/i;
const STYLE_TAIL = /(BoldItalic|BoldOblique|Bold|Italic|Oblique|Regular|Roman|Book|Normal|Semibold|SemiBold|Demibold|Bd|It|BdIt)$/;

// Letter widths of common typefaces (1/1000 em, a–z then A–Z, three hex
// digits each), taken from fonts with identical metrics: Liberation Sans,
// Serif and Mono for Arial, Times New Roman and Courier New; Carlito for
// Calibri; Caladea for Cambria. [family, bold, italic, widths]
const METRICS = [
  ["Arial", 0, 0, "22c22c1f422c22c11622c22c0de0de1f40de34122c22c22c22c14d1f411622c1f42d21f41f41f429b29b2d22d229b26330a2d21161f429b22c3412d230a29b30a2d229b2632d229b3b029b29b263"],
  ["Arial", 1, 0, "22c26322c26322c14d26326311611622c11637926326326326318522c14d26322c30a22c22c1f42d22d22d22d229b26330a2d211622c2d22633412d230a29b30a2d229b2632d229b3b029b29b263"],
  ["Times New Roman", 0, 0, "1bc1f41bc1f41bc14d1f41f41161161f411630a1f41f41f41f414d1851161f41f42d21f41f41bc2d229b29b2d226322c2d22d214d1852d22633792d22d222c2d229b22c2632d22d23b02d22d2263"],
  ["Times New Roman", 1, 0, "1f422c1bc22c1bc14d1f422c11614d22c11634122c1f422c22c1bc18514d22c1f42d21f41f41bc2d229b2d22d229b26330a30a1851f430a29b3b02d230a26330a2d222c29b2d22d23e82d22d229b"],
  ["Times New Roman", 0, 1, "1f41f41bc1f41bc1161f41f41161161bc1162d21f41f41f41f41851851161f41bc29b1bc1bc18526326329b2d22632632d22d214d1bc29b22c34129b2d22632d22631f422c2d226334126322c22c"],
  ["Times New Roman", 1, 1, "1f41f41bc1f41bc14d1f422c1161161f411630a22c1f41f41f418518511622c1bc29b1f41bc18529b29b29b2d229b29b2d230a1851f429b2633792d22d22632d229b22c2632d229b37929b263263"],
  ["Courier New", 0, 0, "258".repeat(52)],
  ["Calibri", 0, 0, "1df20d1a720d1f21311d720d0e50ef1c70e531f20d20f20d20d15d18714f20d1c42cb1b11c518b2432202152671e81cb27726f0fc13f2081a43572862962052a121f1cb1e728223737a2071e71d4"],
  ["Calibri", 1, 0, "1ee2191a22191f713c1da2190f60ff1e00f632d21921a21921916318f15b2191d92e91cb1da18d25e2312112761e81cb27d27710b14b2231a736a2932a42142ae2331d91ef28d24f38a2272081de"],
  ["Calibri", 0, 1, "2022021a02021de1312022020e50ef1c70e531720220120220215718514f2021be2cb1b11bf18b24322020a2671e81cb27726f0fc13f2081a435728528e20529821f1c41e728223737a2071e71d4"],
  ["Calibri", 1, 1, "21021019c2101eb13c21020f0f60ff1e00f632420f20f21021016018a15b20f1d52e91cb1d618d25e2312072761e81cb27d27710b14b2231a736a29029c2142a52331d11ef28d24f38b2272081de"],
  ["Cambria", 0, 0, "1d62081a52081b91391cb22a1150ff20d10f32d22e1e02081f518c1881452221d62d01e31e21ac25724320727121c1fd21b2b81571302761f53782b52572152572651c522d2af25637923b22d1fb"],
  ["Cambria", 1, 0, "20d2381c223a20114f1fc25813412924d13737b25c21223d22f1c61bc16d26120730b20d2091d028d27a22729822f21624a2cf1661542a821d34d2ae2872512872801d924b2b72783bf26824b22a"],
  ["Cambria", 0, 1, "2031f01b22011b411c1ed2101070f31e91003202141e31f620017816b1542131af2b61be1af1b12422181ef2561fa1f11fd2a114a12e24a1da34328e2451f726e23e19e1f926f22934f22120b1e3"],
  ["Cambria", 1, 1, "2342331d323f1e814d22124312711921e12336624622a23e22c1c41ab15f24d1eb2f81e21eb1d426626021e29023821a24c2b715914a29320433b29e2872422932771ea23729625239a24a23021f"],
  // Georgia, from a document set in it (some capitals missing).
  ["Georgia", 0, 0, "1f82301c623e1e31451fd24612512421811e37124f21b23b23019a1b015923f1f12e11f91ec1bc29f28e2822ed28d25700032f18620600025c39f2ff2e82620002be23126b0000003d0000000000"],
].map(([family, bold, italic, hex]) => {
  const widths = {};
  for (let i = 0; i < 52; i++) {
    const w = parseInt(hex.slice(3 * i, 3 * i + 3), 16);
    if (w) widths[LETTERS[i]] = w;
  }
  return { family, bold: !!bold, italic: !!italic, widths };
});

// The letter widths ({ "a": 444, … } in 1/1000 em) of one of the typefaces
// above, or null.
export function letterWidths(family, bold = false, italic = false) {
  const m = METRICS.find((f) => f.family === family && f.bold === bold && f.italic === italic);
  return m ? m.widths : null;
}

// Describe a font from its PDF name and the widths of the letters it drew
// ({ "a": 444, … } in 1/1000 em):
//   { family, bold, italic, symbol }  — family is null when unknown
export function describeFont(name, widths = {}) {
  const raw = String(name || "").replace(/^[A-Z]{6}\+/, "");
  let [, base, style] = raw.match(/^(.*?)(?:[-,_](.*))?$/) || [, raw, ""];
  style = style || "";
  // "TimesNewRomanBold", "FreeSerifBold": a style glued to the name.
  const glued = base.match(STYLE_TAIL);
  if (glued && glued.index >= 3) {
    style = glued[1] + style;
    base = base.slice(0, glued.index);
  }
  base = base.replace(/(PSMT|PS|MT)$/, "");
  style = style.replace(/(PSMT|PS|MT)$/, "");
  let bold = BOLD_RE.test(style);
  let italic = ITALIC_RE.test(style);
  // "Calibri-Light" is the family "Calibri Light".
  const extra = style.split(/(?=[A-Z])/).filter((w) => FAMILY_WORDS.test(w));
  const key = (base + extra.join("")).toLowerCase().replace(/[^a-z0-9]/g, "");
  const baseKey = base.toLowerCase().replace(/[^a-z0-9]/g, "");

  let family = KNOWN[key] || (extra.length && KNOWN[baseKey] ? `${KNOWN[baseKey]} ${extra.join(" ")}` : null);
  if (!family) {
    const match = matchWidths(widths, bold, italic);
    if (match && match.error <= 0.02) {
      family = match.family;
      bold ||= match.bold;
      italic ||= match.italic;
    } else if (/^[A-Z][A-Za-z ]{2,}$/.test(base) && /[aeiouy]/i.test(base)) {
      family = splitName(base) + (extra.length ? " " + extra.join(" ") : "");
    } else if (match && match.error <= 0.08) {
      family = match.family; // the nearest common typeface
    }
  }
  return { family, bold, italic, symbol: SYMBOL_FAMILIES.has(family) };
}

// The common typeface whose letter widths are closest to these, with the
// median relative difference (0.01 = 1%), or null if too few letters to say.
function matchWidths(widths, bold, italic) {
  let best = null;
  for (const m of METRICS) {
    const errors = [];
    for (const [ch, w] of Object.entries(widths)) {
      const ref = m.widths[ch];
      if (ref && w > 0) errors.push(Math.abs(w - ref) / ref);
    }
    if (errors.length < 6) continue;
    errors.sort((a, b) => a - b);
    let error = errors[errors.length >> 1];
    // A tie goes to the style the name gave.
    if (m.bold !== bold) error += 0.001;
    if (m.italic !== italic) error += 0.001;
    if (!best || error < best.error) best = { ...m, error };
  }
  return best;
}

// "SourceSansPro" → "Source Sans Pro".
function splitName(name) {
  return name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").trim();
}

