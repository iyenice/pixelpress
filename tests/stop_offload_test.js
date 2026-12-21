// Stop button, decode workers, large Undo and the lossless-repack shortcut.
// Run: PIXELPRESS_BINMAP=... node tests/stop_offload_test.js
const Module = require('module'), fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-stop-'));
const handlers = {};
const fake = { app: { isPackaged: false, whenReady: () => new Promise(() => {}), on() {} }, BrowserWindow: function () {}, ipcMain: { handle(n, f) { handlers[n] = f; } }, dialog: {},
  shell: { trashItem: async (p) => fs.rmSync(p) }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) } };
const load = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? fake : load.call(this, r, ...a); };
Object.assign(process.env, { PIXELPRESS_TEST: '1', PIXELPRESS_UNDO: path.join(T, 'undo.json'), PIXELPRESS_RECYCLE: path.join(T, 'bin'), PIXELPRESS_JOURNAL: path.join(T, 'journal.log') });
const SRC = path.join(__dirname, '..', 'src');
const m = require(path.join(SRC, 'main.js'));
const R = require(path.join(SRC, 'engine', 'runtime.js')), off = require(path.join(SRC, 'engine', 'offload.js')), heic = require(path.join(SRC, 'heic.js'));
const S = require(path.join(SRC, 'engine', 'safety.js')), C = require(path.join(SRC, 'engine', 'codecs.js'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
let pass = 0, fail = 0;
const check = (name, ok, d = '') => { ok ? pass++ : fail++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (d ? '  ' + d : '')); };
const need = (n) => path.join(__dirname, 'corpus', n);
const BIN = process.env.PIXELPRESS_BINMAP ? JSON.parse(process.env.PIXELPRESS_BINMAP) : null;

(async () => {
  const big0 = Buffer.from(Array.from({ length: 9000 }, (_, i) => (i * 31) & 255));
  check('PNG checksum: built-in and fallback agree', !require('zlib').crc32 || (require('zlib').crc32(big0) === heic.crc32js(big0) && require('zlib').crc32(big0, 77) === heic.crc32js(big0, 77)));
  // ---- worker threads: same result as in the main process
  const w = 64, h = 48, rgba = Buffer.alloc(w * h * 4); for (let i = 0; i < rgba.length; i++) rgba[i] = i % 4 === 3 ? 255 : (i * 7) & 255;
  const raster = { rgba, width: w, height: h, hasAlpha: false, icc: null, exifTiff: null, xmp: null };
  const a = await off.rasterToInput(raster), b = heic.rasterToInput(raster);
  check('worker writes the same work files as the main process', sha(a.png) === sha(b.png) && sha(a.ppm) === sha(b.ppm) && Buffer.isBuffer(a.png));
  check('the PPM is left out when nothing reads it', (await off.rasterToInput({ ...raster, needPpm: false })).ppm === null);
  let msg = ''; try { await off.heicDecode(Buffer.from('not a photo at all, just text')); } catch (e) { msg = e.message; }
  check('a damaged HEIC is an ordinary error', /HEIC|image/i.test(msg), msg);
  if (fs.existsSync(need('heic_12mp.heic'))) {
    const head = fs.readFileSync(need('heic_12mp.heic'));
    const x = await off.heicDecode(head), y = await heic.heicDecode(head);
    check('HEIC decoded in a worker (after a failed one) has the same pixels, size and profile', sha(x.rgba) === sha(y.rgba) && x.width === y.width && sha(x.icc || '') === sha(y.icc || '') && sha(x.exifTiff || '') === sha(y.exifTiff || ''));
    const p = off.heicDecode(head).then(() => 'finished', (e) => e.message);
    const t = Date.now(); setTimeout(() => R.setStopping(true), 60); const r = await p; R.setStopping(false);
    check('Stop ends a running decode at once', /Stopped/.test(r) && Date.now() - t < 400, `${r}, ${Date.now() - t} ms`);
    check('decoding works again after Stop', (await off.heicDecode(head)).width === y.width);
  }

  // ---- Stop
  handlers.cancel();
  check('Stop with no batch running changes nothing', !R.isStopping());
  R.setStopping(true);
  const r0 = await R.run('djpeg', ['-version'], T), r1 = await R.run('djpeg', ['-version'], T, 1000, true);
  R.setStopping(false);
  check('while stopping no new encoder starts, but finishing steps still run', r0.err === 'stopped' && r1.err !== 'stopped');
  if (BIN && fs.existsSync(need('iphone17_12mp.jpg'))) {
    const names = ['iphone17_12mp.jpg', 'nikon_gps.jpg', 'iptc_xmp.jpg', 'iphone17_gainmap_24mp.jpg', 'heic_12mp.heic'].map(need).filter((f) => fs.existsSync(f));
    const files = [0, 1, 2].flatMap((k) => names.map((f, i) => { const p = path.join(T, `in${k}_${i}${path.extname(f)}`); fs.copyFileSync(f, p); return { path: p, size: fs.statSync(p).size, rel: '' }; }));
    const before = files.map((f) => sha(fs.readFileSync(f.path)));
    const O = { mode: 'smart', speed: 'balanced', target: 80, formats: { jpegli: true, mozjpeg: true }, compatMargin: 10, autoRotate: true, keepDates: true, threads: 6, oxipngLevel: 2, outputMode: 'folder', progressive: true, minSavings: 5, skipBelowQuality: 75, heicAlwaysConvert: true };
    let t = 0; const run = m.runBatch(files, O, path.join(T, 'out'), () => {});
    setTimeout(() => { t = Date.now(); handlers.cancel(); }, 1500);
    const res = await run, ms = Date.now() - t;
    const doneN = res.results.filter((x) => x && x.status === 'done').length, errN = res.results.filter((x) => x && x.status === 'error').length;
    const outs = fs.existsSync(path.join(T, 'out')) ? fs.readdirSync(path.join(T, 'out')) : [];
    check('Stop during checked batches ends quickly', t > 0 && ms < 2000, `${ms} ms`);
    check('a photo whose check was cut short is not reported as done or failed', errN === 0 && outs.length === doneN && !outs.some((n) => /pixelpress-/.test(n)), `${doneN} done, ${errN} failed, ${outs.length} files`);
    check('originals are unchanged after Stop', files.every((f, i) => sha(fs.readFileSync(f.path)) === before[i]));
    const again = await m.runBatch(files.slice(0, 1), { ...O, speed: 'instant' }, path.join(T, 'out2'), () => {});
    check('the next batch runs normally', again.results[0].status === 'done' && !again.cancelled);

    // ---- "Also copy photos that can't be made smaller" switched off
    const kd = path.join(T, 'kept'); fs.mkdirSync(kd); const kp = path.join(kd, 'a.jpg'); fs.copyFileSync(files[0].path, kp);
    const kf = [{ path: kp, size: fs.statSync(kp).size, rel: '' }], hash0 = sha(fs.readFileSync(kp)), KO = { ...O, speed: 'instant', outputMode: 'sub', minSavings: 99, losslessFallback: false };
    const k1 = (await m.runBatch(kf, KO, null, () => {})).results[0];
    check('kept photo is copied by default', k1.keptOriginal && k1.dest !== kp && sha(fs.readFileSync(k1.dest)) === hash0);
    fs.rmSync(path.join(kd, 'compressed'), { recursive: true });
    const k2r = await m.runBatch(kf, { ...KO, copyKept: false }, null, () => {}), k2 = k2r.results[0];
    check('copies off: kept photo stays where it is, no folder and nothing to undo', k2.status === 'done' && k2.keptOriginal && k2.dest === kp && fs.readdirSync(kd).join() === 'a.jpg' && k2r.undoable === 0 && sha(fs.readFileSync(kp)) === hash0);
    const k3 = (await m.runBatch(kf, { ...KO, minSavings: 5, copyKept: false }, null, () => {})).results[0];
    check('copies off: a photo that gets smaller is still written', k3.status === 'done' && !k3.keptOriginal && fs.readdirSync(path.join(kd, 'compressed')).join() === 'a.jpg');
    check('command line: --skip-kept', m.parseCli(['a.jpg', '--skip-kept']).opts.copyKept === false && m.parseCli(['a.jpg']).opts.copyKept === true);

    // ---- the original is read once, and the shared copy in memory is never altered
    const rd = path.join(T, 'reads'); fs.mkdirSync(rd);
    const readFile0 = fs.promises.readFile; let reads = 0; const seen = new Map();
    fs.promises.readFile = async (p, ...x) => { const b = await readFile0.call(fs.promises, p, ...x); if (String(p).startsWith(rd + path.sep)) { reads++; seen.set(p, b); } return b; };
    const kinds = [{}, { minSavings: 99 }, { metadata: 'none', minSavings: 99 }, { metadata: 'no-location' }, { resize: { mode: 'long', value: 900 } }, { skipBelowQuality: 100, metadata: 'no-location' }];
    let most = 0, altered = 0;
    for (const x of kinds) for (const f of names) {
      const p = path.join(rd, 'r' + path.extname(f)); fs.copyFileSync(f, p); reads = 0; seen.clear();
      await m.runBatch([{ path: p, size: fs.statSync(p).size, rel: '' }], { ...O, speed: 'instant', ...x }, path.join(T, 'reads-out'), () => {});
      most = Math.max(most, reads); if (seen.size && sha(seen.get(p)) !== sha(fs.readFileSync(p))) altered++;
    }
    fs.promises.readFile = readFile0;
    check('each original is read in full only once, whatever the settings', most === 1, `at most ${most}`);
    check('the shared bytes of the original are never changed in memory', altered === 0);

    // ---- power cut that loses the lines which are written but not forced to disk
    for (const mode of ['folder', 'overwrite']) {
      const pd = path.join(T, 'cut-' + mode); fs.mkdirSync(pd); const J = process.env.PIXELPRESS_JOURNAL;
      const pf = names.slice(0, 4).map((f, i) => { const p = path.join(pd, i + path.extname(f)); fs.copyFileSync(f, p); return { path: p, size: fs.statSync(p).size, rel: '' }; });
      const h0 = pf.map((f) => sha(fs.readFileSync(f.path))); let saved = '', n = 0;
      const trash0 = fake.shell.trashItem, bdir = path.join(T, 'bin', 'S-9'); fs.mkdirSync(bdir, { recursive: true });
      fake.shell.trashItem = async (p) => { const nm = Buffer.from(p + '\0', 'utf16le'), k = Buffer.alloc(28 + nm.length); k.writeBigInt64LE(2n, 0); k.writeBigInt64LE(BigInt(fs.statSync(p).size), 8); k.writeBigInt64LE(BigInt(Date.now() + 11644473600000) * 10000n, 16); k.writeInt32LE(nm.length / 2, 24); nm.copy(k, 28); const id = mode + path.basename(p); fs.writeFileSync(path.join(bdir, '$I' + id), k); fs.renameSync(p, path.join(bdir, '$R' + id)); };
      await m.runBatch(pf, { ...O, speed: 'instant', outputMode: mode, copyKept: true }, path.join(T, 'cut-out'), (d) => { if (d.status === 'done' && ++n === pf.length) saved = fs.readFileSync(J, 'utf8'); });
      fs.writeFileSync(J, saved.split('\n').filter((l) => !/"ev":"(undo|done)"/.test(l)).join('\n')); fs.rmSync(process.env.PIXELPRESS_UNDO, { force: true });
      const rec = S.journalRecover(), un = await m.undoLastBatch(); fake.shell.trashItem = trash0;
      const left = fs.existsSync(path.join(T, 'cut-out')) ? fs.readdirSync(path.join(T, 'cut-out')).length : 0;
      check(`power cut, ${mode}: Undo is rebuilt without the unforced lines`, n === pf.length && rec && rec.undoable > 0 && un.ok && !un.failed.length && left === 0 && pf.every((f, i) => sha(fs.readFileSync(f.path)) === h0[i]), JSON.stringify({ undoable: rec && rec.undoable, ...un }));
    }
    fs.rmSync(path.join(T, 'bin'), { recursive: true, force: true });

    // ---- lossless repack: a result that is too small a saving is dropped before the slow proof
    const dir = fs.mkdtempSync(path.join(T, 'll-')); const src = need('iphone17_12mp.jpg'), size = fs.statSync(src).size;
    const full = await C.losslessRepack(src, dir, {});
    R.resetProfile();
    const none = await C.losslessRepack(src, dir, { minLosslessSavings: 99 }, size);
    check('repack that saves too little is skipped without the full decode', full && none === null && !R.getProfile().djpeg, JSON.stringify(R.getProfile()));
    const same = await C.losslessRepack(src, dir, { minLosslessSavings: 0 }, full.size + 1);
    check('repack that saves enough is still proven and returned', same && same.size === full.size && /djpeg/.test(JSON.stringify(R.getProfile())));
  }

  if (!BIN) console.log('SKIP whole-batch checks (Stop, kept photos, power cut, repack): encoders not available (set PIXELPRESS_BINMAP)');
  // ---- Undo of a large batch reads the Recycle Bin once
  const bin = path.join(T, 'bin', 'S-1'), photos = path.join(T, 'photos'); fs.mkdirSync(bin, { recursive: true }); fs.mkdirSync(photos);
  const when = Date.now(), entries = [], N = 1500;
  const info = (src, size, at) => { const n = Buffer.from(src + '\0', 'utf16le'), k = Buffer.alloc(28 + n.length); k.writeBigInt64LE(2n, 0); k.writeBigInt64LE(BigInt(size), 8); k.writeBigInt64LE(BigInt(at + 11644473600000) * 10000n, 16); k.writeInt32LE(n.length / 2, 24); n.copy(k, 28); return k; };
  for (let i = 0; i < N; i++) {
    const src = path.join(photos, `IMG_${i}.JPG`), body = 'original ' + i; fs.writeFileSync(src, 'new');
    fs.writeFileSync(path.join(bin, `$I${i}.JPG`), info(src, body.length, when)); fs.writeFileSync(path.join(bin, `$R${i}.JPG`), body);
    entries.push({ kind: 'replace', src, dest: src, backup: null, srcSize: body.length, outSize: 3 });
  }
  // an older and a wrong-size record of the same photo must not be chosen
  const s0 = entries[0].src;
  fs.writeFileSync(path.join(bin, '$Iold.JPG'), info(s0, entries[0].srcSize, when - 3600e3)); fs.writeFileSync(path.join(bin, '$Rold.JPG'), 'older one!');
  fs.writeFileSync(path.join(bin, '$Ibad.JPG'), info(s0, 3, when + 5000)); fs.writeFileSync(path.join(bin, '$Rbad.JPG'), 'bad');
  S.saveUndo({ when, mode: 'overwrite', entries });
  const rf0 = fs.promises.readFile; let recReads = 0; fs.promises.readFile = (p, ...x) => { if (/[\\/]\$I[^\\/]*$/.test(String(p))) recReads++; return rf0.call(fs.promises, p, ...x); };
  const t1 = Date.now(), u = await m.undoLastBatch(), ms1 = Date.now() - t1; fs.promises.readFile = rf0;
  check(`Undo of ${N} replaced photos restores each original`, u.restored === N && !u.failed.length && entries.every((e, i) => fs.readFileSync(e.src, 'utf8') === 'original ' + i));
  check('Undo reads each Recycle Bin record once, not once per photo', recReads === N + 2, `${recReads} reads, ${ms1} ms`);
  check('other Recycle Bin items are left alone', fs.readdirSync(bin).sort().join() === '$Ibad.JPG,$Iold.JPG,$Rbad.JPG,$Rold.JPG');

  // ---- folder listing keeps its order
  const big = path.join(T, 'big'); fs.mkdirSync(path.join(big, 'b_sub'), { recursive: true });
  for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(big, `a${String(i).padStart(3, '0')}.jpg`), 'x'); fs.writeFileSync(path.join(big, 'b_sub', 'z.jpg'), 'x'); fs.writeFileSync(path.join(big, 'c.jpg'), 'x'); fs.writeFileSync(path.join(big, 'note.txt'), 'x');
  const l = await S.expandPaths([big]);
  check('folder listing: every photo once, in folder order', l.length === 102 && l.map((f) => path.basename(f.path)).join() === fs.readdirSync(big).flatMap((n) => (n === 'b_sub' ? ['z.jpg'] : n.endsWith('.jpg') ? [n] : [])).join());

  fs.rmSync(T, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL crashed ' + (e && e.stack || e)); process.exit(1); });
