// pngsqueeze2: rewrite each screenshot as the smallest exact PNG this encoder can find.
//
// Node 22, standard library only. Deterministic by construction: no clock, no randomness, no environment beyond the
// two directory variables, and every choice between equal sizes goes to the candidate tried first.
//
// Pipeline per image:
//   1. decode the input PNG to RGBA;
//   2. learn its colours in one pass (palette-sized?, grey?, opaque?, binary alpha with one safe colour key?);
//   3. build every colour form that holds the image exactly;
//   4. filter each form several ways (none, Paeth, per-row min-sum, per-row min-entropy, and - for non-palette
//      forms only - a brute-force pass that trial-compresses each row);
//   5. deflate each distinct stream at level 9 / memLevel 9, retry the two smallest at memLevel 8 and Z_FILTERED;
//   6. write the smallest as IHDR [PLTE] [tRNS] IDAT IEND.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---------------------------------------------------------------------------------------------------------------
// PNG chunks
// ---------------------------------------------------------------------------------------------------------------
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  out.set(data, 8);
  let c = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) c = CRC_TABLE[(c ^ out[i]) & 255] ^ (c >>> 8);
  out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length);
  return out;
}

/** Bytes a form adds around its IDAT payload: signature, IHDR, IDAT and IEND framing, PLTE and tRNS. */
function overheadOf(form) {
  return 8 + 25 + 12 + 12 + (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Row filters
// ---------------------------------------------------------------------------------------------------------------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Filter the row of `src` at `cur` (previous row at `prev`, or -1 for the first row) into out[o .. o+stride). */
function filterRow(type, src, cur, prev, stride, bpp, out, o) {
  switch (type) {
    case 0:
      for (let i = 0; i < stride; i++) out[o + i] = src[cur + i];
      break;
    case 1:
      for (let i = 0; i < stride; i++) out[o + i] = src[cur + i] - (i >= bpp ? src[cur + i - bpp] : 0);
      break;
    case 2:
      for (let i = 0; i < stride; i++) out[o + i] = src[cur + i] - (prev >= 0 ? src[prev + i] : 0);
      break;
    case 3:
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? src[cur + i - bpp] : 0;
        const b = prev >= 0 ? src[prev + i] : 0;
        out[o + i] = src[cur + i] - ((a + b) >>> 1);
      }
      break;
    default:
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? src[cur + i - bpp] : 0;
        const b = prev >= 0 ? src[prev + i] : 0;
        const c = prev >= 0 && i >= bpp ? src[prev + i - bpp] : 0;
        out[o + i] = src[cur + i] - paeth(a, b, c);
      }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Decoding the input (bit depth 8, non-interlaced, any of the five colour types) to RGBA
// ---------------------------------------------------------------------------------------------------------------
function decodePng(png) {
  if (!png.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG');
  let width = 0, height = 0, ct = -1, plte = null, trns = null;
  const idat = [];
  for (let at = 8; at + 8 <= png.length;) {
    const len = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      ct = data[9];
      if (data[8] !== 8 || data[12] !== 0 || !(ct in CHANNELS)) throw new Error('unsupported PNG format');
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const bpp = CHANNELS[ct];
  const stride = width * bpp;
  const packed = inflateSync(Buffer.concat(idat));
  if (packed.length < (stride + 1) * height) throw new Error('short image data');

  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = packed[y * (stride + 1)];
    if (f > 4) throw new Error('bad filter type');
    const src = y * (stride + 1) + 1, cur = y * stride, prev = cur - stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? raw[cur + i - bpp] : 0;
      const b = y > 0 ? raw[prev + i] : 0;
      let p = 0;
      if (f === 1) p = a;
      else if (f === 2) p = b;
      else if (f === 3) p = (a + b) >>> 1;
      else if (f === 4) p = paeth(a, b, y > 0 && i >= bpp ? raw[prev + i - bpp] : 0);
      raw[cur + i] = (packed[src + i] + p) & 255;
    }
  }
  if (ct === 6) return { width, height, rgba: raw };

  const n = width * height;
  const rgba = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    let r, g, b, a = 255;
    if (ct === 0) {
      r = g = b = raw[i];
      if (trns && trns.length >= 2 && trns.readUInt16BE(0) === r) a = 0;
    } else if (ct === 4) {
      r = g = b = raw[i * 2];
      a = raw[i * 2 + 1];
    } else if (ct === 2) {
      r = raw[i * 3]; g = raw[i * 3 + 1]; b = raw[i * 3 + 2];
      if (trns && trns.length >= 6 && trns.readUInt16BE(0) === r && trns.readUInt16BE(2) === g && trns.readUInt16BE(4) === b) a = 0;
    } else {
      const k = raw[i];
      r = plte[k * 3]; g = plte[k * 3 + 1]; b = plte[k * 3 + 2];
      if (trns && k < trns.length) a = trns[k];
    }
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = a;
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------------------------------------------
// Learning the image in one pass
// ---------------------------------------------------------------------------------------------------------------
/** One 32-bit word per pixel, for use as a Map key only. A Uint32Array view needs a 4-aligned offset, so a
 *  misaligned buffer is copied first rather than letting the constructor throw. */
function wordsOf(rgba) {
  const src = rgba.byteOffset % 4 === 0 ? rgba : Buffer.from(rgba);
  return new Uint32Array(src.buffer, src.byteOffset, src.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const words = wordsOf(rgba);
  // Distinct RGBA words (alpha included, so transparent pixels keep their own colour), up to 256 of them.
  const slot = new Map();
  const counts = [], first = [];
  let many = false, opaque = true, binary = true, grey = true;
  let keyRgb = -1, keyUnique = true; // the one RGB shared by every fully transparent pixel, if there is one
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (r !== g || g !== b) grey = false; // transparent pixels count too: their colour must survive
    if (a !== 255) {
      opaque = false;
      if (a !== 0) binary = false;
      else if (keyUnique) {
        const rgb = (r << 16) | (g << 8) | b;
        if (keyRgb === -1) keyRgb = rgb;
        else if (keyRgb !== rgb) keyUnique = false;
      }
    }
    if (!many) {
      const w = words[i];
      const s = slot.get(w);
      if (s !== undefined) counts[s]++;
      else if (slot.size === 256) many = true; // a 257th colour: no palette can hold the image
      else { slot.set(w, counts.length); counts.push(1); first.push(i); }
    }
  }
  // A tRNS colour key is exact only if every non-opaque pixel is that one RGB at alpha 0 and no opaque pixel
  // shares that RGB (a decoder would turn it transparent).
  let keySafe = !opaque && binary && keyUnique && keyRgb !== -1;
  if (keySafe) {
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] === 255 && ((rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2]) === keyRgb) { keySafe = false; break; }
    }
  }
  // Channel values are read back as bytes from each colour's first pixel, so host byte order never matters.
  const colours = many ? null : counts.map((count, s) => {
    const d = first[s] * 4;
    return { word: words[first[s]], r: rgba[d], g: rgba[d + 1], b: rgba[d + 2], a: rgba[d + 3], count, first: first[s] };
  });
  return { colours, opaque, binary, grey, keySafe, keyRgb };
}

// ---------------------------------------------------------------------------------------------------------------
// Colour forms that hold the image exactly
// ---------------------------------------------------------------------------------------------------------------
// Exactness rules every form below obeys:
//  - palette entries are whole RGBA words, so a transparent pixel keeps its hidden RGB as its own entry;
//  - tRNS lists alphas for the leading non-opaque entries only; entries past its end decode as alpha 255,
//    which is exactly why the opaque entries are sorted after the non-opaque ones;
//  - grey forms are offered only when every pixel, transparent ones included, has r = g = b;
//  - a colour key is offered only when analyse() proved it safe (binary alpha, one hidden RGB, no opaque twin).
function paletteForm(rgba, colours, name, compare) {
  // Non-opaque entries first so tRNS can stop at the last of them; ties fall back to first appearance.
  const entries = [...colours].sort((x, y) => ((x.a === 255) - (y.a === 255)) || compare(x, y) || x.first - y.first);
  const index = new Map();
  const plte = Buffer.alloc(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    index.set(c.word, i);
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent ? Buffer.from(entries.slice(0, transparent).map((c) => c.a)) : null;
  const n = rgba.length >>> 2;
  const words = wordsOf(rgba);
  const samples = Buffer.alloc(n);
  for (let i = 0; i < n; i++) samples[i] = index.get(words[i]);
  return { name, type: 3, bpp: 1, samples, plte, trns };
}

function channelForm(rgba, type, trns, name) {
  if (type === 6) return { name, type, bpp: 4, samples: rgba, plte: null, trns: null };
  const n = rgba.length >>> 2;
  const bpp = CHANNELS[type];
  const samples = Buffer.alloc(n * bpp);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += bpp) {
    samples[s] = rgba[d];
    if (type === 4) samples[s + 1] = rgba[d + 3];
    else if (type === 2) { samples[s + 1] = rgba[d + 1]; samples[s + 2] = rgba[d + 2]; }
  }
  return { name, type, bpp, samples, plte: null, trns };
}

function formsOf(rgba, info) {
  const { colours, opaque, grey, keySafe, keyRgb } = info;
  const forms = [];
  if (colours) {
    const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
    forms.push(paletteForm(rgba, colours, 'palette/frequency', (x, y) => y.count - x.count));
    forms.push(paletteForm(rgba, colours, 'palette/first', (x, y) => x.first - y.first));
    forms.push(paletteForm(rgba, colours, 'palette/luminance', (x, y) => lum(x) - lum(y) || x.a - y.a));
    // A colour image that fits a palette carries a third (or a quarter) of the samples there; RGB/RGBA cannot win.
    if (!grey) return forms;
  }
  const r = keyRgb >>> 16, g = (keyRgb >>> 8) & 255, b = keyRgb & 255;
  if (grey) {
    if (opaque) forms.push(channelForm(rgba, 0, null, 'grey'));
    else {
      if (keySafe) forms.push(channelForm(rgba, 0, Buffer.from([0, b]), 'grey+key'));
      forms.push(channelForm(rgba, 4, null, 'grey+alpha'));
    }
  } else if (opaque) forms.push(channelForm(rgba, 2, null, 'rgb'));
  else {
    if (keySafe) forms.push(channelForm(rgba, 2, Buffer.from([0, r, 0, g, 0, b]), 'rgb+key'));
    forms.push(channelForm(rgba, 6, null, 'rgba'));
  }
  return forms;
}

// ---------------------------------------------------------------------------------------------------------------
// Filterings
// ---------------------------------------------------------------------------------------------------------------
const NLOGN = new Float64Array(8193);
for (let i = 1; i < NLOGN.length; i++) NLOGN[i] = i * Math.log2(i);
const nlogn = (c) => (c < NLOGN.length ? NLOGN[c] : c * Math.log2(c));

/** The none, Paeth, per-row min-sum and per-row min-entropy streams, built in one pass over the rows. */
function heuristicStreams(form, width, height) {
  const { samples, bpp } = form;
  const stride = width * bpp;
  const size = (stride + 1) * height;
  const streams = [['none', Buffer.alloc(size)], ['paeth', Buffer.alloc(size)], ['minsum', Buffer.alloc(size)], ['entropy', Buffer.alloc(size)]];
  const trial = Buffer.alloc(5 * stride);
  const hist = new Uint32Array(256);
  for (let y = 0; y < height; y++) {
    const cur = y * stride, prev = y ? cur - stride : -1;
    let bestSum = Infinity, sumType = 0, bestEnt = Infinity, entType = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, samples, cur, prev, stride, bpp, trial, t * stride);
      hist.fill(0);
      let sum = 0;
      for (let i = t * stride, e = i + stride; i < e; i++) {
        const v = trial[i];
        sum += v < 128 ? v : 256 - v;
        hist[v]++;
      }
      // Row entropy in bits is N log N - sum(c log c); N is the same for every filter, so minimise -sum(c log c).
      let ent = 0;
      for (let v = 0; v < 256; v++) if (hist[v]) ent -= nlogn(hist[v]);
      if (sum < bestSum) { bestSum = sum; sumType = t; }
      if (ent < bestEnt) { bestEnt = ent; entType = t; }
    }
    const at = y * (stride + 1);
    const picks = [0, 4, sumType, entType];
    for (let s = 0; s < 4; s++) {
      streams[s][1][at] = picks[s];
      trial.copy(streams[s][1], at + 1, picks[s] * stride, (picks[s] + 1) * stride);
    }
  }
  return streams;
}

// Brute force: for each row, the filter whose bytes deflate smallest with the previous 32 KiB of the stream chosen
// so far as a preset dictionary. Each trial pays for hashing that dictionary however short the row, so it is costly
// on narrow rows - and on palette forms it never beats their unfiltered stream on screenshots (a palette index is a
// label, not a quantity, so differences between neighbours carry no signal). It runs only on non-palette forms.
// Cost bound: at most two non-palette forms exist per image (a keyed form and its unkeyed twin), each costing a
// fixed 5 trials x height rows regardless of content, so the worst case is set by image size, not by what is drawn.
// Dropping the trial level to 6 saved ~1.5 s over the practice set but cost ~220 points; level 9 stays.
const BRUTE_WINDOW = 32768;
const BRUTE_LEVEL = 9;
const wantsBrute = (form) => form.type !== 3;

function bruteStream(form, width, height) {
  const { samples, bpp } = form;
  const stride = width * bpp;
  const out = Buffer.alloc((stride + 1) * height);
  const trials = Array.from({ length: 5 }, (_, t) => { const row = Buffer.alloc(stride + 1); row[0] = t; return row; });
  for (let y = 0; y < height; y++) {
    const cur = y * stride, prev = y ? cur - stride : -1;
    const at = y * (stride + 1);
    const opts = { level: BRUTE_LEVEL, memLevel: 9 };
    if (at > 0) opts.dictionary = out.subarray(Math.max(0, at - BRUTE_WINDOW), at);
    let best = Infinity, bestType = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, samples, cur, prev, stride, bpp, trials[t], 1);
      const size = deflateSync(trials[t], opts).length;
      if (size < best) { best = size; bestType = t; }
    }
    trials[bestType].copy(out, at);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Encoding one image
// ---------------------------------------------------------------------------------------------------------------
const RETRIES = [
  ['m8', { level: 9, memLevel: 8 }],
  ['m9/filtered', { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }],
  ['m8/filtered', { level: 9, memLevel: 8, strategy: constants.Z_FILTERED }],
];

function encode(image) {
  const { width, height, rgba } = image;
  const info = analyse(rgba);

  // Every distinct (form, stream) at level 9 / memLevel 9, in a fixed trial order.
  const candidates = [];
  for (const form of formsOf(rgba, info)) {
    const streams = heuristicStreams(form, width, height);
    if (wantsBrute(form)) streams.push(['brute', bruteStream(form, width, height)]);
    const seen = [];
    for (const [filtering, data] of streams) {
      if (seen.some((s) => s.equals(data))) continue; // identical bytes deflate identically
      seen.push(data);
      const z = deflateSync(data, { level: 9, memLevel: 9 });
      candidates.push({ form, filtering, data, z, size: z.length + overheadOf(form), how: 'm9' });
    }
  }

  // Smallest wins; a strict '<' over the fixed order keeps ties stable. Then retry the two smallest.
  let best = candidates[0];
  for (const c of candidates) if (c.size < best.size) best = c;
  const order = candidates.map((c, i) => i).sort((i, j) => candidates[i].size - candidates[j].size || i - j);
  for (const i of order.slice(0, 2)) {
    const f = candidates[i];
    for (const [how, opts] of RETRIES) {
      const z = deflateSync(f.data, opts);
      const size = z.length + overheadOf(f.form);
      if (size < best.size) best = { ...f, z, size, how };
    }
  }

  const ihdr = Buffer.alloc(13); // compression, filter method and interlace bytes stay 0
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = best.form.type;
  const parts = [SIGNATURE, chunk('IHDR', ihdr)];
  if (best.form.plte) parts.push(chunk('PLTE', best.form.plte));
  if (best.form.trns) parts.push(chunk('tRNS', best.form.trns));
  parts.push(chunk('IDAT', best.z), chunk('IEND', Buffer.alloc(0)));
  return { png: Buffer.concat(parts), best };
}

// ---------------------------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------------------------
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(INPUT).filter((d) => /^i\d{3}$/.test(d)).sort()) {
  const { png, best } = encode(decodePng(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), png);
  console.log(`${id}: ${png.length} bytes (${best.form.name}, ${best.filtering}, ${best.how})`);
}
