// Crash safety of a batch: the app is killed (SIGKILL) at the worst moments of replacing originals,
// then restarted (journal recovery, twice) and Undo is run. Every original must come back byte for
// byte, and at no point may the only valid copy of a photo be gone.
// Uses a simulated Windows Recycle Bin ($I/$R pairs). Run: PIXELPRESS_BINMAP=... node tests/crash_recovery_test.js
const os = require('os'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');
const C = path.join(__dirname, 'corpus');
const SRC = ['rotated_exif6.jpg', 'nikon_gps.jpg', 'iptc_xmp.jpg', 'iphone17_12mp.jpg'];
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

// ------------------------------------------------------------------ child: one run of the app
function child() {
  const T = process.env.CR_DIR, crash = process.env.CR_CRASH || '', at = +process.env.CR_AT || 0, mode = process.env.CR_MODE;
  const Module = require('module');
  let n = 0;
  const trash = async (p) => {
    const id = (++n).toString(36).toUpperCase().padStart(6, 'A') + path.extname(p); const d = T + '/bin/S-1-5-21-1'; fs.mkdirSync(d, { recursive: true });
    const st = fs.statSync(p); const name = Buffer.from(p + '\0', 'utf16le'); const b = Buffer.alloc(28 + name.length);
    b.writeBigInt64LE(2n, 0); b.writeBigInt64LE(BigInt(st.size), 8); b.writeBigInt64LE(BigInt(Date.now() + 11644473600000) * 10000n, 16); b.writeInt32LE(name.length / 2, 24); name.copy(b, 28);
    fs.writeFileSync(path.join(d, '$I' + id), b); fs.renameSync(p, path.join(d, '$R' + id));
  };
  const die = () => process.kill(process.pid, 'SIGKILL');
  let count = 0;
  const hit = (what) => { if (crash === what && ++count === at) die(); };
  // fault injection: kill the process right before / after the step under test
  const fsp = fs.promises, oRename = fsp.rename, oStat = fsp.stat, oRenameSync = fs.renameSync;
  let lockedPart = null; // a file that stays locked
  let justPlaced = null; // the new file has just been renamed into place: the next look at it is the undo entry
  fsp.rename = async (a, b) => {
    const part = String(a).endsWith('.pixelpress-part');
    if (part) { hit('before-place'); if (renameFails > 0 && --renameFails === 0) lockedPart = String(a); if (String(a) === lockedPart) { const e = new Error('EBUSY: file is locked'); e.code = 'EBUSY'; throw e; } } // stays locked: the app retries for a while
    const r = await oRename(a, b);
    if (String(b).includes('PixelPress originals')) hit('after-backup');
    if (part) justPlaced = String(b); return r;
  };
  fsp.stat = async (p, ...r) => { if (justPlaced && String(p) === justPlaced) { justPlaced = null; hit('before-undo-entry'); } return oStat(p, ...r); };
  const shellTrash = async (p) => { if (process.env.CR_NOBIN) throw new Error('no Recycle Bin on this drive'); hit('before-trash'); await trash(p); hit('after-trash'); };
  let renameFails = +process.env.CR_RENAME_FAIL || 0;
  fs.renameSync = (a, b) => { if (String(a).includes('last.json.')) hit('saving-undo'); if (process.env.CR_RECOVER_LOCK && String(a).endsWith('.pixelpress-part')) { const e = new Error('EBUSY: file is locked'); e.code = 'EBUSY'; throw e; } return oRenameSync(a, b); };
  const fake = { app: { isPackaged: false, whenReady: () => new Promise(() => {}), on() {} }, BrowserWindow: function () {}, ipcMain: { handle() {} }, dialog: {}, shell: { trashItem: shellTrash }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) } };
  const o = Module._load; Module._load = function (r, ...a) { return r === 'electron' ? fake : o.call(this, r, ...a); };
  process.env.PIXELPRESS_TEST = 1; process.env.PIXELPRESS_UNDO = T + '/last.json'; process.env.PIXELPRESS_RECYCLE = T + '/bin'; process.env.PIXELPRESS_JOURNAL = T + '/j.log';
  const m = require(path.join(__dirname, '..', 'src', 'main.js'));
  const safety = require(path.join(__dirname, '..', 'src', 'engine', 'safety.js'));
  (async () => {
    const cmd = process.env.CR_CMD;
    if (cmd === 'recover') { console.log(JSON.stringify({ rec: safety.journalRecover() })); return; }
    if (cmd === 'undo') { console.log(JSON.stringify({ undo: await m.undoLastBatch() })); return; }
    const files = SRC.map((f) => { const p = path.join(T, 'in', f); return { path: p, size: fs.statSync(p).size, rel: '' }; });
    const O = { mode: 'smart', speed: 'instant', target: 80, formats: { jpegli: true, mozjpeg: true }, compatMargin: 10, keepDates: true, threads: 1, progressive: true, autoRotate: true, minSavings: 0, outputMode: mode };
    const r = await m.runBatch(files, O, T + '/out', () => {});
    console.log(JSON.stringify({ batch: r.undoable }));
  })();
}

// ------------------------------------------------------------------ parent: scenarios
function parent() {
  let pass = 0, fail = 0; const ck = (name, ok, d = '') => { ok ? pass++ : fail++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (d ? '  ' + d : '')); };
  const run = (T, env) => spawnSync(process.execPath, [__filename], { env: { ...process.env, CR_CHILD: '1', CR_DIR: T, ...env }, encoding: 'utf8', timeout: 300000 });
  // every original must exist somewhere byte for byte: in place, in the bin, or in a backup folder
  const allCopies = (T) => {
    const found = new Set();
    const walk = (d) => { if (!fs.existsSync(d)) return; for (const e of fs.readdirSync(d)) { const p = path.join(d, e); const st = fs.statSync(p); if (st.isDirectory()) walk(p); else found.add(sha(p)); } };
    walk(path.join(T, 'in')); walk(path.join(T, 'bin'));
    return found;
  };
  const scenarios = [
    { name: 'crash before the original is replaced (before moving it to the bin)', crash: 'before-trash', at: 2, mode: 'overwrite' },
    { name: 'crash after the original went to the bin, before the new file is in place', crash: 'after-trash', at: 2, mode: 'overwrite' },
    { name: 'crash after the new file is in place, before its undo entry', crash: 'before-undo-entry', at: 2, mode: 'overwrite' },
    { name: 'crash while saving the undo record', crash: 'saving-undo', at: 1, mode: 'overwrite' },
    { name: 'crash half way, separate output folder', crash: 'before-place', at: 3, mode: 'folder' },
    { name: 'no Recycle Bin (NAS): crash right after the original was moved to the backup folder', crash: 'after-backup', at: 2, mode: 'overwrite', env: { CR_NOBIN: '1' } },
    { name: 'locked file: the new file cannot be put in place after the original went to the bin', crash: '', at: 0, mode: 'overwrite', env: { CR_RENAME_FAIL: '2' }, noKill: true },
  ];
  for (const s of scenarios) {
    const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-crash-'));
    fs.mkdirSync(path.join(T, 'in')); fs.mkdirSync(path.join(T, 'bin'));
    const orig = {}; for (const f of SRC) { fs.copyFileSync(path.join(C, f), path.join(T, 'in', f)); orig[f] = sha(path.join(T, 'in', f)); }
    const r1 = run(T, { CR_CRASH: s.crash, CR_AT: String(s.at), CR_MODE: s.mode, ...(s.env || {}) });
    if (s.noKill) ck(`[${s.name}] the batch finished and kept its journal`, r1.status === 0 && fs.existsSync(path.join(T, 'j.log')), `status=${r1.status} ${String(r1.stderr).slice(-200)}`);
    else ck(`[${s.name}] the app was killed`, r1.signal === 'SIGKILL' || (process.platform === 'win32' && r1.status !== 0) /* Windows reports a kill as an exit code */, `signal=${r1.signal} ${String(r1.stderr).slice(-200)}`);
    let copies = allCopies(T);
    ck(`[${s.name}] right after the crash every original still exists byte for byte`, Object.values(orig).every((h) => copies.has(h)));
    const r2 = run(T, { CR_CMD: 'recover' });
    const rec = JSON.parse((r2.stdout.trim().split('\n').pop()) || '{}').rec;
    const r3 = run(T, { CR_CMD: 'recover' }); // a second start must change nothing
    ck(`[${s.name}] recovery ran, and a second recovery is harmless`, r2.status === 0 && r3.status === 0 && JSON.parse(r3.stdout.trim().split('\n').pop()).rec === null, JSON.stringify(rec));
    copies = allCopies(T);
    ck(`[${s.name}] after recovery every original still exists byte for byte`, Object.values(orig).every((h) => copies.has(h)));
    const leftovers = []; const walk = (d) => { for (const e of fs.readdirSync(d)) { const p = path.join(d, e); fs.statSync(p).isDirectory() ? walk(p) : /pixelpress-(part|copy)$/.test(e) && leftovers.push(e); } }; walk(T);
    ck(`[${s.name}] no half-written files left`, leftovers.length === 0, leftovers.join(','));
    const changed = SRC.filter((f) => !fs.existsSync(path.join(T, 'in', f)) || sha(path.join(T, 'in', f)) !== orig[f]).length + (fs.existsSync(path.join(T, 'out')) ? fs.readdirSync(path.join(T, 'out')).length : 0);
    const u = run(T, { CR_CMD: 'undo' });
    const undo = JSON.parse((u.stdout.trim().split('\n').pop()) || '{}').undo || {};
    const back = SRC.every((f) => fs.existsSync(path.join(T, 'in', f)) && sha(path.join(T, 'in', f)) === orig[f]);
    const outs = fs.existsSync(path.join(T, 'out')) ? fs.readdirSync(path.join(T, 'out')).length : 0;
    ck(`[${s.name}] Undo restores every original byte for byte and removes the outputs (${changed} change(s) before Undo)`, back && outs === 0 && (changed === 0 || undo.ok), JSON.stringify(undo).slice(0, 300));
    fs.rmSync(T, { recursive: true, force: true });
  }
  { // the destination is still locked at the first restart: nothing may be lost, the next start finishes it
    const name = 'locked file stays locked at the first restart';
    const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-crash-'));
    fs.mkdirSync(path.join(T, 'in')); fs.mkdirSync(path.join(T, 'bin'));
    const orig = {}; for (const f of SRC) { fs.copyFileSync(path.join(C, f), path.join(T, 'in', f)); orig[f] = sha(path.join(T, 'in', f)); }
    run(T, { CR_MODE: 'overwrite', CR_RENAME_FAIL: '2' });
    const a = JSON.parse(run(T, { CR_CMD: 'recover', CR_RECOVER_LOCK: '1' }).stdout.trim().split('\n').pop()).rec;
    ck(`[${name}] first restart: journal kept, copy kept`, a && a.stuck === 1 && fs.existsSync(path.join(T, 'j.log')), JSON.stringify(a));
    ck(`[${name}] every original still exists byte for byte`, Object.values(orig).every((h) => allCopies(T).has(h)));
    const b = JSON.parse(run(T, { CR_CMD: 'recover' }).stdout.trim().split('\n').pop()).rec;
    ck(`[${name}] next restart finishes it`, b && b.finished === 1 && !b.stuck && !fs.existsSync(path.join(T, 'j.log')), JSON.stringify(b));
    run(T, { CR_CMD: 'undo' });
    ck(`[${name}] Undo restores every original byte for byte`, SRC.every((f) => fs.existsSync(path.join(T, 'in', f)) && sha(path.join(T, 'in', f)) === orig[f]));
    fs.rmSync(T, { recursive: true, force: true });
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

if (process.env.CR_CHILD) child();
else {
  const missing = SRC.filter((f) => !fs.existsSync(path.join(C, f)));
  const noTools = !process.env.PIXELPRESS_BINMAP && !fs.existsSync(path.join(__dirname, '..', 'bin', 'cjpegli.exe'));
  if (missing.length || noTools) { console.log(`SKIP crash recovery: ${missing.length ? 'sample photos not in this checkout (' + missing.join(', ') + ')' : 'encoders not available'}`); process.exit(0); }
  parent();
}
