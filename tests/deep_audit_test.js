// Regression tests for the defects found in the 22 Dec 2026 audit (ids as in the audit register).
// Fixtures are built here; needs the encoders (PIXELPRESS_BINMAP or bin/).
// Run: PIXELPRESS_BINMAP=... node tests/deep_audit_test.js
const Module = require('module'), fs = require('fs'), path = require('path'), os = require('os'), zlib = require('zlib'), crypto = require('crypto');
const { spawnSync } = require('child_process');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-deep-')); const BINDIR = path.join(T, 'recycled'); fs.mkdirSync(BINDIR);
const fake = { app: { isPackaged: false, whenReady: () => new Promise(() => {}), on() {} }, BrowserWindow: function () {}, ipcMain: { handle() {} }, dialog: {},
  shell: { trashItem: async (p) => fs.renameSync(p, path.join(BINDIR, path.basename(p))) }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) } };
const load = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? fake : load.call(this, r, ...a); };
process.env.PIXELPRESS_TEST = '1';
const SRC = path.join(__dirname, '..', 'src'), E = (n) => require(path.join(SRC, 'engine', n));
const m = require(path.join(SRC, 'main.js')), M = E('media'), I = E('inputs'), S = E('safety'), heic = require(path.join(SRC, 'heic.js')), tiff = require(path.join(SRC, 'tiff.js'));
const BIN = process.env.PIXELPRESS_BINMAP ? JSON.parse(process.env.PIXELPRESS_BINMAP) : null, R = E('runtime');
const tool = (n) => (BIN ? BIN[n] : R.exe(n)), haveBins = ['cjpegli', 'djpeg', 'jpegtran', 'cwebp', 'dwebp', 'oxipng'].every((n) => (BIN ? BIN[n] : R.hasBin(n)));
let pass = 0, fail = 0, skipped = 0;
const check = (n, ok, d = '') => { ok ? pass++ : fail++; console.log((ok ? 'PASS ' : 'FAIL ') + n + (d ? '  ' + d : '')); };
const O = { mode: 'smart', speed: 'instant', target: 90, formats: { jpegli: true, mozjpeg: true }, compatMargin: 10, heicAlwaysConvert: true, autoRotate: true, keepDates: true, threads: 2, oxipngLevel: 1, outputMode: 'folder', progressive: true, minSavings: 0, skipBelowQuality: 75, resize: { mode: 'none', value: 2048 }, metadata: 'all' }; // as the window sends them
let seq = 0;
async function go(file, opts = {}) { const out = path.join(T, 'o' + ++seq); return (await m.runBatch([{ path: file, size: fs.statSync(file).size, rel: '' }], { ...O, ...opts }, out, () => {})).results[0]; }
const put = (n, b) => { const p = path.join(T, n); fs.writeFileSync(p, b); return p; };
const seg = (mk, body) => { const h = Buffer.from([0xff, mk, 0, 0]); h.writeUInt16BE(body.length + 2, 2); return Buffer.concat([h, body]); };
const inject = (jpg, ...segs) => Buffer.concat([jpg.subarray(0, 2), ...segs, jpg.subarray(2)]);
const has = (f, t) => fs.readFileSync(f).includes(Buffer.from(t, 'latin1'));

// ---- a colourful picture whose corners differ (so turning and lost colour are both visible)
const W = 320, H = 200, rgb = Buffer.alloc(W * H * 3);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 3; rgb[i] = x < W / 2 ? 220 : 30; rgb[i + 1] = y < H / 2 ? 200 : 40; rgb[i + 2] = Math.round(120 + 60 * Math.sin(x / 9) * Math.cos(y / 7)); }
/** Minimal TIFF: one strip per `rps` rows. */
function makeTiff(pages, { cmpr = 1, planar = 1, orientation = 1, rps = 64, format = 1, iptc = null, bits = 8, extra = null, spp = 3, damage = null, pad = 0 } = {}) {
  const head = Buffer.from([0x49, 0x49, 42, 0, 0, 0, 0, 0]); const parts = [head]; let pos = 8, link = [head, 4];
  for (const pix of pages) {
    const rowB = (W * spp * bits) / 8, strips = [];
    for (let y = 0; y < H; y += rps) { let raw = pix.subarray(y * rowB, Math.min(H, y + rps) * rowB); if (pad && y + rps > H) raw = Buffer.concat([raw, Buffer.alloc(pad)]);
      let c = cmpr === 8 ? zlib.deflateSync(raw) : cmpr === 32773 ? packBits(raw) : cmpr === 5 ? lzw(raw) : Buffer.from(raw); if (damage) c = damage(c); strips.push(c); }
    const at = []; for (const s of strips) { at.push(pos); parts.push(s); pos += s.length; }
    if (pos & 1) { parts.push(Buffer.alloc(1)); pos++; }
    const tags = [[256, 3, [W]], [257, 3, [H]], [258, 3, Array(spp).fill(bits)], [259, 3, [cmpr]], [262, 3, [spp >= 3 ? 2 : 1]], [273, 4, at], [274, 3, [orientation]], [277, 3, [spp]], [278, 4, [rps]], [279, 4, strips.map((s) => s.length)], [284, 3, [planar]], ...(extra ? [[338, 3, extra]] : []), [339, 3, Array(spp).fill(format)], ...(iptc ? [[33723, 4, iptc]] : [])];
    const dir = Buffer.alloc(2 + tags.length * 12 + 4), data = []; let dp = pos + dir.length; dir.writeUInt16LE(tags.length, 0);
    tags.forEach(([t, ty, v], k) => { const e = 2 + k * 12, sz = ty === 3 ? 2 : 4, b = Buffer.alloc(Math.max(4, sz * v.length)); v.forEach((x, j) => (ty === 3 ? b.writeUInt16LE(x, j * 2) : b.writeUInt32LE(x, j * 4)));
      dir.writeUInt16LE(t, e); dir.writeUInt16LE(ty, e + 2); dir.writeUInt32LE(v.length, e + 4); if (sz * v.length <= 4) b.copy(dir, e + 8, 0, 4); else { dir.writeUInt32LE(dp, e + 8); data.push(b); dp += b.length; } });
    link[0].writeUInt32LE(pos, link[1]); link = [dir, 2 + tags.length * 12]; parts.push(dir, ...data); pos = dp; 
  }
  return Buffer.concat(parts);
}
function packBits(raw) { const o = []; for (let i = 0; i < raw.length; i += 128) { const c = raw.subarray(i, i + 128); o.push(Buffer.from([c.length - 1]), c); } return Buffer.concat(o); }
function lzw(raw) { // real dictionary coder, TIFF flavour
  const out = []; let acc = 0, nb = 0, width = 9; const w = (c) => { acc = (acc << width) | c; nb += width; while (nb >= 8) { out.push((acc >>> (nb - 8)) & 255); nb -= 8; } acc &= (1 << nb) - 1; };
  let dict = new Map(), next = 258; w(256); let cur = -1;
  for (const b of raw) { if (cur < 0) { cur = b; continue; } const k = cur * 256 + b, f = dict.get(k); if (f !== undefined) { cur = f; continue; }
    w(cur); dict.set(k, next++); if (next === 512) width = 10; else if (next === 1024) width = 11; else if (next === 2048) width = 12; if (next === 4094) { w(256); dict = new Map(); next = 258; width = 9; } cur = b; }
  w(cur); next++; if (next === 512) width = 10; else if (next === 1024) width = 11; else if (next === 2048) width = 12; w(257); if (nb) out.push((acc << (8 - nb)) & 255); return Buffer.from(out);
}
const pixelsOf = (jpg) => { const r = spawnSync(tool('djpeg'), [jpg], { maxBuffer: 1 << 28 }); return M.readPnm(r.stdout); };
const diff = (a, b) => { if (a.w !== b.w || a.h !== b.h || a.c !== b.c) return 999; let s = 0; for (let i = 0; i < a.data.length; i++) s += Math.abs(a.data[i] - b.data[i]); return s / a.data.length; };
const picture = { w: W, h: H, c: 3, data: rgb };

(async () => {
  // ---- A-01..A-04: TIFF pixels: right, or refused - never a wrong picture
  for (const [name, o] of [['uncompressed', {}], ['LZW', { cmpr: 5 }], ['Deflate', { cmpr: 8 }], ['PackBits', { cmpr: 32773 }], ['Deflate with a padded last strip', { cmpr: 8, pad: 9000 }]]) {
    let ok = false; try { const p = tiff.tiffPixels(makeTiff([rgb], o), 0); ok = true; for (let i = 0, j = 0; j < rgb.length; i += 4, j += 3) if (p[i] !== rgb[j] || p[i + 1] !== rgb[j + 1] || p[i + 2] !== rgb[j + 2] || p[i + 3] !== 255) { ok = false; break; } } catch (e) { console.log(e.message); }
    check(`A-01 TIFF ${name}: exact pixels`, ok);
  }
  const refuses = (n, o, re) => { let msg = 'converted'; try { tiff.tiffPixels(makeTiff([rgb], o), 0); } catch (e) { msg = e.message; } check(n, re.test(msg) && /original left untouched/.test(msg), msg); };
  refuses('A-01 TIFF with Zstandard is refused, not turned black', { cmpr: 50000 }, /Zstandard/); refuses('A-01 TIFF with LZMA is refused', { cmpr: 34925 }, /LZMA/); refuses('A-01 TIFF with an unknown compression is refused', { cmpr: 12345 }, /12345/);
  refuses('A-02 TIFF with separate colour planes is refused', { planar: 2 }, /separate plane/); refuses('A-02 TIFF with signed samples is refused', { format: 2 }, /signed/); refuses('A-02 TIFF with 4-bit gray is refused', { bits: 4, spp: 1 }, /4 bits/);
  const hit = (b) => { const c = Buffer.from(b); for (let i = c.length >> 2; i < c.length - 4; i += 11) c[i] ^= 0xa5; return c; };
  for (const [n, c] of [['LZW', 5], ['Deflate', 8], ['PackBits', 32773]]) { refuses(`A-03 damaged ${n} TIFF is refused`, { cmpr: c, damage: hit }, /damaged/); refuses(`A-03 cut-off ${n} strip is refused`, { cmpr: c, damage: (b) => b.subarray(0, b.length >> 1) }, /damaged/); }
  { const four = Buffer.alloc(W * H * 4); for (let i = 0; i < W * H; i++) { rgb.copy(four, i * 4, i * 3, i * 3 + 3); four[i * 4 + 3] = 0; }
    const p = tiff.tiffPixels(makeTiff([four], { spp: 4, extra: [0] }), 0); check('A-02 undeclared 4th channel is not taken for transparency', p[3] === 255 && p[0] === rgb[0]); }
  for (let o = 2; o <= 8; o++) { const rgba = Buffer.alloc(W * H * 4); for (let i = 0; i < W * H; i++) { rgb.copy(rgba, i * 4, i * 3, i * 3 + 3); rgba[i * 4 + 3] = i & 255; }
    const a = M.orientPixels({ w: W, h: H, c: 4, data: rgba }, o), b = M.orientPixels(picture, o); let ok = a.w === b.w && a.h === b.h; for (let i = 0; ok && i < a.rgba.length; i += 4) if (a.rgba[i] !== b.rgba[i] || a.rgba[i + 1] !== b.rgba[i + 1] || a.rgba[i + 2] !== b.rgba[i + 2]) ok = false;
    if (!ok || o === 8) check('A-04 turning RGBA pixels keeps the colours (all orientations)', ok, ok ? '' : 'orientation ' + o); if (!ok) break; }

  // ---- metadata units
  const gpsXmp = Buffer.from('http://ns.adobe.com/xap/1.0/\0<x exif:GPSLatitude="41,1N"/>', 'latin1');
  const guid = 'A'.repeat(32), ext = (t) => ({ marker: 0xe1, buf: seg(0xe1, Buffer.concat([Buffer.from('http://ns.adobe.com/xmp/extension/\0' + guid, 'latin1'), Buffer.alloc(8), Buffer.from(t, 'latin1')])) });
  { const r = I.applyMetaPolicy([ext('<x exif:GPSLat'), ext('itude="41"/>')], 'no-location'); check('A-06 location in extended XMP is removed, also when split over two blocks', r.changed && r.segs.length === 0);
    check('A-06 the letters GPS inside an embedded depth map are not a location', !I.applyMetaPolicy([ext('<x GDepth:Data="AAGPSLat9+/GPS"/>')], 'no-location').changed);
    check('A-06 extended XMP without a location stays', !I.applyMetaPolicy([ext('<x depth="1"/>')], 'no-location').changed); }
  // HEIC container: XMP of the main picture, numeric colours
  const box = (t, ...b) => { const d = Buffer.concat(b), h = Buffer.alloc(8); h.writeUInt32BE(d.length + 8, 0); h.write(t, 4, 'latin1'); return Buffer.concat([h, d]); };
  const u16 = (...v) => { const b = Buffer.alloc(v.length * 2); v.forEach((x, i) => b.writeUInt16BE(x, i * 2)); return b; }, u32 = (...v) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeUInt32BE(x, i * 4)); return b; };
  const container = (prim, trans, xmp) => {
    const infe = (id, t, more = '') => box('infe', Buffer.from([2, 0, 0, 0]), u16(id, 0), Buffer.from(t + '\0' + more, 'latin1')), xb = Buffer.from(xmp, 'latin1');
    const build = (off) => box('meta', u32(0), box('pitm', u32(0), u16(1)), box('iinf', u32(0), u16(2), infe(1, 'hvc1'), infe(2, 'mime', 'application/rdf+xml\0')), box('iref', u32(0), box('cdsc', u16(2, 1, 1))),
      box('iloc', Buffer.from([0, 0, 0, 0, 0x44, 0]), u16(1), u16(2, 0, 1), u32(off, xb.length)), box('iprp', box('ipco', box('ispe', u32(0, 64, 48)), box('colr', Buffer.from('nclx', 'latin1'), u16(prim, trans, 6), Buffer.from([0x80]))), box('ipma', u32(0), u32(1), u16(1), Buffer.from([2, 1, 2]))));
    const ft = box('ftyp', Buffer.from('heic\0\0\0\0heicmif1', 'latin1')), len = ft.length + build(0).length + 8; return Buffer.concat([ft, build(len), box('mdat', xb)]);
  };
  { const h = heic.heifMetadata(container(1, 13, '<x>MY TITLE</x>')); check('A-08 XMP of a HEIC is read', h.xmp && h.xmp.toString() === '<x>MY TITLE</x>' && h.dims && h.dims.w === 64); check('A-12 ordinary colours are accepted', h.wideColour === false);
    check('A-12 Display P3, PQ and HLG without a profile are recognised', heic.heifMetadata(container(12, 13, 'x')).wideColour && heic.heifMetadata(container(9, 16, 'x')).wideColour && heic.heifMetadata(container(9, 18, 'x')).wideColour); }
  // optimizer marks
  const mark = (t) => Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xfe, Buffer.from(t, 'latin1')), Buffer.from([0xff, 0xda, 0, 2])]);
  check('A-16 a lossless repack does not count as optimized, unless the file was before', M.optimizedBy(mark('PixelPress 1.0.0 t=lossless')) === null && M.optimizedBy(mark('PixelPress 1.0.0 t=lossless after=JPEGmini')) === 'JPEGmini' && M.optimizedBy(mark('PixelPress 1.0.0 t=80')) === 'PixelPress');

  { const bare = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xdb, Buffer.alloc(65, 1)), Buffer.from([0xff, 0xda, 0, 2, 1, 2, 0xff, 0xd9])]), icc = M.iccSegments(Buffer.from('PROFILE'.repeat(20))), tail = Buffer.from('SEFH camera extras after the image');
    const out = M.finalizeJpeg({ metaSegs: icc, trailer: tail, gates: { target: 80 } }, bare);
    check('T-09 colour profile restored when the encoder drops it; data after the image kept', out.includes(Buffer.from('ICC_PROFILE')) && out.includes(Buffer.from('PROFILEPROFILE')) && out.subarray(out.length - tail.length).equals(tail)); }
  if (!haveBins) { skipped++; console.log('SKIP everything below: encoders not available (set PIXELPRESS_BINMAP)'); }
  else {
    // ---- whole runs
    put('p.png', heic.encodePNGraw(W, H, 3, rgb, null, 1)); const big = { w: 1600, h: 1000 }; const noise = Buffer.alloc(big.w * big.h * 3); for (let y = 0; y < big.h; y++) for (let x = 0; x < big.w; x++) { const i = (y * big.w + x) * 3, v = 128 + 70 * Math.sin(x / 13) * Math.cos(y / 17) + ((x * 7919 + y * 104729) % 23); noise[i] = v; noise[i + 1] = 255 - v; noise[i + 2] = (v + x / 8) & 255; }
    fs.writeFileSync(path.join(T, 'b.png'), heic.encodePNGraw(big.w, big.h, 3, noise, null, 1)); spawnSync(tool('cjpegli'), ['b.png', 'b.jpg', '-q', '96'], { cwd: T }); const jpg = fs.readFileSync(path.join(T, 'b.jpg'));
    let r;
    for (const o of [3, 6]) { r = await go(put(`o${o}.tif`, makeTiff([rgb], { orientation: o }))); const up = M.orientRaw(picture, o); check(`A-04 TIFF with orientation ${o} is converted upright, in colour`, r.status === 'done' && !r.keptOriginal && diff(pixelsOf(r.dest), up) < 8, r.error || String(diff(pixelsOf(r.dest), up).toFixed(1))); }
    r = await go(put('zstd.tif', makeTiff([rgb], { cmpr: 50000 })), { outputMode: 'overwrite' }); check('A-01 replace mode: a TIFF that cannot be read stays in its folder', r.status === 'error' && fs.existsSync(path.join(T, 'zstd.tif')));
    r = await go(put('pages.tif', makeTiff([rgb, rgb, rgb])), { outputMode: 'overwrite' }); check('A-11 replace mode: a TIFF with several pages is kept', r.status === 'done' && r.keptOriginal && fs.existsSync(path.join(T, 'pages.tif')) && /3 pages/.test(r.errors.join()), JSON.stringify(r.errors || r.error));
    r = await go(path.join(T, 'pages.tif')); check('A-11 other modes: largest page converted, and said', r.status === 'done' && !r.keptOriginal && /3 pages/.test(r.errors.join()));
    r = await go(path.join(T, 'pages.tif'), { outputMode: 'overwrite', metadata: 'none' }); check('A-11 metadata removal that cannot be done on it is an error, not silence', r.status === 'error', r.error);

    { const cap = Buffer.from([0x1c, 2, 120, 0, 12, ...Buffer.from('TIFFCAPTION!'), 0, 0, 0]), words = []; for (let i = 0; i < cap.length; i += 4) words.push(cap.readUInt32LE(i));
      r = await go(put('iptc.tif', makeTiff([rgb], { iptc: words }))); check('A-09 IPTC caption of a TIFF is carried over', r.status === 'done' && has(r.dest, 'TIFFCAPTION!') && has(r.dest, 'Photoshop 3.0'), r.error || ''); }
    // PNG metadata
    const png1 = heic.encodePNGraw(W, H, 3, rgb, null, 1, { exifTiff: I.minimalExifTiff(1), xmp: Buffer.from('<x>PNGTITLE</x>') });
    r = await go(put('meta.png', png1)); check('A-05 "Keep everything" keeps EXIF and XMP of a PNG', r.status === 'done' && !r.keptOriginal && has(r.dest, 'PNGTITLE') && has(r.dest, 'eXIf'), JSON.stringify(r.winner));
    r = await go(path.join(T, 'meta.png'), { metadata: 'none' }); check('A-05 "Remove all" removes them', r.status === 'done' && !has(r.dest, 'PNGTITLE') && !has(r.dest, 'eXIf'), r.error || '');
    { const at = 33, t = Buffer.from('Raw profile type xmp\0GPS', 'latin1'), c = Buffer.alloc(12 + t.length); c.writeUInt32BE(t.length, 0); c.write('tEXt', 4, 'latin1'); t.copy(c, 8); c.writeUInt32BE(heic.crc32js(c.subarray(4, 8 + t.length)), 8 + t.length);
      r = await go(put('raw.png', Buffer.concat([png1.subarray(0, at), c, png1.subarray(at)])), { metadata: 'no-location' }); check('A-06 PNG: a profile that may hide a location goes with "Remove location"', r.status === 'done' && !has(r.dest, 'Raw profile type'), r.error || ''); }
    { const chunk = (t, d) => { const c = Buffer.alloc(12 + d.length); c.writeUInt32BE(d.length, 0); c.write(t, 4, 'latin1'); d.copy(c, 8); c.writeUInt32BE(heic.crc32js(c.subarray(4, 8 + d.length)), 8 + d.length); return c; }, bare = heic.encodePNGraw(W, H, 3, rgb, null, 9);
      r = await go(put('note.png', Buffer.concat([bare.subarray(0, 33), chunk('tEXt', Buffer.from('Comment\0PRIVATENOTE')), bare.subarray(33)])), { metadata: 'none', minSavings: 90 }); check('A-05 "Remove all" also removes a plain note from a PNG that is otherwise kept', r.status === 'done' && !has(r.dest, 'PRIVATENOTE'), r.error || ''); }
    { const b = Buffer.from(png1); b[b.length >> 1] ^= 0x55; r = await go(put('bad.png', b)); check('A-18 damaged PNG: plain message', r.status === 'error' && /PNG is damaged/.test(r.error), r.error); }

    // location in the picture stored behind the main one
    { const second = inject(jpg, seg(0xe1, gpsXmp)); const mk = (primaryLen, off) => { const d = Buffer.alloc(8 + 2 + 3 * 12 + 4 + 32); d.write('II', 0, 'latin1'); d.writeUInt16LE(42, 2); d.writeUInt32LE(8, 4); d.writeUInt16LE(3, 8); const e = (k, t, ty, n, v) => { const p = 10 + k * 12; d.writeUInt16LE(t, p); d.writeUInt16LE(ty, p + 2); d.writeUInt32LE(n, p + 4); d.writeUInt32LE(v, p + 8); }; e(0, 0xb000, 7, 4, 0x30303130); e(1, 0xb001, 4, 1, 2); e(2, 0xb002, 7, 32, 50); d.writeUInt32LE(0x030000, 50); d.writeUInt32LE(primaryLen, 54); d.writeUInt32LE(second.length, 70); d.writeUInt32LE(off, 74); return seg(0xe2, Buffer.concat([Buffer.from('MPF\0', 'latin1'), d])); };
      const L = mk(0, 1).length + jpg.length, f = put('mpf.jpg', Buffer.concat([inject(jpg, mk(L, L - 10)), second])); const x0 = M.extractMpf(fs.readFileSync(f));
      r = await go(f); { const x = M.extractMpf(fs.readFileSync(r.dest)); check('T-10 second picture carried over once, at the end of the file', r.status === 'done' && !r.keptOriginal && x && !x.invalid && x.end === fs.statSync(r.dest).size); }
      for (const [n, o] of [['re-compressed', {}], ['kept, repacked without loss', { minSavings: 99 }]]) { r = await go(f, { metadata: 'no-location', ...o }); const x = r.dest && M.extractMpf(fs.readFileSync(r.dest)); check(`A-06 location in the second picture is removed (${n})`, x0 && !x0.invalid && r.status === 'done' && !has(r.dest, 'GPSLatitude') && x && !x.invalid && x.secondaries.length === 1 && x.end === fs.statSync(r.dest).size, r.error || JSON.stringify(r.errors)); } }

    // metadata so large that the marks lie more than 256 KB into the file
    { const far = [...Array(6)].map(() => ext('A'.repeat(65000)).buf), f = put('far.jpg', inject(jpg, ...far)); r = await go(f); check('A-14 own output is recognised behind 390 KB of metadata', !r.keptOriginal && (await go(r.dest)).alreadyOptimized === 'PixelPress');
      const d = M.imageDims((await M.readHead(f))); check('A-14 picture size is found there too', d && d.w === big.w); }
    // lossless only, then Smart
    for (const rev of [['-revert'], []]) if (spawnSync(tool('jpegtran'), [...rev, '-copy', 'none', '-outfile', 'plain.jpg', 'b.jpg'], { cwd: T }).status === 0) break; // baseline, tables not optimized
    r = await go(path.join(T, 'plain.jpg'), { mode: 'lossless' }); const ll = r; check('A-15 "Lossless only" repacks a JPEG', r.status === 'done' && r.lossless && !/transparency/.test(JSON.stringify(r.errors)), JSON.stringify(r.errors));
    r = await go(ll.dest); check('A-16 and Smart can still optimize it afterwards', r.status === 'done' && !r.alreadyOptimized && !r.keptOriginal && !r.lossless);
    // comments and unknown blocks, print resolution
    { const f = put('com.jpg', inject(jpg, seg(0xe0, Buffer.from('JFIF\0\x01\x02\x01\x01\x2c\x01\x2c\0\0', 'latin1')), seg(0xfe, Buffer.from('my own comment')), seg(0xe1, Buffer.from('FLIR\0THERMALDATA', 'latin1'))));
      for (const [n, o] of [['re-compressed', {}], ['repacked', { minSavings: 99 }]]) { r = await go(f, o); const j = M.jpegSegments(fs.readFileSync(r.dest)), jf = j.segs.find((s) => M.segIs(s, 0xe0, 'JFIF\0')); check(`A-17 comment, thermal data and print resolution are kept (${n})`, has(r.dest, 'my own comment') && has(r.dest, 'THERMALDATA') && jf && jf.buf.readUInt16BE(12) === 300, r.error || ''); }
      r = await go(f, { metadata: 'none', minSavings: 99 }); check('A-17 "Remove all" removes the comment too, also from a kept photo', r.status === 'done' && !has(r.dest, 'my own comment') && !has(r.dest, 'THERMALDATA'), r.error || ''); }
    // edited while it is being processed
    { const f = put('edit.jpg', jpg), edited = inject(jpg, seg(0xfe, Buffer.from('EDITED'))); let did = false;
      const res = (await m.runBatch([{ path: f, size: jpg.length, rel: '' }], { ...O, outputMode: 'overwrite' }, null, (d) => { if (!did && /Jpegli/.test(d.stage || '')) { did = true; fs.writeFileSync(f, edited); } })).results[0];
      check('A-13 a photo edited meanwhile is not replaced by its old version', did && res.status === 'error' && /changed by another program/.test(res.error) && fs.readFileSync(f).equals(edited) && !fs.existsSync(path.join(BINDIR, 'edit.jpg')) && !fs.readdirSync(T).some((x) => /pixelpress-part/.test(x)), res.error); }
    { const f = put('stale.jpg', jpg); r = (await m.runBatch([{ path: f, size: 10, rel: '' }], O, path.join(T, 'stale'), () => {})).results[0]; check('A-24 an outdated size in the list does not change the decision', r.status === 'done' && !r.keptOriginal && r.srcSize === jpg.length); }
    // a copy that arrives damaged at the destination must never take the original's place
    { const f = put('net.jpg', jpg), cp0 = fs.promises.copyFile; fs.promises.copyFile = async (a, b, ...x) => { await cp0.call(fs.promises, a, b, ...x); if (/pixelpress-part$/.test(b)) { const d = fs.readFileSync(b); d[d.length >> 1] ^= 1; fs.writeFileSync(b, d); } };
      r = await go(f, { outputMode: 'overwrite' }); fs.promises.copyFile = cp0;
      check('T-01 one wrong bit in the copy: refused, original in place, nothing left behind', r.status === 'error' && /not identical/.test(r.error) && fs.readFileSync(f).equals(jpg) && !fs.readdirSync(T).some((x) => /pixelpress-part/.test(x)), r.error || ''); }
    // ---- T-02..T-07: safety nets whose removal the quick suites did not notice (found by fault injection)
    { let e1 = '', e2 = ''; const p = path.join(T, 'b.jpg'); try { await S.verifyOutput(p, { w: big.w, h: big.h }); } catch (x) { e1 = x.message; } try { await S.verifyOutput(p, { w: big.w - 1, h: big.h }); } catch (x) { e2 = x.message; } check('T-02 an output with the wrong picture size is refused', e1 === '' && /expected/.test(e2), e2); }
    { const U = path.join(T, 'u.json'); process.env.PIXELPRESS_UNDO = U; const old = JSON.stringify({ when: 1, entries: [{ kind: 'output', dest: 'x' }] }); fs.writeFileSync(U, old); fs.mkdirSync(`${U}.${process.pid}.tmp`);
      const a = S.saveUndo({ when: 2, entries: [] }), kept = fs.existsSync(U) && fs.readFileSync(U, 'utf8') === old; fs.mkdirSync(`${U}.${process.pid}.tmp`, { recursive: true }); const b = S.saveUndo({ when: 2, entries: [] }, { retireOnFail: true });
      check('T-03 Undo record that cannot be saved: the older batch never poses as the last one', a === false && kept && b === false && !fs.existsSync(U)); delete process.env.PIXELPRESS_UNDO; }
    { spawnSync(tool('cjpegli'), ['b.png', 'small.jpg', '-q', '35'], { cwd: T }); r = await go(path.join(T, 'small.jpg'), { target: 95, skipBelowQuality: 0, minSavings: 5, resize: { mode: 'percent', value: 97 } }); const d = r.dest && M.imageDims(fs.readFileSync(r.dest));
      check('T-04 a resize is carried out even when the file does not get smaller', r.status === 'done' && !r.keptOriginal && d.w === Math.round(big.w * 0.97) && r.newSize > r.srcSize, `${r.srcSize} -> ${r.newSize} ${r.error || ''}`); }
    const cancelAt = async (file, re, opts, name) => { const out = path.join(T, 'c' + ++seq); let hit = false; const res = await m.runBatch([{ path: file, size: 1, rel: '' }], { ...O, ...opts }, out, (d) => { if (!hit && re.test(d.stage || '')) { hit = true; setTimeout(() => m.cancelBatch(), 5); } }); const left = fs.existsSync(out) ? fs.readdirSync(out) : [];
      check(name, hit && res.results[0].status === 'queued' && !left.length, `${hit} ${res.results[0].status} ${left}`); };
    if (BIN && BIN.ppscore && BIN.mozcjpeg) {
      const f = put('hard.jpg', jpg);
      r = await go(f, { speed: 'fast', target: 80, grainMin: 0.99999 }); check('T-05 a result below the selected quality is never saved', r.status === 'done' && (r.keptOriginal || r.lossless) && /below the quality target - rejected/.test(r.errors.join()), r.error || r.errors.join());
      r = await go(f, { speed: 'balanced', target: 80, baMax: 0.01, formats: { jpegli: true } }); check('T-06 a result over the Butteraugli limit is never saved', r.status === 'done' && (r.keptOriginal || r.lossless) && /Butteraugli/.test(r.errors.join()), r.error || r.errors.join());
      await cancelAt(f, /MozJPEG q/, { speed: 'balanced', target: 80 }, 'T-07 Stop during the comparison: the photo is left for the next run');
    }
    if (BIN && process.platform !== 'win32') {
      const sh = (n, t) => { const p = path.join(T, n); fs.writeFileSync(p, '#!/bin/sh\n' + t + '\n', { mode: 0o755 }); return p; };
      fs.copyFileSync(path.join(T, 'small.jpg'), path.join(T, 'other.jpg'));
      R.initRuntime({ binmap: { ...BIN, jpegtran: sh('fakejt', `cp "${T}/other.jpg" ll_core.jpg`) } });
      r = await go(path.join(T, 'plain.jpg'), { mode: 'lossless' }); check('T-08 a "lossless" repack with other pixels is not used', r.status === 'done' && r.keptOriginal && fs.readFileSync(r.dest).equals(fs.readFileSync(path.join(T, 'plain.jpg'))), JSON.stringify(r.errors || r.error));
      R.initRuntime({ binmap: { ...BIN, jpegtran: sh('slowjt', 'exec sleep 5') } });
      await cancelAt(path.join(T, 'plain.jpg'), /Lossless repack/, { mode: 'lossless' }, 'T-07 Stop during the lossless repack: the photo is left for the next run');
      R.initRuntime({ binmap: BIN });
    }
    // every output format is decoded before it may replace anything
    for (const [e, enc] of [['webp', ['cwebp', ['-quiet', 'b.png', '-o', 'v.webp']]], ['avif', ['avifenc', ['-s', '10', 'b.png', 'v.avif']]], ['jxl', ['cjxl', ['b.png', 'v.jxl', '-e', '1', '--quiet']]], ['png', null]]) {
      if (enc) { if (!(BIN ? BIN[enc[0]] : R.hasBin(enc[0]))) { skipped++; console.log('SKIP ' + e); continue; } spawnSync(tool(enc[0]), enc[1], { cwd: T }); }
      const good = fs.readFileSync(path.join(T, enc ? 'v.' + e : 'b.png')), gp = put('good.' + e, good), cp = put('cut.' + e, good.subarray(0, Math.floor(good.length * 0.6))); let a = 'ok', b = 'accepted'; try { await S.verifyOutput(gp); } catch (x) { a = x.message; } try { await S.verifyOutput(cp); } catch { b = 'refused'; }
      check(`A-18 ${e.toUpperCase()} output: whole file accepted, cut file refused`, a === 'ok' && b === 'refused', `${a}, ${b}`);
    }
  }
  fs.rmSync(T, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed${skipped ? `, ${skipped} skipped` : ''}`); process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL crashed ' + (e && e.stack || e)); process.exit(1); });
