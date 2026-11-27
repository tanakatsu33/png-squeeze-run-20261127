import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
  crcTable[n] = c >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < out.length - 4; i++) crc = crcTable[(crc ^ out[i]) & 255] ^ (crc >>> 8);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, out.length - 4);
  return out;
}
function paeth(a, b, c) {
  const p = a + b - c;
  const x = Math.abs(p - a), y = Math.abs(p - b), z = Math.abs(p - c);
  return x <= y && x <= z ? a : y <= z ? b : c;
}
function decode(png) {
  if (!png.subarray(0, 8).equals(signature)) throw new Error('PNG signature');
  let width = 0, height = 0, channels = 0, key;
  const parts = [];
  for (let at = 8; at < png.length;) {
    const len = png.readUInt32BE(at), type = png.toString('ascii', at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      channels = data[9] === 6 ? 4 : data[9] === 2 ? 3 : 0;
      if (!channels || data[8] !== 8 || data[10] || data[11] || data[12]) throw new Error('Unsupported PNG');
    } else if (type === 'IDAT') parts.push(data);
    else if (type === 'tRNS') key = [data.readUInt16BE(0), data.readUInt16BE(2), data.readUInt16BE(4)];
    at += len + 12;
  }
  const stride = width * channels, packed = inflateSync(Buffer.concat(parts));
  if (packed.length !== (stride + 1) * height) throw new Error('PNG row length');
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = packed[y * (stride + 1)];
    if (f > 4) throw new Error('PNG filter');
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x;
      const a = x >= channels ? raw[at - channels] : 0;
      const b = y ? raw[at - stride] : 0;
      const c = y && x >= channels ? raw[at - stride - channels] : 0;
      const p = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >>> 1 : paeth(a, b, c);
      raw[at] = (packed[y * (stride + 1) + x + 1] + p) & 255;
    }
  }
  if (channels === 4) return { width, height, rgba: raw };
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
    rgba[j] = raw[i]; rgba[j + 1] = raw[i + 1]; rgba[j + 2] = raw[i + 2];
    rgba[j + 3] = key && raw[i] === key[0] && raw[i + 1] === key[1] && raw[i + 2] === key[2] ? 0 : 255;
  }
  return { width, height, rgba };
}
function analyse(rgba) {
  const colours = new Map();
  let opaque = true, binary = true, grey = true, transparent = -1, single = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    const colour = rgba.readUInt32BE(i);
    colours.set(colour, (colours.get(colour) || 0) + 1);
    if (r !== g || r !== b) grey = false;
    if (a !== 255) opaque = false;
    if (a !== 0 && a !== 255) binary = false;
    if (a === 0) {
      const rgb = colour >>> 8;
      if (transparent === -1) transparent = rgb;
      else if (transparent !== rgb) single = false;
    }
  }
  const keySafe = binary && single && transparent !== -1 && !colours.has(transparent * 256 + 255);
  return { colours, opaque, binary, grey, transparent, keySafe };
}
function candidates(rgba, a) {
  const list = [{ type: 6, bpp: 4, raw: rgba }];
  if (a.grey || a.opaque || a.keySafe) {
    const type = a.grey ? (a.opaque || a.keySafe ? 0 : 4) : 2;
    const bpp = type === 0 ? 1 : type === 4 ? 2 : 3;
    const raw = Buffer.alloc(rgba.length / 4 * bpp);
    for (let i = 0, j = 0; i < rgba.length; i += 4) {
      raw[j++] = rgba[i];
      if (type === 4) raw[j++] = rgba[i + 3];
      if (type === 2) { raw[j++] = rgba[i + 1]; raw[j++] = rgba[i + 2]; }
    }
    let trns;
    if (!a.opaque && a.keySafe) {
      trns = Buffer.alloc(type === 0 ? 2 : 6);
      if (type === 0) trns.writeUInt16BE(a.transparent & 255, 0);
      else {
        trns.writeUInt16BE(a.transparent >>> 16, 0);
        trns.writeUInt16BE((a.transparent >>> 8) & 255, 2);
        trns.writeUInt16BE(a.transparent & 255, 4);
      }
    }
    list.push({ type, bpp, raw, trns });
  }
  if (a.colours.size <= 256) {
    const first = [...a.colours.keys()];
    const luminance = c => 299 * (c >>> 24) + 587 * ((c >>> 16) & 255) + 114 * ((c >>> 8) & 255);
    const orders = [first, [...first].sort((x, y) => a.colours.get(y) - a.colours.get(x)), [...first].sort((x, y) => luminance(x) - luminance(y) || x - y)];
    for (const order of orders) {
      const indices = new Map(order.map((c, i) => [c, i]));
      const plte = Buffer.alloc(order.length * 3), alpha = Buffer.alloc(order.length, 255);
      let last = -1;
      order.forEach((c, i) => {
        plte[i * 3] = c >>> 24; plte[i * 3 + 1] = (c >>> 16) & 255; plte[i * 3 + 2] = (c >>> 8) & 255;
        alpha[i] = c & 255;
        if (alpha[i] !== 255) last = i;
      });
      const raw = Buffer.alloc(rgba.length / 4);
      for (let i = 0; i < raw.length; i++) raw[i] = indices.get(rgba.readUInt32BE(i * 4));
      list.push({ type: 3, bpp: 1, raw, plte, trns: last < 0 ? undefined : alpha.subarray(0, last + 1) });
    }
  }
  return list;
}
// Compute all residuals once per row; both adaptive selectors reuse them.
function filteredStreams(candidate, width, height) {
  const { raw, bpp } = candidate, stride = width * bpp;
  const streams = Array.from({ length: 6 }, () => Buffer.alloc((stride + 1) * height));
  const rows = Array.from({ length: 5 }, () => Buffer.alloc(stride));
  const hist = new Uint32Array(256);
  const nlogn = new Float64Array(stride + 1);
  for (let i = 1; i <= stride; i++) nlogn[i] = i * Math.log2(i);
  for (let y = 0; y < height; y++) {
    const offset = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[offset + x], a = x >= bpp ? raw[offset + x - bpp] : 0;
      const b = y ? raw[offset + x - stride] : 0, c = y && x >= bpp ? raw[offset + x - stride - bpp] : 0;
      rows[0][x] = v; rows[1][x] = (v - a) & 255; rows[2][x] = (v - b) & 255;
      rows[3][x] = (v - ((a + b) >>> 1)) & 255; rows[4][x] = (v - paeth(a, b, c)) & 255;
    }
    let sadBest = Infinity, entropyBest = Infinity, sadFilter = 0, entropyFilter = 0;
    for (let f = 0; f < 5; f++) {
      hist.fill(0);
      let sad = 0;
      for (let x = 0; x < stride; x++) {
        const v = rows[f][x]; sad += Math.min(v, 256 - v); hist[v]++;
      }
      let entropy = 0;
      for (let v = 0; v < 256; v++) entropy -= nlogn[hist[v]];
      if (sad < sadBest) { sadBest = sad; sadFilter = f; }
      if (entropy < entropyBest) { entropyBest = entropy; entropyFilter = f; }
    }
    const choices = [0, 4, sadFilter, entropyFilter, 1, 2];
    for (let s = 0; s < choices.length; s++) {
      const at = y * (stride + 1); streams[s][at] = choices[s]; rows[choices[s]].copy(streams[s], at + 1);
    }
  }
  return streams;
}
function encode(image) {
  const { width, height, rgba } = image;
  const options = candidates(rgba, analyse(rgba));
  let best, finalists = [];
  const extras = [];
  const narrowest = Math.min(...options.map(candidate => candidate.bpp));
  function consider(candidate, stream, memLevel, strategy) {
    const compressed = deflateSync(stream, { level: 9, memLevel, strategy });
    const overhead = 57 + (candidate.plte ? candidate.plte.length + 12 : 0) + (candidate.trns ? candidate.trns.length + 12 : 0);
    const size = compressed.length + overhead;
    if (!best || size < best.size) best = { candidate, compressed, size };
    return size;
  }
  for (const candidate of options) {
    const streams = filteredStreams(candidate, width, height);
    const unique = [];
    for (let i = 0; i < streams.length; i++) {
      const stream = streams[i];
      if (unique.some(previous => previous.equals(stream))) continue;
      unique.push(stream);
      if (i >= 4) {
        if (candidate.bpp === narrowest) extras.push({ candidate, stream });
        continue;
      }
      const size = consider(candidate, stream, 9, constants.Z_DEFAULT_STRATEGY);
      finalists.push({ candidate, stream, size });
      finalists.sort((a, b) => a.size - b.size);
      if (finalists.length > 3) finalists.pop();
    }
  }
  for (const { candidate, stream } of finalists) {
    consider(candidate, stream, 8, constants.Z_DEFAULT_STRATEGY);
    consider(candidate, stream, 9, constants.Z_FILTERED);
    consider(candidate, stream, 8, constants.Z_FILTERED);
  }
  // Extra fixed filters are additive: preserve every original finalist trial.
  for (const { candidate, stream } of extras) {
    consider(candidate, stream, 9, constants.Z_DEFAULT_STRATEGY);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = best.candidate.type;
  const chunks = [signature, chunk('IHDR', header)];
  if (best.candidate.plte) chunks.push(chunk('PLTE', best.candidate.plte));
  if (best.candidate.trns) chunks.push(chunk('tRNS', best.candidate.trns));
  chunks.push(chunk('IDAT', best.compressed), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}
const input = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const output = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(input).sort()) {
  const result = encode(decode(readFileSync(join(input, id, 'image.png'))));
  mkdirSync(join(output, id), { recursive: true });
  writeFileSync(join(output, id, 'image.png'), result);
  console.log(`${id}: ${result.length} bytes`);
}
