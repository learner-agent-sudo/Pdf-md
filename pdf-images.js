// Pictures on a PDF page — logos, signatures, photos, charts saved as images —
// for the Word file. pdf-markup.js finds where each is drawn; this copies its
// pixels out of pdf.js (which lets go of them once the page is done) and keeps
// them as a PNG or JPEG file, ready for when a Word file is made.

// pdf.js's image kinds.
const GRAYSCALE_1BPP = 1;
const RGB_24BPP = 2;
const RGBA_32BPP = 3;

// No more detail than this is kept: 200 dpi at the size the picture is shown.
const DPI = 200;
const MAX_SIDE = 2400;
// At most this much picture data is kept for one document.
const MAX_BYTES = 60e6;

// The pictures drawn on a page: [{ x0, y0, x1, y1, file: { type, data }, key }]
// in PDF units. A picture too small to see is left out, and so is one that
// covers most of the page (a scan, a page background) unless opts.large, or
// little of the page's text (opts.items) is on it (a plan under a heading).
// The same picture on several pages (a logo) shares one file, and the same
// key.
//   placements: readPageMarkup()'s images;  box: the page's [x, y, w, h];
//   store: one per document, { files: Map, bytes } — pass the same each page;
//   opts.skip(placement): leave this one out.
export async function pageImages(page, placements, box, store = { files: new Map(), bytes: 0 }, opts = {}) {
  const out = [];
  const pageArea = box[2] * box[3];
  for (const p of placements || []) {
    const w = p.x1 - p.x0;
    const h = p.y1 - p.y0;
    if (!p.upright || w < 3 || h < 3) continue;
    if (w * h > 0.5 * pageArea && !opts.large && !(opts.items && charsOn(opts.items, p) < 20)) continue;
    if (opts.skip && opts.skip(p)) continue;
    if (out.some((o) => Math.abs(o.x0 - p.x0) < 0.5 && Math.abs(o.y0 - p.y0) < 0.5 && Math.abs(o.x1 - p.x1) < 0.5)) continue;
    if (store.bytes > MAX_BYTES) break;
    try {
      const img = typeof p.src === "string" ? await objectOf(page, p.src) : p.src;
      if (!img) continue;
      const mask = p.mask && typeof img.data === "string" ? await objectOf(page, img.data) : img;
      const canvas = p.mask ? maskCanvas(mask, p.fill, w, h) : imageCanvas(img, w, h);
      const file = canvas && (await encode(canvas));
      if (!file) continue;
      const key = `${file.type}:${file.data.length}:${hashOf(file.data)}`;
      if (!store.files.has(key)) {
        store.files.set(key, file);
        store.bytes += file.data.length;
      }
      out.push({ x0: p.x0, y0: p.y0, x1: p.x1, y1: p.y1, file: store.files.get(key), key });
    } catch (err) {
      console.warn("couldn't copy a picture from the PDF:", err);
    }
  }
  return out;
}

// How many letters of `items` (text items) are on a box (x0, y0, x1, y1);
// with `beside`, how many are off it.
function charsOn(items, b, beside = false) {
  let n = 0;
  for (const it of items) {
    if (!it.str) continue;
    const off = it.x + (it.width || 0) < b.x0 - 2 || it.x > b.x1 + 2 || it.y > b.y1 + 2 || it.y + (it.size || 0) < b.y0 - 2;
    if (off === beside) n += it.str.replace(/\s/g, "").length;
  }
  return n;
}

// The scanned page a page is: pictures that together cover most of it,
// side by side or one on another (a scanner's strips), as the placements in
// them and the rectangle they fill; or null. Pictures apart from each other
// (two plans on a page) are separate pictures, not a scan; nor is a picture
// with a good deal of the page's text (`items`) beside it rather than on it,
// as a plan put on a typed page under its heading.
export function scanCover(placements, box, items = []) {
  const pics = (placements || []).filter((p) => p.x1 - p.x0 >= 3 && p.y1 - p.y0 >= 3);
  const pageArea = box[2] * box[3];
  const touch = (a, b) => a.x0 <= b.x1 + 2 && b.x0 <= a.x1 + 2 && a.y0 <= b.y1 + 2 && b.y0 <= a.y1 + 2;
  const groups = [];
  for (const p of pics) {
    const near = groups.filter((g) => g.some((q) => touch(p, q)));
    const merged = [p];
    for (const g of near) {
      merged.push(...g);
      groups.splice(groups.indexOf(g), 1);
    }
    groups.push(merged);
  }
  for (const g of groups) {
    const area = g.reduce((sum, p) => sum + (p.x1 - p.x0) * (p.y1 - p.y0), 0);
    const x0 = Math.min(...g.map((p) => p.x0));
    const y0 = Math.min(...g.map((p) => p.y0));
    const x1 = Math.max(...g.map((p) => p.x1));
    const y1 = Math.max(...g.map((p) => p.y1));
    if (area >= 0.5 * pageArea && (x1 - x0) * (y1 - y0) >= 0.5 * pageArea && g.every((p) => p.upright)) {
      if (charsOn(items, { x0, y0, x1, y1 }, true) >= 100) continue;
      return { placements: g, x0, y0, x1, y1 };
    }
  }
  return null;
}

// A picture cut from a scanned page (a canvas), kept as a file like the
// PDF's own: { file, key }, or null when the document has kept enough.
export async function keepPicture(canvas, store) {
  if (store.bytes > MAX_BYTES) return null;
  let c = canvas;
  const long = Math.max(c.width, c.height);
  if (long > MAX_SIDE) {
    const k = MAX_SIDE / long;
    c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(canvas.width * k));
    c.height = Math.max(1, Math.round(canvas.height * k));
    c.getContext("2d").drawImage(canvas, 0, 0, c.width, c.height);
  }
  const file = await encode(c);
  if (!file) return null;
  const key = `${file.type}:${file.data.length}:${hashOf(file.data)}`;
  if (!store.files.has(key)) {
    store.files.set(key, file);
    store.bytes += file.data.length;
  }
  return { file: store.files.get(key), key };
}

// The picture as a file: PNG, or JPEG for a large picture with no
// see-through parts (a photo).
async function encode(canvas) {
  const big = canvas.width * canvas.height > 250000;
  const type = big && opaque(canvas) ? "jpg" : "png";
  const blob = await new Promise((resolve) =>
    canvas.toBlob(resolve, type === "jpg" ? "image/jpeg" : "image/png", 0.9));
  return blob ? { type, data: new Uint8Array(await blob.arrayBuffer()) } : null;
}

// A quick fingerprint of a file's bytes (FNV-1a).
function hashOf(data) {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) h = Math.imul(h ^ data[i], 0x01000193);
  return (h >>> 0).toString(16);
}

// An object pdf.js sends from its worker once it has decoded it.
function objectOf(page, id) {
  const objs = id.startsWith("g_") ? page.commonObjs : page.objs;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 5000);
    try {
      objs.get(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

// A canvas the size the picture needs, at most DPI at its size on the page.
function canvasFor(img, w, h) {
  const scale = Math.min(1, (DPI / 72) * Math.max(w / img.width, h / img.height), MAX_SIDE / Math.max(img.width, img.height));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(img.width * scale));
  c.height = Math.max(1, Math.round(img.height * scale));
  return c;
}

function imageCanvas(img, w, h) {
  if (!img.width || !img.height) return null;
  const c = canvasFor(img, w, h);
  const ctx = c.getContext("2d");
  ctx.drawImage(img.bitmap || pixelsOf(img), 0, 0, c.width, c.height);
  return c;
}

// A stencil: painted in the fill colour wherever the mask says.
function maskCanvas(img, fill, w, h) {
  if (!img || !img.width || !img.height) return null;
  const c = canvasFor(img, w, h);
  const ctx = c.getContext("2d");
  ctx.drawImage(img.bitmap || maskPixelsOf(img), 0, 0, c.width, c.height);
  ctx.globalCompositeOperation = "source-in";
  const [r, g, b] = fill || [0, 0, 0];
  ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
  ctx.fillRect(0, 0, c.width, c.height);
  return c;
}

// pdf.js's decoded pixels, on a canvas of their own size.
function pixelsOf(img) {
  const { width, height, kind, data } = img;
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  const ctx = c.getContext("2d");
  const out = ctx.createImageData(width, height);
  const px = out.data;
  if (kind === RGBA_32BPP) px.set(data.subarray(0, px.length));
  else if (kind === RGB_24BPP) {
    for (let i = 0, j = 0; j < px.length; i += 3, j += 4) {
      px[j] = data[i];
      px[j + 1] = data[i + 1];
      px[j + 2] = data[i + 2];
      px[j + 3] = 255;
    }
  } else if (kind === GRAYSCALE_1BPP) {
    // One bit a pixel, rows padded to whole bytes: 1 is white.
    const rowBytes = (width + 7) >> 3;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const on = data[y * rowBytes + (x >> 3)] & (128 >> (x & 7));
        const j = 4 * (y * width + x);
        px[j] = px[j + 1] = px[j + 2] = on ? 255 : 0;
        px[j + 3] = 255;
      }
    }
  }
  ctx.putImageData(out, 0, 0);
  return c;
}

// A mask's bits, as opaque (painted, bit 0) and clear (bit 1) pixels.
function maskPixelsOf(img) {
  const { width, height, data } = img;
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  const ctx = c.getContext("2d");
  const out = ctx.createImageData(width, height);
  const px = out.data;
  const rowBytes = (width + 7) >> 3;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!(data[y * rowBytes + (x >> 3)] & (128 >> (x & 7)))) px[4 * (y * width + x) + 3] = 255;
    }
  }
  ctx.putImageData(out, 0, 0);
  return c;
}

// No see-through pixels (checked on a sample of them).
function opaque(canvas) {
  const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
  const step = 4 * Math.max(1, Math.floor(data.length / 4 / 20000));
  for (let i = 3; i < data.length; i += step) if (data[i] < 255) return false;
  return true;
}
