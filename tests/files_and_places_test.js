// Which files are taken, what "Remove location" catches, and what happens when a drive is not connected.
// Part B needs the encoders (PIXELPRESS_BINMAP or bin/); it says SKIP without them.
const Module = require('module'), fs = require('fs'), path = require('path'), os = require('os'), { spawnSync } = require('child_process');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-files-')), BIN = path.join(T, 'recycled'); fs.mkdirSync(BIN);
const H = {}; let saveTo = null, awake = 0, maxAwake = 0;
const fake = { app: { isPackaged: false, getPath: () => T, whenReady: () => new Promise(() => {}), on() {} }, BrowserWindow: function () {}, ipcMain: { handle(n, f) { H[n] = f; } }, dialog: { showSaveDialog: async () => saveTo },
  powerSaveBlocker: { start() { maxAwake = Math.max(maxAwake, ++awake); return 7; }, stop() { awake--; } }, shell: { trashItem: async (p) => fs.renameSync(p, path.join(BIN, path.basename(p))) }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) } };
const load = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? fake : load.call(this, r, ...a); };
process.env.PIXELPRESS_TEST = '1'; process.env.PIXELPRESS_UNDO = path.join(T, 'undo.json'); process.env.PIXELPRESS_JOURNAL = path.join(T, 'journal.log');
const SRC = path.join(__dirname, '..', 'src'), m = require(path.join(SRC, 'main.js')), I = require(path.join(SRC, 'engine', 'inputs')), R = require(path.join(SRC, 'engine', 'runtime')), S = require(path.join(SRC, 'engine', 'safety')), heic = require(path.join(SRC, 'heic.js'));
let pass = 0, fail = 0; const check = (n, ok, d = '') => { ok ? pass++ : fail++; console.log((ok ? 'PASS ' : 'FAIL ') + n + (ok || !d ? '' : '  ' + d)); };
const put = (p, b = 'x') => { const f = path.join(T, ...p.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, b); return f; };
const names = (list, base) => list.map((f) => path.relative(base, f.path).split(path.sep).join('/')).sort();
const tree = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(path.join(d, e.name)).map((x) => e.name + '/' + x) : [e.name])).sort() : []);
const xmpSeg = (body) => { const x = Buffer.from('http://ns.adobe.com/xap/1.0/\0' + body, 'latin1'), h = Buffer.from([0xff, 0xe1, 0, 0]); h.writeUInt16BE(x.length + 2, 2); return Buffer.concat([h, x]); };
/** Runs fn while everything below `dir`, and the root of the drive, looks disconnected. */
async function offline(dir, fn) { const real = fs.existsSync, root = path.parse(path.resolve(T)).root; fs.existsSync = (p) => (String(p) === root || String(p).startsWith(dir) ? false : real(p)); try { return await fn(); } finally { fs.existsSync = real; } }

(async () => {
  // ---- which files are taken
  for (const f of ['$RECYCLE.BIN/S-1/$RABC.jpg', 'System Volume Information/x.jpg', '@eaDir/a.jpg/SYNOPHOTO_THUMB_XL.jpg', '#recycle/old.jpg', '.Trashes/t.jpg', '._a.jpg', 'a.JPG', 'sub/b.heic', 'sub/raw.CR3', 'PixelPress originals/c.jpg', 'compressed/d.jpg', 'recycled/e.jpg']) put('take/' + f);
  const got = await m.expandPaths([path.join(T, 'take')]);
  check('system, thumbnail and recycle folders are not searched', JSON.stringify(names(got, path.join(T, 'take'))) === JSON.stringify(['a.JPG', 'recycled/e.jpg', 'sub/b.heic']), JSON.stringify(names(got, path.join(T, 'take'))));
  check('sizes are still read', got.every((f) => f.size === 1));
  check('a system folder added on purpose is taken', (await m.expandPaths([path.join(T, 'take', '#recycle')])).length === 1);
  const isOut = (p, root, out, mode = 'folder') => S.isEarlierOutput({ path: path.join(T, p), root: root && path.join(T, root) }, { outputMode: mode }, path.join(T, out));
  check('a photo in an output folder below the added folder is an earlier result', isOut('p/small/1.jpg', 'p', 'p/small'));
  check('...not when the output folder itself was added', !isOut('p/small/1.jpg', 'p/small', 'p/small'));
  check('...not when single photos were added', !isOut('p/small/1.jpg', '', 'p/small'));
  check('...not for a folder with a longer name', !isOut('p/small2/1.jpg', 'p', 'p/small'));
  check('...not when the output folder is elsewhere or contains the added one', !isOut('p/1.jpg', 'p', 'q') && !isOut('q/p/1.jpg', 'q/p', 'q'));

  // ---- Remove location
  const strip = (body) => { const r = I.applyMetaPolicy([{ marker: 0xe1, buf: xmpSeg(body) }], 'no-location'); return { changed: r.changed, text: r.segs.map((s) => s.buf.toString('latin1')).join('') }; };
  for (const [n, body] of [['DJI attributes', '<d drone-dji:GpsLatitude="+41.045" drone-dji:GpsLongtitude="+41.045" drone-dji:CamReverse="0"/>'], ['DJI elements', '<drone-dji:GpsLatitude>+41.045</drone-dji:GpsLatitude><k drone-dji:CamReverse="0"/>'], ['EXIF spelling', "<d exif:GPSLatitude='41.045' drone-dji:CamReverse=\"0\"/>"]]) {
    const r = strip(body); check(`Remove location: ${n}`, r.changed && !r.text.includes('41.045') && r.text.includes('CamReverse="0"') && !/[\w.]-\s|\w:\s/.test(r.text.slice(30)), r.text);
  }
  check('text without a location is left alone', !strip('<d x:Gradient="1" crs:Tint="4"/>').changed);

  // ---- drive not connected
  const dest = path.join(T, 'drive', 'a.jpg'), part = dest + '.pixelpress-part'; put('drive/a.jpg.pixelpress-part', 'new');
  const journal = (t) => fs.writeFileSync(process.env.PIXELPRESS_JOURNAL, [{ ev: 'start', n: 1, mode: 'overwrite', t }, { ev: 'part', src: dest, dest, part, overwrite: true, srcSize: 9 }, { ev: 'trashed', src: dest, backup: null }].map((x) => JSON.stringify(x)).join('\n') + '\n');
  journal(Date.now()); let r = await offline(path.join(T, 'drive'), () => m.journalRecover());
  check('interrupted batch on a disconnected drive: the record is kept', r.offline === 1 && fs.existsSync(process.env.PIXELPRESS_JOURNAL), JSON.stringify(r));
  r = m.journalRecover(); check('...and the photo is put in place once the drive is back', r.finished === 1 && fs.existsSync(dest) && !fs.existsSync(part) && !fs.existsSync(process.env.PIXELPRESS_JOURNAL), JSON.stringify(r));
  journal(Date.now() - 40 * 86400000); await offline(path.join(T, 'drive'), () => m.journalRecover()); check('...a record older than 30 days is not kept for ever', !fs.existsSync(process.env.PIXELPRESS_JOURNAL));
  const result = put('out/r.jpg', 'result'); const rec = () => fs.writeFileSync(process.env.PIXELPRESS_UNDO, JSON.stringify({ when: Date.now(), mode: 'folder', entries: [{ kind: 'output', dest: result, outSize: 6 }] }));
  rec(); r = await offline(path.join(T, 'out'), () => m.undoLastBatch());
  check('Undo on a disconnected drive reports it and stays possible', r.removed === 0 && r.failed.length === 1 && /not connected/.test(r.failed[0].error) && !!S.undoInfo(), JSON.stringify(r));
  r = await m.undoLastBatch(); check('...and works once the drive is back', r.removed === 1 && !fs.existsSync(result) && !S.undoInfo(), JSON.stringify(r));
  rec(); r = await m.undoLastBatch(); check('a result the user deleted counts as undone', r.removed === 1 && !r.failed.length);

  // ---- HEIC with an HDR layer
  const box = (t, ...b) => { const d = Buffer.concat(b.map((x) => Buffer.from(x, 'latin1'))), h = Buffer.alloc(8); h.writeUInt32BE(d.length + 8, 0); h.write(t, 4, 'latin1'); return Buffer.concat([h, d]); };
  const heif = (extra) => Buffer.concat([box('ftyp', 'heic\0\0\0\0'), box('meta', Buffer.alloc(4), box('hdlr', 'pict' + extra))]);
  check('HDR layer in a HEIC is recognised', heic.heifMetadata(heif('urn:com:apple:photo:2020:aux:hdrgainmap')).hdrLayer && !heic.heifMetadata(heif('')).hdrLayer);

  // ---- part B: whole runs
  const map = process.env.PIXELPRESS_BINMAP ? JSON.parse(process.env.PIXELPRESS_BINMAP) : null, tool = (n) => (map ? map[n] : R.exe(n));
  if (!['cjpegli', 'djpeg', 'jpegtran'].every((n) => (map ? map[n] : R.hasBin(n)))) console.log('SKIP whole runs (no encoders here)');
  else {
    const W = 640, Hh = 400, px = Buffer.alloc(W * Hh * 3); for (let y = 0; y < Hh; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) px[(y * W + x) * 3 + c] = 128 + 60 * Math.sin((x + c * 40) / 17) * Math.cos(y / 13) + ((x * 7 + y * 13 + c * 5) % 23);
    fs.writeFileSync(path.join(T, 'p.ppm'), Buffer.concat([Buffer.from(`P6\n${W} ${Hh}\n255\n`), px])); spawnSync(tool('cjpegli'), ['p.ppm', 'p.jpg', '-q', '97'], { cwd: T }); const J = fs.readFileSync(path.join(T, 'p.jpg'));
    const O = { mode: 'smart', speed: 'instant', target: 80, formats: { jpegli: true }, compatMargin: 10, autoRotate: true, keepDates: true, threads: 2, oxipngLevel: 1, outputMode: 'folder', progressive: true, minSavings: 0, skipBelowQuality: 0, resize: { mode: 'none', value: 2048 }, metadata: 'all', copyKept: true }, ev = { sender: { isDestroyed: () => false, send() {} } };
    put('lib/1.jpg', J); put('lib/x/2.jpg', J); const out = path.join(T, 'lib', 'small');
    let b = await m.runBatch(await m.expandPaths([path.join(T, 'lib')]), O, out, () => {}); const n1 = tree(out).length;
    b = await m.runBatch((await m.expandPaths([path.join(T, 'lib')])).filter((f) => f.path.includes('small')), O, out, () => {});
    check('a second run does not copy earlier results again', n1 === 2 && tree(out).length === 2 && b.results.every((x) => x.ok && x.keptOriginal && x.dest.startsWith(out)), JSON.stringify(tree(out)));
    check('the PC is kept awake during a batch only', maxAwake === 1 && awake === 0);
    const one = put('one/orig.jpg', J), a = await H.analyze(ev, { file: { path: one, size: J.length }, opts: O, prevId: null });
    saveTo = { canceled: false, filePath: one }; r = await H['save-candidate'](ev, { id: a.id, key: a.winnerKey, mode: 'saveas', opts: O });
    check('"Save as" over the photo itself sends the original to the Recycle Bin', r.ok && r.replaced && fs.existsSync(path.join(BIN, 'orig.jpg')) && fs.readFileSync(path.join(BIN, 'orig.jpg')).equals(J) && fs.statSync(one).size < J.length, JSON.stringify(r));
    saveTo = { canceled: false, filePath: path.join(T, 'one', 'copy.jpg') }; const two = put('one/keep.jpg', J), a2 = await H.analyze(ev, { file: { path: two, size: J.length }, opts: O, prevId: a.id });
    r = await H['save-candidate'](ev, { id: a2.id, key: a2.winnerKey, mode: 'saveas', opts: O }); check('"Save as" under another name leaves the original alone', r.ok && !r.replaced && fs.readFileSync(two).equals(J) && fs.existsSync(saveTo.filePath), JSON.stringify(r));
    // a virus scanner holds a file for a moment while originals are replaced
    const busy = (code) => Object.assign(new Error(code + ': busy'), { code }), realRename = fs.promises.rename, realTrash = fake.shell.trashItem;
    for (const [what, times] of [['the new file', 2], ['the original', 1]]) {
      const f = put(`busy${times}/x${times}.jpg`, J); let left = times;
      if (times === 2) fs.promises.rename = async (a, z) => { if (left && String(z) === f) { left--; throw busy('EBUSY'); } return realRename(a, z); };
      else fake.shell.trashItem = async (p) => { if (left) { left--; throw busy('EPERM'); } return realTrash(p); };
      b = await m.runBatch([{ path: f, size: 1, rel: '' }], { ...O, outputMode: 'overwrite' }, null, () => {}); fs.promises.rename = realRename; fake.shell.trashItem = realTrash;
      check(`replacing works when ${what} is held for a moment`, b.results[0].ok && left === 0 && fs.statSync(f).size < J.length && fs.readFileSync(path.join(BIN, `x${times}.jpg`)).equals(J) && !fs.existsSync(path.join(path.dirname(f), 'PixelPress originals')) && fs.readdirSync(path.dirname(f)).length === 1, JSON.stringify(b.results[0]));
    }
    const dj = put('dji.jpg', Buffer.concat([J.subarray(0, 2), xmpSeg('<d drone-dji:GpsLatitude="+41.045"/>'), J.subarray(2)]));
    for (const q of [0, 95]) { b = await m.runBatch([{ path: dj, size: 1, rel: '' }], { ...O, metadata: 'no-location', skipBelowQuality: q }, path.join(T, 'dj' + q), () => {}); check(`DJI photo: no coordinates in the result (${q ? 'kept photo' : 'compressed'})`, b.results[0].ok && !fs.readFileSync(b.results[0].dest).includes('41.045'), JSON.stringify(b.results[0].error || b.results[0].errors)); }
    await H['drop-session'](ev, a2.id);
  }
  fs.rmSync(T, { recursive: true, force: true }); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL unexpected', e); process.exit(1); });
