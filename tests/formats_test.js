// WebP, AVIF, JPEG XL and PNG results: camera data, colour profile, location removal, turning, animation.
// Needs the encoders (PIXELPRESS_BINMAP or bin/); it says SKIP without them. The container units run always.
const Module = require('module'), fs = require('fs'), path = require('path'), os = require('os'), zlib = require('zlib'), { spawnSync } = require('child_process');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-formats-'));
const fake = { app: { isPackaged: false, getPath: () => T, whenReady: () => new Promise(() => {}), on() {} }, BrowserWindow: function () {}, ipcMain: { handle() {} }, dialog: {}, shell: { trashItem: async (p) => fs.rmSync(p) }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) } };
const load = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? fake : load.call(this, r, ...a); };
process.env.PIXELPRESS_TEST = '1';
const SRC = path.join(__dirname, '..', 'src'), m = require(path.join(SRC, 'main.js')), I = require(path.join(SRC, 'engine', 'inputs')), M = require(path.join(SRC, 'engine', 'media')), R = require(path.join(SRC, 'engine', 'runtime')), heic = require(path.join(SRC, 'heic.js'));
let pass = 0, fail = 0; const check = (n, ok, d = '') => { ok ? pass++ : fail++; console.log((ok ? 'PASS ' : 'FAIL ') + n + (ok || !d ? '' : '  ' + d)); };
const chunk = (t, d) => { const h = Buffer.alloc(8), c = Buffer.alloc(4), b = Buffer.concat([Buffer.from(t, 'latin1'), d]); h.writeUInt32BE(d.length, 0); h.write(t, 4, 'latin1'); c.writeUInt32BE(zlib.crc32(b), 0); return Buffer.concat([h, d, c]); };
const pngChunks = (b) => { const o = []; for (let i = 8; i + 12 <= b.length;) { const n = b.readUInt32BE(i); o.push([b.toString('latin1', i + 4, i + 8), b.subarray(i + 8, i + 8 + n)]); i += 12 + n; } return o; };
/** JPEG XL may store its camera data and XMP compressed ("brob" boxes): add them unpacked. */
const plain = (b) => { const o = [b]; if (b.length > 12 && b.toString('latin1', 4, 8) === 'JXL ') for (let i = 0; i + 8 <= b.length;) { const n = b.readUInt32BE(i) || b.length - i; if (b.toString('latin1', i + 4, i + 8) === 'brob') o.push(zlib.brotliDecompressSync(b.subarray(i + 12, i + n))); if (n < 8) break; i += n; } return Buffer.concat(o); };
/** Camera data with a maker, a turn and a GPS position (41 deg 7654321/100000 min). */
function exif(turn, gps = true) {
  const b = Buffer.alloc(150); b.write('II*\0', 0, 'latin1'); b.writeUInt32LE(8, 4); const n = gps ? 3 : 2; b.writeUInt16LE(n, 8);
  const e = (k, tag, type, cnt, v) => { const p = 10 + k * 12; b.writeUInt16LE(tag, p); b.writeUInt16LE(type, p + 2); b.writeUInt32LE(cnt, p + 4); b.writeUInt32LE(v, p + 8); };
  e(0, 0x010f, 2, 10, 130); e(1, 0x0112, 3, 1, turn); if (gps) e(2, 0x8825, 4, 1, 60); b.write('CanonTest\0', 130, 'latin1');
  if (gps) { b.writeUInt16LE(1, 60); b.writeUInt16LE(2, 62); b.writeUInt16LE(5, 64); b.writeUInt32LE(3, 66); b.writeUInt32LE(90, 70); [41, 1, 7654321, 100000, 0, 1].forEach((v, i) => b.writeUInt32LE(v, 90 + i * 4)); }
  return b;
}
const GPS = Buffer.alloc(8); GPS.writeUInt32LE(7654321, 0); GPS.writeUInt32LE(100000, 4);
const xmp = (loc) => Buffer.from(`<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmp:Label="KeepMe"${loc ? ' exif:GPSLatitude="41,9.87654N"' : ''}/></rdf:RDF></x:xmpmeta>`);
const icc = Buffer.alloc(200); icc.writeUInt32BE(200, 0);
// noise, so that a PNG of it is larger than any lossy result
let seed = 7; const rnd = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
const W = 320, Ht = 200, px = Buffer.alloc(W * Ht * 3); for (let y = 0; y < Ht; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) px[(y * W + x) * 3 + c] = 120 + 60 * Math.sin((x + c * 50) / 19) + (rnd() & 31);
const png = (meta) => heic.encodePNGraw(W, Ht, 3, px, null, 1, meta);

(async () => {
  // ---- the WebP container (a 1 x 1 lossless picture)
  const tiny = Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64');
  const w = I.webpWithMeta(tiny, { icc, exifTiff: exif(1), xmp: xmp(false) }), c = I.riffChunks(w);
  check('WebP: profile, camera data and XMP are added', c.ICCP.equals(icc) && c.EXIF.equals(exif(1)) && c['XMP '].equals(xmp(false)) && c.VP8X[0] === ((0x20 | 0x08 | 0x04) | (tiny[24] & 0x10 ? 0x10 : 0)) && w.readUInt32LE(4) === w.length - 8 && w.length % 2 === 0, JSON.stringify([...c.VP8X]));
  check('WebP: the picture data is unchanged, the size is right', c.VP8L.equals(I.riffChunks(tiny).VP8L) && I.webpDims(w).w === 1 && I.webpDims(w).h === 1);
  check('WebP: nothing to add leaves a plain file alone', I.webpWithMeta(tiny, {}) === tiny);
  let threw = false; try { I.webpWithMeta(Buffer.from('nonsense'), {}); } catch { threw = true; } check('WebP: anything else is refused', threw);
  const p1 = heic.pngWithMeta(png(null), { exifTiff: exif(1), xmp: xmp(false) }); check('PNG: camera data goes right after the header', pngChunks(p1).map((x) => x[0]).join().startsWith('IHDR,eXIf,iTXt'));

  const map = process.env.PIXELPRESS_BINMAP ? JSON.parse(process.env.PIXELPRESS_BINMAP) : null, has = (n) => (map ? !!map[n] : R.hasBin(n)), tool = (n) => (map ? map[n] : R.exe(n));
  if (!['cjpegli', 'djpeg', 'jpegtran', 'cwebp', 'dwebp', 'avifenc', 'avifdec', 'cjxl', 'djxl', 'oxipng'].every(has)) console.log('SKIP whole runs (no encoders here)');
  else {
    const put = (n, b) => { const f = path.join(T, n); fs.writeFileSync(f, b); return f; };
    put('p.png', png(null)); spawnSync(tool('cjpegli'), ['p.png', 'p.jpg', '-q', '95'], { cwd: T }); const J = fs.readFileSync(path.join(T, 'p.jpg'));
    const jpg = (turn) => M.transplantJpegMetadata([I.exifSegOf(exif(turn)), I.xmpSegOf(xmp(true))], J);
    const src = { jpg: put('a.jpg', jpg(1)), png: put('b.png', png({ exifTiff: exif(1), xmp: xmp(true) })) }; let n = 0;
    const go = async (file, fmt, o = {}) => (await m.runBatch([{ path: file, size: 1, rel: '' }], { mode: 'smart', speed: 'instant', target: 85, formats: { [fmt]: true }, compatMargin: 0, pngLossy: true, autoRotate: true, outputMode: 'folder', progressive: true, threads: 1, avifSpeed: 9, oxipngLevel: 1, minSavings: 0, skipBelowQuality: 0, metadata: 'all', copyKept: true, resize: { mode: 'none' }, ...o }, path.join(T, 'o' + ++n), () => {})).results[0];
    for (const kind of ['jpg', 'png']) for (const fmt of ['webp', 'avif', 'jxl']) for (const metadata of ['all', 'no-location', 'none']) {
      const r = await go(src[kind], fmt, { metadata }), b = r.ok ? plain(fs.readFileSync(r.dest)) : Buffer.alloc(0), got = { file: r.ok && r.dest.endsWith('.' + fmt), camera: b.includes('CanonTest'), xmp: b.includes('KeepMe'), place: b.includes(GPS) || b.includes('9.87654') };
      check(`${kind} to ${fmt}, metadata ${metadata}`, got.file && got.camera === (metadata !== 'none') && got.xmp === (metadata !== 'none') && got.place === (metadata === 'all'), JSON.stringify([got, r.error || r.errors, (r.candidates || []).map((x) => [x.label, x.size])]));
    }
    // PNG that stays a PNG
    const gama = chunk('gAMA', Buffer.from([0, 0, 0xb1, 0x8f])), full = png({ exifTiff: exif(6), xmp: xmp(true) }), withGama = put('c.png', Buffer.concat([full.subarray(0, 33), chunk('iCCP', Buffer.concat([Buffer.from('p\0\0', 'latin1'), zlib.deflateSync(icc)])), gama, chunk('tEXt', Buffer.from('Comment\0secret', 'latin1')), full.subarray(33)]));
    let r = await go(withGama, 'jpegli', { pngLossy: false, metadata: 'none' }), k = pngChunks(fs.readFileSync(r.dest)), ids = k.map((x) => x[0]);
    check('PNG, remove all: colour profile and gamma stay, notes and camera data go', ids.includes('iCCP') && ids.includes('gAMA') && !fs.readFileSync(r.dest).includes('secret') && !fs.readFileSync(r.dest).includes('CanonTest') && !ids.includes('iTXt'), ids.join());
    check('PNG, remove all: it is still shown the right way up', ids.includes('eXIf') && I.exifOrientation(k.find((x) => x[0] === 'eXIf')[1]) === 6);
    r = await go(withGama, 'jpegli', { pngLossy: false, metadata: 'no-location' }); const nl = fs.readFileSync(r.dest);
    check('PNG, remove location: only the location goes from camera data and XMP', nl.includes('CanonTest') && nl.includes('KeepMe') && !nl.includes(GPS) && !nl.includes('9.87654'));
    const clean = put('d.png', heic.encodePNGraw(W, Ht, 3, px, null, 1, { exifTiff: exif(1, false), xmp: xmp(false) })); r = await go(clean, 'jpegli', { pngLossy: false, metadata: 'no-location' });
    check('PNG without a location keeps everything', fs.readFileSync(r.dest).includes('CanonTest') && fs.readFileSync(r.dest).includes('KeepMe'));
    // animated PNG: two frames
    const fc = (seq) => { const b = Buffer.alloc(26); b.writeUInt32BE(seq, 0); b.writeUInt32BE(W, 4); b.writeUInt32BE(Ht, 8); b.writeUInt16BE(1, 20); b.writeUInt16BE(5, 22); return chunk('fcTL', b); }, s4 = Buffer.alloc(4); s4.writeUInt32BE(2, 0);
    const base = pngChunks(png(null)), idat = base.find((x) => x[0] === 'IDAT')[1], ac = Buffer.alloc(8); ac.writeUInt32BE(2, 0);
    const anim = put('e.png', Buffer.concat([png(null).subarray(0, 8), chunk('IHDR', base[0][1]), chunk('acTL', ac), chunk('tEXt', Buffer.from('Comment\0secret', 'latin1')), fc(0), chunk('IDAT', idat), fc(1), chunk('fdAT', Buffer.concat([s4, idat])), chunk('IEND', Buffer.alloc(0))]));
    for (const [mode, fmt] of [['smart', 'webp'], ['lossless', 'webp'], ['lossless', 'jxl']]) { r = await go(anim, fmt, { mode, metadata: 'none' }); ids = r.ok ? pngChunks(fs.readFileSync(r.dest)).map((x) => x[0]) : []; check(`animated PNG stays animated (${mode}, ${fmt} on)`, r.ok && r.dest.endsWith('.png') && ids.includes('acTL') && ids.includes('fdAT'), JSON.stringify([r.error, ids])); }
    // 16-bit gray PNG
    const g = Buffer.alloc((W * 2 + 1) * Ht); for (let y = 0; y < Ht; y++) for (let x = 0; x < W; x++) g.writeUInt16BE(Math.round((x * 65535) / W), y * (W * 2 + 1) + 1 + x * 2);
    const ih = Buffer.from(base[0][1]); ih[8] = 16; ih[9] = 0; r = await go(put('g.png', Buffer.concat([png(null).subarray(0, 8), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(g)), chunk('IEND', Buffer.alloc(0))])), 'avif');
    check('16-bit gray PNG is not given to the AVIF encoder (it would turn white)', r.ok && r.dest.endsWith('.png'), JSON.stringify([r.dest, r.error]));
  }
  fs.rmSync(T, { recursive: true, force: true }); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL unexpected', e); process.exit(1); });
