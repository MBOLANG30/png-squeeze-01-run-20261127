// png-squeeze: lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Strategy: decode the stored input PNG, analyse the image, then screen a set of
// lossless forms (palette in several orders, grey / grey+alpha / RGB / RGBA, with a
// tRNS transparent key where one exists) crossed with per-row filter choices
// (fixed filters, minimum-sum, fewest-distinct-pairs, and brute force by real
// deflate cost). The winner is screened by zlib level 6 and finally written with
// the smallest of several level-9 deflate streams. Everything is deterministic:
// no clock, no randomness, fixed iteration orders, so two runs write identical bytes.
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- CRC-32 / Adler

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
  for (let i = 0; i < bytes.length;) {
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

// ---------------------------------------------------------------- PNG writing

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const entry of chunks) size += 12 + entry[1].length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const entry of chunks) {
    const type = entry[0];
    const data = entry[1];
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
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

// ---------------------------------------------------------------- PNG decoding

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== SIGNATURE[i]) throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8) throw new Error('bit depth is not 8');
      if (!(header.colourType in CHANNELS)) throw new Error('unknown colour type');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!header || idat.length === 0) throw new Error('missing IHDR or IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflated size mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('bad filter type');
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        samples[o + i] = raw[src + i] + ((a + b) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  // Convert samples to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i];
      rgba[d + 2] = samples[i];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Palette: PLTE entries, tRNS alpha where given, opaque otherwise.
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- Filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- Analysis

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  const firstSeen = new Map();
  const trans = new Map();
  let many = false;
  let prevWord = -1;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    const c = u32[i];
    if (!many) {
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else {
          counts.set(c, 1);
          firstSeen.set(c, i);
        }
      } else counts.set(c, k + 1);
    }
    // Horizontal adjacency, for the greedy palette order (same row only).
    if (i % 1280 !== 0 && prevWord !== -1 && prevWord !== c) {
      const key = prevWord * 4294967296 + c;
      trans.set(key, (trans.get(key) ?? 0) + 1);
    }
    prevWord = c;
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c), first: firstSeen.get(c) };
  });
  return { opaque, grey, colours, trans };
}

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

// ---------------------------------------------------------------- Palette forms

function paletteOrder(colours, order, trans) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  if (order === 'adjacent') {
    // Greedy walk: start at the most frequent colour, then repeatedly take the
    // unused colour most often seen right after the current one (ties: lower word).
    const byWord = new Map(colours.map((c) => [c.word, c]));
    const remaining = new Set(colours.map((c) => c.word));
    const out = [];
    let cur = null;
    let bestCount = -1;
    for (const c of colours) {
      if (c.count > bestCount || (c.count === bestCount && (cur === null || c.word < cur.word))) {
        cur = c;
        bestCount = c.count;
      }
    }
    out.push(cur);
    remaining.delete(cur.word);
    while (remaining.size > 0) {
      let next = null;
      let nextScore = -1;
      for (const w of remaining) {
        const s = trans.get(cur.word * 4294967296 + w) ?? 0;
        if (s > nextScore || (s === nextScore && (next === null || w < next.word))) {
          next = byWord.get(w);
          nextScore = s;
        }
      }
      out.push(next);
      remaining.delete(next.word);
      cur = next;
    }
    // Transparent entries first so tRNS stays short.
    const tr = out.filter((c) => c.rgba[3] !== 255);
    const op = out.filter((c) => c.rgba[3] === 255);
    return [...tr, ...op];
  }
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order, trans) {
  const entries = paletteOrder(colours, order, trans);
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

// ---------------------------------------------------------------- Filtering

const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (raw === undefined || raw.length !== height * (stride + 1)) raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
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
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- Screening

const FILTERS_CHANNELS = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
const FILTERS_PALETTE_COUNT = [0, 'minsum'];
const FILTERS_PALETTE_LUM = [0, 'minsum', 'brute'];
const FILTERS_PALETTE_EXTRA = [0, 'minsum', 'brute'];

function formsOf(rgba, width, height) {
  const { opaque, grey, colours, trans } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS_PALETTE_COUNT],
      ['luminance', FILTERS_PALETTE_LUM],
      ['first', FILTERS_PALETTE_EXTRA],
      ['adjacent', FILTERS_PALETTE_EXTRA],
    ]) {
      const p = paletteForm(rgba, colours, order, trans);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba, width, height)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : undefined);
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes, zlib };
      } else {
        spare = data;
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------- Custom deflate
//
// An optimal-parse deflate encoder in the manner of zopfli: hash-chain match
// finding, dynamic-programming parse with real Huffman bit costs (two cost
// iterations), and a single dynamic-Huffman block. Returns a zlib stream
// (0x78 0x9C header, raw deflate, Adler-32) or null when it cannot help or
// something is off, so the caller always falls back to zlib. Deterministic:
// fixed tables, fixed chain depth, no clock, no randomness.

// Length codes 257..285: [base length, extra bits].
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance codes 0..29: [base distance, extra bits].
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Length code (257..285) for every match length 3..258. (Uint16: codes exceed 255.)
const LEN_CODE = (() => {
  const t = new Uint16Array(259);
  for (let c = 0; c < 29; c++) {
    const end = c === 28 ? 258 : LEN_BASE[c + 1] - 1;
    for (let l = LEN_BASE[c]; l <= end; l++) t[l] = 257 + c;
  }
  return t;
})();
// Distance code (0..29) for every distance 1..32768.
const DIST_CODE = (() => {
  const t = new Uint8Array(32769);
  for (let c = 0; c < 30; c++) {
    const end = c === 29 ? 32768 : DIST_BASE[c + 1] - 1;
    for (let d = DIST_BASE[c]; d <= end; d++) t[d] = c;
  }
  return t;
})();

// Fixed-Huffman code lengths (RFC 1951 section 3.2.6) for the first cost pass.
const FIXED_LIT_LEN = (() => {
  const t = new Uint8Array(288);
  for (let i = 0; i < 144; i++) t[i] = 8;
  for (let i = 144; i < 256; i++) t[i] = 9;
  for (let i = 256; i < 280; i++) t[i] = 7;
  for (let i = 280; i < 288; i++) t[i] = 8;
  return t;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// Huffman code lengths (max 15) from symbol frequencies. A plain Huffman tree
// can run deeper than the limit, so the frequencies are halved (never below 1)
// and the tree rebuilt until it fits: halving makes the tree more balanced,
// and with every weight 1 the depth is at most ceil(log2(symbols)), which fits
// for these alphabets. Lengths always come from a real tree, so the code they
// describe is complete (Kraft sum 1) by construction.
function treeLengths(freq) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const heap = [];
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] < heap[i][0] || (heap[p][0] === heap[i][0] && heap[p][1] <= heap[i][1])) break;
      const tmp = heap[p];
      heap[p] = heap[i];
      heap[i] = tmp;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && (heap[l][0] < heap[m][0] || (heap[l][0] === heap[m][0] && heap[l][1] < heap[m][1]))) m = l;
        if (r < heap.length && (heap[r][0] < heap[m][0] || (heap[r][0] === heap[m][0] && heap[r][1] < heap[m][1]))) m = r;
        if (m === i) break;
        const tmp = heap[m];
        heap[m] = heap[i];
        heap[i] = tmp;
        i = m;
      }
    }
    return top;
  };
  for (let s = 0; s < n; s++) {
    if (freq[s] > 0) push([freq[s], 0, s]);
  }
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    push([a[0] + b[0], Math.max(a[1], b[1]) + 1, -1, a, b]);
  }
  const assign = (node, d) => {
    if (node[2] >= 0) {
      lens[node[2]] = d;
      return;
    }
    assign(node[3], d + 1);
    assign(node[4], d + 1);
  };
  assign(heap[0], 0);
  return lens;
}

function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  let nonZero = 0;
  for (let s = 0; s < n; s++) if (freq[s] > 0) nonZero++;
  if (nonZero === 0) return lens;
  if (nonZero === 1) {
    // One symbol: give it length 1 and a dummy second symbol length 1.
    for (let s = 0; s < n; s++) if (freq[s] > 0) lens[s] = 1;
    for (let s = 0; s < n; s++) {
      if (freq[s] === 0) {
        lens[s] = 1;
        break;
      }
    }
    return lens;
  }
  const w = Float64Array.from(freq);
  for (;;) {
    const trial = treeLengths(w);
    let maxDepth = 0;
    for (let s = 0; s < n; s++) if (trial[s] > maxDepth) maxDepth = trial[s];
    if (maxDepth <= maxLen) return trial;
    let changed = false;
    for (let s = 0; s < n; s++) {
      if (w[s] > 1) {
        w[s] = Math.ceil(w[s] / 2);
        changed = true;
      }
    }
    if (!changed) return trial;
  }
}

// Canonical Huffman codes from lengths; returns codes with bits already reversed
// for LSB-first output, plus the lengths.
function canonicalCodes(lens) {
  const n = lens.length;
  const blCount = new Int32Array(16);
  for (let s = 0; s < n; s++) if (lens[s] > 0) blCount[lens[s]]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(n);
  for (let s = 0; s < n; s++) {
    const len = lens[s];
    if (len === 0) continue;
    let c = nextCode[len]++;
    // Reverse the code's bits so it can be written LSB-first.
    let rev = 0;
    for (let i = 0; i < len; i++) {
      rev = (rev << 1) | (c & 1);
      c >>>= 1;
    }
    codes[s] = rev;
  }
  return codes;
}

// Bit writer: bits go LSB-first into the byte stream.
class BitWriter {
  constructor(size) {
    this.out = new Uint8Array(size);
    this.at = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  put(value, count) {
    this.bitBuf |= value << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.out[this.at++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  putReversed(code, count) {
    // code already bit-reversed by canonicalCodes: write it LSB-first.
    this.put(code, count);
  }
  finish() {
    if (this.bitCnt > 0) {
      this.out[this.at++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
    return this.out.subarray(0, this.at);
  }
}

const MAX_CHAIN = 64;
const GOOD_LEN = 64;

// Longest match of data[pos..] against an earlier position, via hash chains.
// Returns { len, dist, firstLen, firstDist }: the longest match and the match at
// the smallest distance (the chain head).
function longestMatch(data, pos, head, prev, maxLen) {
  const h = ((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & 32767;
  let cand = head[h];
  let bestLen = 2;
  let bestDist = 0;
  let firstLen = 0;
  let firstDist = 0;
  let count = 0;
  const end = Math.min(pos + maxLen, data.length);
  while (cand !== -1 && count < MAX_CHAIN) {
    const dist = pos - cand;
    if (dist > 32768) break;
    if (count === 0) {
      // First candidate: smallest distance. Always measure its true length.
      firstDist = dist;
      if (data[cand] === data[pos]) {
        let len = 0;
        while (pos + len < end && data[cand + len] === data[pos + len]) len++;
        firstLen = len;
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
        }
      }
    } else if (bestLen < maxLen && data[cand] === data[pos] && data[cand + bestLen] === data[pos + bestLen]) {
      // Later candidates only matter when they can beat the current best length.
      let len = 0;
      while (pos + len < end && data[cand + len] === data[pos + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = dist;
      }
    }
    if (bestLen >= GOOD_LEN) break;
    cand = prev[cand];
    count++;
  }
  return { len: bestLen, dist: bestDist, firstLen, firstDist };
}

// Largest match length in each length code's range: within one length code the
// bit cost is the same for every length, so the dynamic program only needs the
// range maxima (plus the match's own length) as candidate cut points.
const LEN_RANGE_MAX = [3, 4, 5, 6, 7, 8, 10, 11, 13, 15, 18, 22, 26, 30, 35, 42, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

// Offer one match (all its useful lengths) to the dynamic program at position i.
function dpMatch(cost, chLen, chDist, i, c, maxL, dist, lenCost, distCost) {
  const base = c + distCost[dist];
  let prev = 0;
  for (let k = 0; k < 29; k++) {
    const l = LEN_RANGE_MAX[k];
    if (l > maxL) break;
    prev = l;
    const v = base + lenCost[l];
    if (v < cost[i + l]) {
      cost[i + l] = v;
      chLen[i + l] = l;
      chDist[i + l] = dist;
    }
  }
  if (maxL !== prev) {
    const v = base + lenCost[maxL];
    if (v < cost[i + maxL]) {
      cost[i + maxL] = v;
      chLen[i + maxL] = maxL;
      chDist[i + maxL] = dist;
    }
  }
}

// One optimal-parse pass with the given code lengths; returns the parse's symbol
// frequencies (litFreq[288], distFreq[30]) and the parse itself as two arrays
// (lengths per emitted token, 0 = literal, and distances; literals read from data).
function optimalParse(data, litLen, distLen) {
  const n = data.length;
  // Cost tables.
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLen[s];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const c = LEN_CODE[l];
    lenCost[l] = litLen[c] + LEN_EXTRA[c - 257];
  }
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const c = DIST_CODE[d];
    distCost[d] = distLen[c] + DIST_EXTRA[c];
  }
  // Hash chains, built incrementally as the scan advances: at position i the
  // chains hold only positions before i, so every candidate is a real match.
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const cost = new Float64Array(n + 1).fill(Infinity);
  cost[0] = 0;
  const chLen = new Uint16Array(n + 1);
  const chDist = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    // Literal.
    const nc = c + litCost[data[i]];
    if (nc < cost[i + 1]) {
      cost[i + 1] = nc;
      chLen[i + 1] = 0;
      chDist[i + 1] = 0;
    }
    // Matches.
    if (i + 3 <= n) {
      const maxLen = Math.min(258, n - i);
      const m = longestMatch(data, i, head, prev, maxLen);
      if (m.len >= 3) dpMatch(cost, chLen, chDist, i, c, m.len, m.dist, lenCost, distCost);
      if (m.firstDist !== 0 && m.firstDist !== m.dist && m.firstLen >= 3) {
        dpMatch(cost, chLen, chDist, i, c, m.firstLen, m.firstDist, lenCost, distCost);
      }
    }
    // Insert this position into the chains for the positions after it.
    if (i + 2 < n) {
      const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 32767;
      prev[i] = head[h];
      head[h] = i;
    }
  }
  // Reconstruct the parse and count frequencies.
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  const tokLen = [];
  const tokDist = [];
  let j = n;
  while (j > 0) {
    const l = chLen[j];
    if (l === 0) {
      tokLen.push(0);
      tokDist.push(0);
      litFreq[data[j - 1]]++;
      j -= 1;
    } else {
      tokLen.push(l);
      tokDist.push(chDist[j]);
      litFreq[LEN_CODE[l]]++;
      distFreq[DIST_CODE[chDist[j]]]++;
      j -= l;
    }
  }
  tokLen.reverse();
  tokDist.reverse();
  litFreq[256]++;
  return { litFreq, distFreq, tokLen, tokDist };
}

// A fast greedy lazy-matching parse, used only to seed the optimal parse's
// Huffman costs: it jumps over matches, so it visits far fewer positions than
// the dynamic program. Returns symbol frequencies.
function greedyFrequencies(data) {
  const n = data.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  const insert = (i) => {
    if (i + 2 < n) {
      const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 32767;
      prev[i] = head[h];
      head[h] = i;
    }
  };
  let i = 0;
  while (i < n) {
    let m = null;
    if (i + 3 <= n) m = longestMatch(data, i, head, prev, Math.min(258, n - i));
    if (m !== null && m.len >= 3) {
      // Lazy: a longer match starting one byte later beats this one.
      insert(i);
      let m1 = null;
      if (i + 1 + 3 <= n) m1 = longestMatch(data, i + 1, head, prev, Math.min(258, n - i - 1));
      if (m1 !== null && m1.len > m.len) {
        litFreq[data[i]]++;
        i++;
        continue;
      }
      litFreq[LEN_CODE[m.len]]++;
      distFreq[DIST_CODE[m.dist]]++;
      for (let k = 1; k < m.len; k++) insert(i + k);
      i += m.len;
    } else {
      litFreq[data[i]]++;
      insert(i);
      i++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

function deflateCustom(data) {
  const n = data.length;
  if (n < 64) return null;
  // Seed costs from the greedy parse, then one optimal-parse pass with them.
  const g = greedyFrequencies(data);
  const litLen1 = huffmanLengths(g.litFreq, 15);
  const distLen1 = huffmanLengths(g.distFreq, 15);
  const p1 = optimalParse(data, litLen1, distLen1);
  const litLen = huffmanLengths(p1.litFreq, 15);
  const distLen = huffmanLengths(p1.distFreq, 15);
  if (p1.tokDist.every((d) => d === 0)) return null; // no matches: nothing to gain
  // Decide how many codes to send.
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // RLE the combined code lengths (0-18 symbols) and count code-length frequencies.
  const allLens = new Uint8Array(hlit + hdist);
  allLens.set(litLen.subarray(0, hlit), 0);
  allLens.set(distLen.subarray(0, hdist), hlit);
  const clSeq = [];
  const clFreq = new Float64Array(19);
  let i = 0;
  while (i < allLens.length) {
    const v = allLens[i];
    let run = 1;
    while (i + run < allLens.length && allLens[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        clSeq.push(18, take - 11);
        clFreq[18]++;
        left -= take;
      }
      if (left >= 3) {
        clSeq.push(17, left - 3);
        clFreq[17]++;
        left = 0;
      }
      while (left > 0) {
        clSeq.push(0);
        clFreq[0]++;
        left--;
      }
    } else {
      clSeq.push(v);
      clFreq[v]++;
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        clSeq.push(16, take - 3);
        clFreq[16]++;
        left -= take;
      }
      while (left > 0) {
        clSeq.push(v);
        clFreq[v]++;
        left--;
      }
    }
    i += run;
  }
  const clLen = huffmanLengths(clFreq, 7);
  const clOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[clOrder[hclen - 1]] === 0) hclen--;
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  const clCodes = canonicalCodes(clLen);
  // Emit. Size estimate: header + symbols, generous upper bound.
  const w = new BitWriter(n + 1024 + p1.tokLen.length * 4);
  w.put(5, 3); // BFINAL=1, BTYPE=10 (dynamic)
  w.put(hlit - 257, 5);
  w.put(hdist - 1, 5);
  w.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.put(clLen[clOrder[k]], 3);
  for (let k = 0; k < clSeq.length; k++) {
    const sym = clSeq[k];
    w.putReversed(clCodes[sym], clLen[sym]);
    if (sym === 16) w.put(clSeq[++k], 2);
    else if (sym === 17) w.put(clSeq[++k], 3);
    else if (sym === 18) w.put(clSeq[++k], 7);
  }
  let pos = 0;
  for (let t = 0; t < p1.tokLen.length; t++) {
    const l = p1.tokLen[t];
    if (l === 0) {
      const s = data[pos++];
      w.putReversed(litCodes[s], litLen[s]);
    } else {
      const d = p1.tokDist[t];
      const lc = LEN_CODE[l];
      w.putReversed(litCodes[lc], litLen[lc]);
      const le = LEN_EXTRA[lc - 257];
      if (le > 0) w.put(l - LEN_BASE[lc - 257], le);
      const dc = DIST_CODE[d];
      w.putReversed(distCodes[dc], distLen[dc]);
      const de = DIST_EXTRA[dc];
      if (de > 0) w.put(d - DIST_BASE[dc], de);
      pos += l;
    }
  }
  w.putReversed(litCodes[256], litLen[256]);
  const raw = w.finish();
  // Wrap in a zlib stream.
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(raw.length + 2, adler32(data));
  // Safety net: never ship a stream that does not inflate back to the input.
  try {
    const back = inflateSync(out);
    if (back.length !== data.length) return null;
    for (let i = 0; i < data.length; i++) {
      if (back[i] !== data[i]) return null;
    }
  } catch (err) {
    return null;
  }
  return out;
}


// ---------------------------------------------------------------- Final deflate

function finalDeflate(data, screenZlib, choice) {
  let best = screenZlib !== undefined && screenZlib !== null ? screenZlib : null;
  const z9 = deflateSync(data, { level: 9, memLevel: 9 });
  if (best === null || z9.length < best.length) best = z9;
  const zf = deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED });
  if (zf.length < best.length) best = zf;
  // The optimal-parse encoder only pays off on filtered data: unfiltered rows
  // are already so regular that zlib level 9 is near-optimal there, while the
  // filtered rows of the brute-force and pairs choices hold the match structure
  // an optimal parse can exploit. Skip it for choice 0 to save the wall budget.
  if (choice !== 0) {
    let custom = null;
    try {
      custom = deflateCustom(data);
    } catch (err) {
      custom = null;
    }
    if (custom !== null && custom.length < best.length) best = custom;
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- Main

function encodeOne(inputPath, outputPath) {
  const input = new Uint8Array(readFileSync(inputPath));
  let out;
  try {
    const image = decodePng(input);
    const winner = screen(image.rgba, image.width, image.height);
    const idat = finalDeflate(winner.data, winner.zlib, winner.choice);
    out = pngOfForm(image.width, image.height, winner.form, new Uint8Array(idat));
  } catch (err) {
    // Fall back to the exact stored copy: still a valid, exact answer.
    out = input;
  }
  writeFileSync(outputPath, out);
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  encodeOne(join(INPUT_DIR, id, 'image.png'), join(OUTPUT_DIR, id, 'image.png'));
}
