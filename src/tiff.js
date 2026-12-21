'use strict';
// TIFF pixels. UTIF does the colour conversion, but it is lenient in ways that are unsafe for an app
// that may replace the original: an unknown compression leaves the picture black, colours stored in
// separate planes come out scrambled, and damaged strips decode to partly wrong rows - all without
// an error. So this module decides what can be read, and unpacks and checks every strip itself.
// Needs no Electron (it also runs in the decode worker).
const zlib = require('zlib');

const own = new Set([1, 5, 8, 32946, 32773]); // none, LZW, Deflate (two numbers), PackBits: unpacked here
const byUtif = new Set([2, 3, 4, 7]); // CCITT fax and JPEG
const NAMES = { 6: 'old-style JPEG', 34661: 'JBIG', 34712: 'JPEG 2000', 34887: 'LERC', 34925: 'LZMA', 50000: 'Zstandard', 50001: 'WebP', 50002: 'JPEG XL', 52546: 'JPEG XL' };
const one = (ifd, tag, dflt) => (ifd[tag] && ifd[tag].length ? ifd[tag][0] : dflt);

/** Why this TIFF page cannot be converted faithfully, or null. */
function tiffProblem(ifd) {
  const photometric = one(ifd, 't262', 1), cmpr = one(ifd, 't259', 1), bits = ifd.t258 || [1], spp = one(ifd, 't277', 1);
  if (![0, 1, 2, 3].includes(photometric)) return 'TIFF colour mode not supported (CMYK, Lab or YCbCr)';
  if (!own.has(cmpr) && !byUtif.has(cmpr)) return `TIFF compression not supported (${NAMES[cmpr] || 'type ' + cmpr})`;
  if ((ifd.t339 || [1]).some((f) => f === 3) || bits.some((b) => b > 16)) return 'TIFF with floating-point or 32-bit samples is not supported';
  if ((ifd.t339 || [1]).some((f) => f !== 1 && f !== 4)) return 'TIFF with signed samples is not supported';
  if (bits.some((b) => b !== bits[0]) || !(photometric === 2 ? [8, 16] : photometric === 3 ? [1, 2, 4, 8] : [1, 2, 8, 16]).includes(bits[0])) return `TIFF with ${bits.slice(0, 4).join('/')} bits per sample is not supported`;
  if (one(ifd, 't284', 1) !== 1 && spp > 1) return 'TIFF that stores each colour in a separate plane is not supported';
  if (one(ifd, 't317', 1) !== 1 && (one(ifd, 't317', 1) !== 2 || bits[0] < 8)) return 'TIFF predictor not supported';
  if (photometric === 2 && spp < 3) return 'TIFF colour layout not supported';
  if (one(ifd, 't266', 1) !== 1 && !byUtif.has(cmpr)) return 'TIFF bit order not supported';
  return null;
}

const damaged = () => new Error('TIFF is cut off or damaged - original left untouched');

function unpackBits(src, need) {
  const out = Buffer.alloc(need); let o = 0, i = 0;
  while (o < need) {
    if (i >= src.length) throw damaged();
    const n = src.readInt8(i++);
    if (n >= 0) { if (i + n + 1 > src.length) throw damaged(); src.copy(out, o, i, i + n + 1); i += n + 1; o += n + 1; }
    else if (n !== -128) { if (i >= src.length) throw damaged(); out.fill(src[i++], o, Math.min(need, o + 1 - n)); o += 1 - n; }
  }
  if (o > need || src.length - i > 1) throw damaged(); // must end exactly with the strip (one padding byte is allowed)
  return out;
}

/** LZW as TIFF writes it (most significant bit first, code length grows one code early). */
function unlzw(src, need) {
  const out = Buffer.alloc(need), prefix = new Uint16Array(4097), suffix = new Uint8Array(4097), first = new Uint8Array(4097), length = new Uint16Array(4097);
  for (let c = 0; c < 256; c++) { suffix[c] = first[c] = c; length[c] = 1; }
  let o = 0, bit = 0, width = 9, next = 258, prev = -1;
  const bits = src.length * 8;
  while (o < need) {
    if (bit + width > bits) throw damaged();
    const p = bit >> 3, word = (src[p] << 16) | ((src[p + 1] || 0) << 8) | (src[p + 2] || 0);
    const code = (word >> (24 - (bit & 7) - width)) & ((1 << width) - 1);
    bit += width;
    if (code === 256) { width = 9; next = 258; prev = -1; continue; }
    if (code === 257) throw damaged(); // ends before the strip is complete
    if (prev < 0) { if (code > 255) throw damaged(); out[o++] = code; prev = code; continue; }
    if (code > next || next > 4096) throw damaged();
    if (next < 4096 || code === next) { prefix[next] = prev; first[next] = first[prev]; length[next] = length[prev] + 1; suffix[next] = code === next ? first[prev] : first[code]; }
    const n = length[code];
    for (let k = o + n - 1, c = code; k >= o; k--) { if (k < need) out[k] = suffix[c]; c = prefix[c]; }
    o += n; prev = code; next++;
    if (next === 511) width = 10; else if (next === 1023) width = 11; else if (next === 2047) width = 12;
  }
  return out;
}

/** RGBA pixels of one page (index into the pages UTIF finds). Throws unless every strip is complete. */
function tiffPixels(head, page) {
  const UTIF = require('utif2');
  const ifds = UTIF.decode(head), ifd = ifds[page];
  const why = tiffProblem(ifd);
  if (why) throw new Error(why + ' - original left untouched');
  const cmpr = one(ifd, 't259', 1), w = ifd.t256[0], h = ifd.t257[0], perPixel = one(ifd, 't258', 1) * one(ifd, 't277', 1);
  let src = head;
  if (own.has(cmpr)) {
    const tiled = !!ifd.t322, offs = tiled ? ifd.t324 : ifd.t273, lens = tiled ? ifd.t325 : ifd.t279;
    const cols = tiled ? ifd.t322[0] : w, rps = tiled ? ifd.t323[0] : Math.min(one(ifd, 't278', h), h);
    const rowBytes = Math.ceil((cols * perPixel) / 8);
    const count = tiled ? Math.ceil(w / cols) * Math.ceil(h / rps) : Math.ceil(h / rps);
    if (!offs || !lens || offs.length < count || lens.length < count || !(rps > 0)) throw damaged();
    const parts = [Buffer.concat([head.subarray(0, 2), Buffer.alloc(6)])], at = [], size = []; let pos = 8;
    for (let i = 0; i < count; i++) {
      const need = rowBytes * (tiled ? rps : Math.min(rps, h - i * rps));
      const strip = head.subarray(offs[i], offs[i] + lens[i]); let raw;
      if (cmpr === 1) raw = strip;
      else if (cmpr === 5) raw = unlzw(strip, need);
      else if (cmpr === 32773) raw = unpackBits(strip, need);
      else { try { raw = zlib.inflateSync(strip); } catch { throw damaged(); } } // also verifies its checksum
      if (raw.length < need) throw damaged();
      parts.push(raw.subarray(0, need)); at.push(pos); size.push(need); pos += need;
    }
    src = Buffer.concat(parts);
    ifd.t259 = [1]; ifd[tiled ? 't324' : 't273'] = at; ifd[tiled ? 't325' : 't279'] = size;
  }
  const log = console.log; console.log = () => {}; // UTIF prints debug lines for tiled files
  let rgba;
  try { UTIF.decodeImage(src, ifd, ifds); rgba = UTIF.toRGBA8(ifd); } finally { console.log = log; }
  if (!rgba || rgba.length < w * h * 4) throw damaged();
  // An extra channel counts as transparency only when the file says so (ExtraSamples 1 or 2).
  if (!(ifd.t338 || []).some((x) => x === 1 || x === 2)) for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  return rgba;
}

module.exports = { tiffProblem, tiffPixels, unlzw, unpackBits };
