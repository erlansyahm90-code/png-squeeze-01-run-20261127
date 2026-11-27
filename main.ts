// png-squeeze-01 entry: rewrite each screenshot PNG losslessly, as small as possible.
//
// Pipeline per image: decode to RGBA, analyse (opacity / greyness / colour count), build the candidate
// forms (palette orders, grey / RGB / grey+alpha / RGBA, tRNS keying), screen each form x filter choice
// with zlib level 6, then write the winner with the strongest deflate available here: zlib level 9, or
// this file's own optimal-parse deflate (iterated cost model, per-block Huffman tables chosen over
// several block splits) — whichever of the valid streams is smallest; the runner-up screen candidate
// also gets a level-9 shot. Every choice is a function of the input bytes only (no clock, no
// environment), so two runs write byte-identical files.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- PNG basics

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode a PNG of the contest's accepted shapes to { width, height, rgba }. Throws on anything else. */
function decodePng(bytes) {
  const fail = (why) => {
    throw new Error('decode: ' + why);
  };
  if (bytes.length < 8) fail('short');
  for (let i = 0; i < 8; i++) if (bytes[i] !== [137, 80, 78, 71, 13, 10, 26, 10][i]) fail('signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let plte = null;
  let trns = null;
  const idat = [];
  let sawEnd = false;
  while (at < bytes.length) {
    if (at + 8 > bytes.length) fail('chunk header');
    const len = ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const dataAt = at + 8;
    if (dataAt + len + 4 > bytes.length) fail('chunk overruns file');
    if (crc32(bytes, at + 4, dataAt + len) !== ((bytes[dataAt + len] << 24) | (bytes[dataAt + len + 1] << 16) | (bytes[dataAt + len + 2] << 8) | bytes[dataAt + len + 3]) >>> 0) fail('crc of ' + type);
    const data = bytes.subarray(dataAt, dataAt + len);
    if (type === 'IHDR') {
      width = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
      height = ((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) >>> 0;
      if (data[8] !== 8) fail('bit depth');
      colourType = data[9];
      if (!(colourType in CHANNELS)) fail('colour type');
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) fail('compression/filter/interlace');
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') {
      sawEnd = true;
      break;
    } else fail('chunk ' + type);
    at = dataAt + len + 4;
  }
  if (!sawEnd || width === 0) fail('no IEND');
  let rawLen = 0;
  for (const d of idat) rawLen += d.length;
  const zdata = new Uint8Array(rawLen);
  {
    let o = 0;
    for (const d of idat) {
      zdata.set(d, o);
      o += d.length;
    }
  }
  const raw = inflateSync(zdata);
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  if (raw.length !== height * (stride + 1)) fail('inflated size');
  // Unfilter into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1);
    const f = raw[rowAt];
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const v = raw[rowAt + 1 + x];
      const left = x >= ch ? cur[x - ch] : 0;
      const up = prev ? prev[x] : 0;
      const upLeft = prev && x >= ch ? prev[x - ch] : 0;
      let out;
      if (f === 0) out = v;
      else if (f === 1) out = v + left;
      else if (f === 2) out = v + up;
      else if (f === 3) out = v + ((left + up) >> 1);
      else if (f === 4) out = v + paeth(left, up, upLeft);
      else fail('filter ' + f);
      cur[x] = out & 0xff;
    }
  }
  // Expand to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns && trns.length === 6 ? [((trns[0] << 8) | trns[1]) & 0xff, ((trns[2] << 8) | trns[3]) & 0xff, ((trns[4] << 8) | trns[5]) & 0xff] : null;
    for (let s = 0, d = 0; s < samples.length; s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = key && samples[s] === key[0] && samples[s + 1] === key[1] && samples[s + 2] === key[2] ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns && trns.length === 2 ? ((trns[0] << 8) | trns[1]) & 0xff : -1;
    for (let s = 0, d = 0; s < samples.length; s++, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s] === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let s = 0, d = 0; s < samples.length; s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Palette.
    if (!plte) fail('palette missing');
    for (let s = 0, d = 0; s < samples.length; s++, d += 4) {
      const i = samples[s] * 3;
      rgba[d] = plte[i];
      rgba[d + 1] = plte[i + 1];
      rgba[d + 2] = plte[i + 2];
      rgba[d + 3] = trns && samples[s] < trns.length ? trns[samples[s]] : 255;
    }
  }
  return { width, height, rgba };
}

/** A PNG file holding the given chunks ([type, data] pairs), each with length and CRC. */
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  const view = new DataView(out.buffer);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- filters

/** Filter one row of samples with filter `type` (0..4); prev may be null. Writes into out (length = row length). */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

/** Sum of the filtered bytes read as signed values' magnitudes (the PNG spec's minimum-sum heuristic cost). */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Entropy-style cost: sum over byte values of count * log2(count) — lower means more skewed (cheaper). */
function entropyCost(row, counts, stamp) {
  let distinct = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    if (counts[v] !== stamp) {
      counts[v] = stamp;
      distinct++;
    }
  }
  // Cheap proxy: reward rows dominated by few values, especially zero.
  let zeros = 0;
  for (let i = 0; i < row.length; i++) if (row[i] === 0) zeros++;
  return distinct * 4096 - zeros;
}

/**
 * The filtered stream of `samples` (height rows of width*bpp) under `choice`: a fixed filter number,
 * 'minsum', 'pairs' or 'entropy' (per-row heuristic choice). Written into raw when given.
 */
function filteredSamples(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  const size = height * (stride + 1);
  if (!raw || raw.length !== size) raw = new Uint8Array(size);
  const trial = new Uint8Array(stride);
  const pairSeen = new Uint32Array(65536);
  const entSeen = new Int32Array(256);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    let bestRow = null;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial);
      else if (choice === 'entropy') cost = entropyCost(trial, entSeen, ++stamp);
      else {
        // 'pairs': fewest distinct neighbouring byte pairs.
        let n = 0;
        stamp++;
        for (let i = 1; i < stride; i++) {
          const pair = (trial[i - 1] << 8) | trial[i];
          if (pairSeen[pair] !== stamp) {
            pairSeen[pair] = stamp;
            n++;
          }
        }
        cost = n;
      }
      if (cost < best) {
        best = cost;
        type = t;
        bestRow = trial.slice();
      }
    }
    raw[at] = type;
    raw.set(bestRow, at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------- analysis and forms

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, rgba.length >>> 2);
}

/** { opaque, grey, colours|null }: colours (when at most 256) as { rgba:[r,g,b,a], word, count, first }. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    const firstAt = new Map();
    for (let i = 0; i < n; i++) if (!firstAt.has(u32[i])) firstAt.set(u32[i], i);
    for (const [c, count] of counts) {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      colours.push({ rgba: [b[0], b[1], b[2], b[3]], word: c, count, first: firstAt.get(c) });
    }
  }
  return { opaque, grey, colours };
}

/** The single fully-transparent value usable as a tRNS key, or null (see the scale compressor's rule). */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** Palette entries ordered with the transparent ones first (so tRNS stays short), then by `order`. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

/** Candidate forms: { colourType, bpp, samples, plte, trns, filters } — filters are the screen choices. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters: [0, 'minsum', 'pairs', 'entropy'],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'entropy'] });
  return forms;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length) + 57; // + IHDR/IDAT/IEND overhead and signature

// ---------------------------------------------------------------- deflate: zlib

const ZLIB_SCREEN = { level: 6, memLevel: 8 };
function zlibOf(data, opts) {
  const z = deflateSync(data, opts);
  return new Uint8Array(z.buffer, z.byteOffset, z.length);
}

// ---------------------------------------------------------------- deflate: optimal parse (own)

// Length codes 257..285: base lengths and extra bits (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Map a match length (3..258) to its length-code index (0..28 for codes 257..285).
const LEN_CODE = new Int16Array(259);
const LEN_CODE_EXTRA_BITS = new Int16Array(259);
{
  for (let i = 0; i < 29; i++) {
    const lo = LEN_BASE[i];
    const hi = i === 28 ? 258 : LEN_BASE[i] + (1 << LEN_EXTRA[i]) - 1;
    for (let l = lo; l <= Math.min(hi, 258); l++) {
      LEN_CODE[l] = i;
      LEN_CODE_EXTRA_BITS[l] = LEN_EXTRA[i];
    }
  }
}
const DIST_CODE = new Int16Array(32769);
const DIST_CODE_EXTRA_BITS = new Int16Array(32769);
{
  for (let i = 0; i < 30; i++) {
    const lo = DIST_BASE[i];
    const hi = DIST_BASE[i] + (1 << DIST_EXTRA[i]) - 1;
    for (let d = lo; d <= Math.min(hi, 32768); d++) {
      DIST_CODE[d] = i;
      DIST_CODE_EXTRA_BITS[d] = DIST_EXTRA[i];
    }
  }
}

/** Fixed Huffman code lengths (RFC 1951). */
const FIXED_LIT_LEN = new Uint8Array(288);
const FIXED_DIST_LEN = new Uint8Array(30);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
for (let i = 0; i < 30; i++) FIXED_DIST_LEN[i] = 5;

/**
 * Optimal length-limited Huffman code lengths for `freq` (max 15 bits), by package-merge.
 * Returns a Uint8Array of lengths (0 for unused symbols). Guarantees a valid code when at
 * least two symbols are used; a single used symbol gets length 1.
 */
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  // Package-merge: work with items sorted by frequency.
  const sorted = used.slice().sort((a, b) => freq[a] - freq[b] || a - b);
  const m = sorted.length;
  // Each level holds a list of items; an item is either a symbol index or a package of two items
  // of the level below. We track counts: how many times each symbol appears in the chosen 2m-2 items.
  // Implementation with explicit node lists; sizes stay small (alphabet <= 288).
  let level = sorted.map((s) => ({ w: freq[s], syms: [s] }));
  const counts = new Int32Array(n);
  for (let d = 1; d < maxBits; d++) {
    // Package: pair consecutive items of the current level.
    const packaged = [];
    for (let i = 0; i + 1 < level.length; i += 2) {
      packaged.push({ w: level[i].w + level[i + 1].w, syms: level[i].syms.concat(level[i + 1].syms) });
    }
    // Merge packages with the original leaves, sorted by weight (stable: leaves before packages on ties).
    const merged = [];
    let a = 0;
    let b = 0;
    const leaves = sorted.map((s) => ({ w: freq[s], syms: [s] }));
    while (a < leaves.length || b < packaged.length) {
      if (b >= packaged.length || (a < leaves.length && leaves[a].w <= packaged[b].w)) merged.push(leaves[a++]);
      else merged.push(packaged[b++]);
    }
    level = merged;
  }
  const take = 2 * m - 2;
  for (let i = 0; i < Math.min(take, level.length); i++) {
    for (const s of level[i].syms) counts[s]++;
  }
  for (const s of used) lengths[s] = counts[s];
  return lengths;
}

/** Canonical codes from lengths: returns { codes: Uint32Array, lengths } with codes in bit-reversed-ready form. */
function canonicalCodes(lengths) {
  const maxBits = 15;
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return codes;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>= 1;
  }
  return r;
}

/** Bit writer (LSB-first) over a growable byte array. */
class BitWriter {
  constructor(capacity) {
    this.bytes = new Uint8Array(Math.max(1024, capacity));
    this.len = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  grow(need) {
    if (this.len + need <= this.bytes.length) return;
    const next = new Uint8Array(Math.max(this.bytes.length * 2, this.len + need));
    next.set(this.bytes.subarray(0, this.len));
    this.bytes = next;
  }
  bits(value, count) {
    // value's low `count` bits, already in stream order.
    this.bitBuf |= value << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.grow(1);
      this.bytes[this.len++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  huff(code, len) {
    this.bits(reverseBits(code, len), len);
  }
  align() {
    if (this.bitCnt > 0) this.bits(0, 8 - this.bitCnt);
  }
  bytes_(arr) {
    this.align();
    this.grow(arr.length);
    this.bytes.set(arr, this.len);
    this.len += arr.length;
  }
  finish() {
    this.align();
    return this.bytes.slice(0, this.len);
  }
}

/**
 * Find LZ77 matches at every position: fills bestLen (Uint16) and bestDist (Uint32).
 * Hash-chain search, at most maxChain candidates a position; positions inside a long match
 * are searched with a reduced chain (their exact best matters less to the parse).
 */
function findMatches(data, maxChain, head, prev, bestLen, bestDist, nearLen, nearDist) {
  const n = data.length;
  head.fill(-1);
  const HASH_BITS = 16;
  const hashOf = (i) => {
    let h = (data[i] * 0x9e3779b1) ^ (data[i + 1] * 0x85ebca6b) ^ (data[i + 2] * 0xc2b2ae35);
    h = (h ^ (h >>> 13)) >>> 0;
    return (h * 2654435761) >>> (32 - HASH_BITS);
  };
  let reducedUntil = -1;
  for (let i = 0; i < n; i++) {
    bestLen[i] = 0;
    bestDist[i] = 0;
    nearLen[i] = 0;
    nearDist[i] = 0;
    if (i + 2 >= n) continue;
    const h = hashOf(i);
    let cand = head[h];
    let chain = i > reducedUntil ? maxChain : Math.max(8, maxChain >> 3);
    let bl = 0;
    let bd = 0;
    let nl = 0;
    let nd = 0;
    const maxLen = Math.min(258, n - i);
    while (cand !== -1 && chain-- > 0) {
      const dist = i - cand;
      if (dist > 32768) break;
      // Quick reject: the byte at the current best length must match to improve.
      if (bl === 0 || data[cand + bl] === data[i + bl]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l >= 3) {
          if (l > bl) {
            bl = l;
            bd = dist;
            if (l >= maxLen) break;
            // The chain is walked nearest-first: a long match already in hand is at a
            // smaller distance than anything still to come, so stop early.
            if (l >= 48) break;
          }
          if (dist <= 1024 && l > nl) {
            nl = l;
            nd = dist;
          }
        }
      }
      cand = prev[cand];
    }
    if (bl >= 3) {
      bestLen[i] = bl;
      bestDist[i] = bd;
      if (bl >= 64 && i + bl > reducedUntil) reducedUntil = i + bl - 1;
    }
    if (nl >= 3) {
      nearLen[i] = nl;
      nearDist[i] = nd;
    }
    prev[i] = head[h];
    head[h] = i;
  }
}

/**
 * Optimal parse: tokens for `data` given per-symbol bit costs. Returns a token list
 * (Int32Array pairs: literal byte, or -len with following dist) plus symbol frequencies.
 * Costs: litCost[288] (literal/length symbols), distCost[30].
 */
function optimalParse(data, bestLen, bestDist, nearLen, nearDist, litCost, distCost) {
  const n = data.length;
  const cost = new Float64Array(n + 1);
  const choiceLen = new Int32Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  cost[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    // Literal.
    let best = litCost[data[i]] + cost[i + 1];
    let bl = 0;
    let bd = 0;
    // Two match candidates: the longest match, and the longest near match (dist <= 1024),
    // whose distance code is much cheaper. For each, candidate lengths are the full match
    // then the top length of each lower length-code bucket (within a bucket the symbol
    // cost is identical, so only the top can win) — ~29 iterations per candidate at most.
    for (let cand = 0; cand < 2; cand++) {
      const maxL = cand === 0 ? bestLen[i] : nearLen[i];
      if (maxL < 3) continue;
      const dist = cand === 0 ? bestDist[i] : nearDist[i];
      if (cand === 1 && dist === bestDist[i]) continue;
      const dc = distCost[DIST_CODE[dist]] + DIST_CODE_EXTRA_BITS[dist];
      const cap = Math.min(maxL, n - i);
      let l = cap;
      for (;;) {
        const c = litCost[257 + LEN_CODE[l]] + LEN_CODE_EXTRA_BITS[l] + dc + cost[i + l];
        if (c < best) {
          best = c;
          bl = l;
          bd = dist;
        }
        if (l <= 3) break;
        l = LEN_BASE[LEN_CODE[l]] - 1;
      }
    }
    cost[i] = best;
    choiceLen[i] = bl;
    choiceDist[i] = bd;
  }
  // Walk the choices, emitting tokens and frequencies.
  const tokens = [];
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  let i = 0;
  while (i < n) {
    const l = choiceLen[i];
    if (l === 0) {
      tokens.push(data[i]);
      litFreq[data[i]]++;
      i++;
    } else {
      tokens.push(-l, choiceDist[i]);
      litFreq[257 + LEN_CODE[l]]++;
      distFreq[DIST_CODE[choiceDist[i]]]++;
      i += l;
    }
  }
  litFreq[256]++;
  return { tokens, litFreq, distFreq, bits: cost[0] };
}

/** Bit cost of a token sequence under given code lengths (excluding block headers). */
function tokenBits(tokens, litLen, distLen) {
  let bits = 0;
  for (let t = 0; t < tokens.length; t++) {
    const v = tokens[t];
    if (v >= 0) bits += litLen[v];
    else {
      const l = -v;
      bits += litLen[257 + LEN_CODE[l]] + LEN_CODE_EXTRA_BITS[l];
      const d = tokens[++t];
      bits += distLen[DIST_CODE[d]] + DIST_CODE_EXTRA_BITS[d];
    }
  }
  return bits + litLen[256];
}

/** Write a dynamic block's header (HLIT/HDIST/HCLEN, the code-length code, the RLE lengths). */
function writeDynHeader(w, litLen, distLen) {
    // Trim trailing zero lengths.
    let hlit = 288;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    w.bits(hlit - 257, 5);
    w.bits(hdist - 1, 5);
    // Code-length sequence: lit lengths then dist lengths, RLE with the 19-symbol alphabet.
    const seq = [];
    for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
    for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
    // RLE encode: runs of the same value; zeros with 17/18, repeats with 16.
    const clFreq = new Int32Array(19);
    const clSeq = []; // [symbol, extraValue]
    let i = 0;
    while (i < seq.length) {
      const v = seq[i];
      let run = 1;
      while (i + run < seq.length && seq[i + run] === v) run++;
      i += run;
      if (v === 0) {
        while (run >= 11) {
          const take = Math.min(run, 138);
          clSeq.push([18, take - 11]);
          clFreq[18]++;
          run -= take;
        }
        if (run >= 3) {
          clSeq.push([17, run - 3]);
          clFreq[17]++;
          run = 0;
        }
        while (run-- > 0) {
          clSeq.push([0, 0]);
          clFreq[0]++;
        }
      } else {
        clSeq.push([v, 0]);
        clFreq[v]++;
        run--;
        while (run >= 3) {
          const take = Math.min(run, 6);
          clSeq.push([16, take - 3]);
          clFreq[16]++;
          run -= take;
        }
        while (run-- > 0) {
          clSeq.push([v, 0]);
          clFreq[v]++;
        }
      }
    }
    const clLenRaw = huffmanLengths(clFreq, 7);
    // The code-length code must assign a length to every symbol used; huffmanLengths handles it.
    const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    let hclen = 19;
    while (hclen > 4 && clLenRaw[ORDER[hclen - 1]] === 0) hclen--;
    w.bits(hclen - 4, 4);
    const clCodes = canonicalCodes(clLenRaw);
    for (let k = 0; k < hclen; k++) w.bits(clLenRaw[ORDER[k]], 3);
    for (const [sym, extra] of clSeq) {
      w.huff(clCodes[sym], clLenRaw[sym]);
      if (sym === 16) w.bits(extra, 2);
      else if (sym === 17) w.bits(extra, 3);
      else if (sym === 18) w.bits(extra, 7);
    }
}

/** Exact bit cost of a dynamic block's header (3 block bits + the dynamic table encoding). */
function dynHeaderBits(litLen, distLen) {
  const w = new BitWriter(512);
  w.bits(0, 1);
  w.bits(2, 2);
  writeDynHeader(w, litLen, distLen);
  return w.len * 8 + w.bitCnt;
}

/** Encode tokens as one deflate block (not final unless isFinal) with the given code lengths. */
function writeBlock(w, tokens, litLen, distLen, dynamic, isFinal) {
  w.bits(isFinal ? 1 : 0, 1);
  if (!dynamic) {
    w.bits(1, 2); // fixed
  } else {
    w.bits(2, 2); // dynamic
    writeDynHeader(w, litLen, distLen);
  }
  const lc = dynamic ? canonicalCodes(litLen) : canonicalCodes(FIXED_LIT_LEN);
  const dc = dynamic ? canonicalCodes(distLen) : canonicalCodes(FIXED_DIST_LEN);
  const ll = dynamic ? litLen : FIXED_LIT_LEN;
  const dl = dynamic ? distLen : FIXED_DIST_LEN;
  for (let t = 0; t < tokens.length; t++) {
    const v = tokens[t];
    if (v >= 0) {
      w.huff(lc[v], ll[v]);
    } else {
      const l = -v;
      const code = 257 + LEN_CODE[l];
      w.huff(lc[code], ll[code]);
      if (LEN_CODE_EXTRA_BITS[l] > 0) w.bits(l - LEN_BASE[LEN_CODE[l]], LEN_CODE_EXTRA_BITS[l]);
      const d = tokens[++t];
      const dcode = DIST_CODE[d];
      w.huff(dc[dcode], dl[dcode]);
      if (DIST_CODE_EXTRA_BITS[d] > 0) w.bits(d - DIST_BASE[dcode], DIST_CODE_EXTRA_BITS[d]);
    }
  }
  w.huff(lc[256], ll[256]);
}

/**
 * This file's own deflate: a zlib stream of `data` by optimal parsing.
 * maxChain bounds the match search; iterations refine the cost model.
 */
function deflateOptimal(data, maxChain, iterations) {
  const n = data.length;
  if (n === 0) {
    // zlib stream of nothing: header + fixed empty block + adler.
    const w = new BitWriter(16);
    w.bits(1, 1);
    w.bits(1, 2);
    const lc = canonicalCodes(FIXED_LIT_LEN);
    w.huff(lc[256], FIXED_LIT_LEN[256]);
    const body = w.finish();
    const out = new Uint8Array(2 + body.length + 4);
    out[0] = 0x78;
    out[1] = 0x9c;
    out.set(body, 2);
    new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
    return out;
  }
  const head = new Int32Array(65536);
  const prev = new Int32Array(n);
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint32Array(n);
  const nearLen = new Uint16Array(n);
  const nearDist = new Uint32Array(n);
  findMatches(data, maxChain, head, prev, bestLen, bestDist, nearLen, nearDist);

  // Initial costs from the fixed tables.
  let litCost = new Float64Array(288);
  let distCost = new Float64Array(30);
  for (let i = 0; i < 288; i++) litCost[i] = FIXED_LIT_LEN[i];
  for (let i = 0; i < 30; i++) distCost[i] = FIXED_DIST_LEN[i] + DIST_EXTRA[i];

  let parsed = null;
  for (let it = 0; it < iterations; it++) {
    parsed = optimalParse(data, bestLen, bestDist, nearLen, nearDist, litCost, distCost);
    // Rebuild costs from the parse's own frequencies (optimal code lengths -> bit costs,
    // with extra bits folded into length/distance symbol costs as averages is skipped:
    // extra bits are charged exactly in the parse, so symbol costs are just code lengths).
    const litLen = huffmanLengths(parsed.litFreq, 15);
    const distLen = huffmanLengths(parsed.distFreq, 15);
    // Symbols the parse may need but that got length 0 (unused in this parse) keep a
    // large-but-finite cost so a later iteration can still choose them.
    for (let i = 0; i < 288; i++) litCost[i] = litLen[i] > 0 ? litLen[i] : 15;
    for (let i = 0; i < 30; i++) distCost[i] = (distLen[i] > 0 ? distLen[i] : 15) + DIST_EXTRA[i];
  }
  const { tokens } = parsed;
  // Byte position at which each token-array slot's token starts (a match's distance slot
  // shares its length slot's position).
  const slotPos = new Int32Array(tokens.length);
  for (let t = 0, pos = 0; t < tokens.length; t++) {
    slotPos[t] = pos;
    if (tokens[t] < 0) {
      slotPos[t + 1] = pos;
      pos += -tokens[t];
      t++;
    } else {
      pos += 1;
    }
  }
  // Try several block counts: the token sequence is split by byte range into K contiguous
  // groups, each written as its own block with its own Huffman tables (dynamic or fixed,
  // whichever estimates smaller, with the dynamic header measured exactly). Local tables
  // adapt to heterogeneous regions (photo vs text vs flat UI) far better than one global set.
  const Ks = n <= 300000 ? [1, 2, 4] : [1, 2, 3, 4, 6, 8];
  let bestBody = null;
  for (const K of Ks) {
    // Group boundaries in slot space (monotonic because slotPos is).
    const bounds = [0];
    for (let t = 0; t < tokens.length; t++) {
      const g = Math.min(K - 1, Math.floor((slotPos[t] * K) / n));
      while (bounds.length <= g) bounds.push(t);
    }
    while (bounds.length <= K) bounds.push(tokens.length);
    const groups = [];
    for (let g = 0; g < K; g++) {
      if (bounds[g + 1] > bounds[g]) groups.push([bounds[g], bounds[g + 1]]);
    }
    const bw = new BitWriter(Math.ceil(n / 2) + 4096);
    groups.forEach(([a, b], gi) => {
      const gt = tokens.slice(a, b);
      const litFreq = new Int32Array(288);
      const distFreq = new Int32Array(30);
      for (let t = 0; t < gt.length; t++) {
        const v = gt[t];
        if (v >= 0) litFreq[v]++;
        else {
          litFreq[257 + LEN_CODE[-v]]++;
          distFreq[DIST_CODE[gt[++t]]]++;
        }
      }
      litFreq[256]++;
      const litLen = huffmanLengths(litFreq, 15);
      let distLen = huffmanLengths(distFreq, 15);
      if (distLen.every((x) => x === 0)) {
        // No matches in this block: emit the customary single dummy distance code.
        distLen = new Uint8Array(30);
        distLen[0] = 1;
      }
      const dynCost = tokenBits(gt, litLen, distLen) + dynHeaderBits(litLen, distLen);
      const fixCost = tokenBits(gt, FIXED_LIT_LEN, FIXED_DIST_LEN) + 3;
      writeBlock(bw, gt, litLen, distLen, dynCost <= fixCost, gi === groups.length - 1);
    });
    const body = bw.finish();
    if (bestBody === null || body.length < bestBody.length) bestBody = body;
  }
  const out = new Uint8Array(2 + bestBody.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(bestBody, 2);
  new DataView(out.buffer).setUint32(2 + bestBody.length, adler32(data));
  return out;
}

// ---------------------------------------------------------------- per-image pipeline

/**
 * Final stream for the winning form: Node zlib level 9 on the screen-filtered data, and the
 * house optimal-parse deflate on the same data; the smaller wins. The screen winner's own
 * level-6 stream remains the structural floor.
 */
function bestStream(form, width, height, screenData, screenBytes) {
  let best = zlibOf(screenData, { level: 9, memLevel: 9 });
  const z9m8 = zlibOf(screenData, { level: 9, memLevel: 8 });
  if (z9m8.length < best.length) best = z9m8;
  const maxChain = screenData.length <= 400000 ? 192 : screenData.length <= 1500000 ? 96 : 48;
  const iterations = screenData.length <= 1200000 ? 6 : screenData.length <= 2000000 ? 4 : 3;
  const zOpt = deflateOptimal(screenData, maxChain, iterations);
  if (zOpt.length < best.length) best = zOpt;
  if (screenBytes < best.length) {
    const z6 = zlibOf(screenData, { level: 6, memLevel: 8 });
    if (z6.length < best.length) best = z6;
  }
  return best;
}

/** Compress one RGBA image to the smallest PNG we can write. */
function compressImage(rgba, width, height) {
  const forms = formsOf(rgba);
  // Screen: every form x filter choice at zlib level 6, like the scale's screen (plus our extras).
  // Track the best two distinct candidates: the strongest final deflater occasionally prefers
  // the runner-up's filtered data over the screen winner's.
  let winner = null;
  let runnerUp = null;
  for (const form of forms) {
    for (const choice of form.filters) {
      const data = filteredSamples(form.samples, width, height, form.bpp, choice);
      const z = zlibOf(data, ZLIB_SCREEN);
      const bytes = z.length + chunkBytes(form);
      if (winner === null || bytes < winner.bytes) {
        runnerUp = winner;
        winner = { form, data, bytes };
      } else if (runnerUp === null || bytes < runnerUp.bytes) {
        runnerUp = { form, data, bytes };
      }
    }
  }
  // Final: the strongest deflates on the winning form.
  const stream = bestStream(winner.form, width, height, winner.data, winner.bytes - chunkBytes(winner.form));
  let png = pngOfForm(width, height, winner.form, stream);
  // Runner-up at plain zlib level 9, in case its data suits the final deflater better.
  if (runnerUp !== null) {
    const ruStream = zlibOf(runnerUp.data, { level: 9, memLevel: 9 });
    const ruPng = pngOfForm(width, height, runnerUp.form, ruStream);
    if (ruPng.length < png.length) png = ruPng;
  }
  // Safety net: never ship worse than the plain screen winner's own stream.
  const screenStream = zlibOf(winner.data, ZLIB_SCREEN);
  const screenPng = pngOfForm(width, height, winner.form, screenStream);
  if (screenPng.length < png.length) png = screenPng;
  return png;
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const png = compressImage(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
