'use strict';
const { app, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const {
  NULDEV,
  hasMappedBin,
  run,
  tail,
  slotted,
  isPidAlive,
  logLine,
  pathKey,
  sha256File,
} = require('./runtime');
const { INPUT_EXT, imageDims, readHead } = require('./media');
const zlib = require('zlib');

// ---------------------------------------------------------------- file discovery & destinations
const BACKUP_DIR = 'PixelPress originals';
// Folders that hold no photos of the user: deleted files and the thumbnails or snapshots that Windows,
// macOS and NAS systems keep. Adding a whole drive or share must not compress what is in them.
const SYSTEM_DIRS = new Set(['$recycle.bin', 'recycler', 'system volume information', '#recycle', '#snapshot', '@eadir', '@recycle', '@recently-snapshot', '.@__thumb', '.trashes', '.spotlight-v100', '.fseventsd']);

/** Is `p` inside the folder `dir`? */
function isInside(p, dir) {
  const r = path.relative(pathKey(dir), pathKey(p));
  return !!r && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r);
}
/** A photo in the chosen output folder, when that folder lies inside the folder that was added: it came
 *  from an earlier run. Taking it as a new photo would write a copy of the copy on every run. */
function isEarlierOutput(file, opts, outRoot) {
  return !!(outRoot && opts.outputMode === 'folder' && file.root && isInside(outRoot, file.root) && isInside(file.path, outRoot));
}
/** Tells whether the drive or network share of a path is connected: what is missing on one that is not
 *  connected is not deleted. Each drive is asked once per use (a share that is off answers slowly). */
function driveCheck() {
  const seen = new Map();
  return (p) => { const r = path.parse(path.resolve(p)).root; if (!seen.has(r)) seen.set(r, fs.existsSync(r)); return seen.get(r); };
}

async function expandPaths(paths) {
  const files = [];
  const seenFiles = new Set();
  const seenDirs = new Set();
  async function walk(p, top, known) {
    const st = known || await fsp.stat(p).catch(() => null);
    if (!st) return;
    if (st.isDirectory()) {
      const name = path.basename(p).toLowerCase();
      if (name === BACKUP_DIR.toLowerCase() || (!top && (name === 'compressed' || SYSTEM_DIRS.has(name)))) return; // our own output / backup folders, system folders
      const real = pathKey(await fsp.realpath(p).catch(() => p));
      if (seenDirs.has(real)) return;
      seenDirs.add(real);
      let entries;
      try { entries = await fsp.readdir(p, { withFileTypes: true }); } catch { return; }
      // Only photos and folders are looked at further (a camera folder is often half RAW files and
      // videos); "._name" files are macOS side files, not pictures.
      entries = entries.filter((e) => !(e.isFile() && (e.name.startsWith('._') || !INPUT_EXT.has(path.extname(e.name).toLowerCase())))).map((e) => e.name);
      // Sizes are read 32 at a time (a network drive answers each request slowly); order is kept.
      for (let i = 0; i < entries.length; i += 32) {
        const part = entries.slice(i, i + 32).map((e) => path.join(p, e));
        const stats = await Promise.all(part.map((f) => fsp.stat(f).catch(() => null)));
        for (let k = 0; k < part.length; k++) if (stats[k]) await walk(part[k], false, stats[k]);
      }
    } else if (INPUT_EXT.has(path.extname(p).toLowerCase())) {
      const fk = pathKey(p);
      if (seenFiles.has(fk)) return;
      seenFiles.add(fk);
      // rel: sub-path below the dropped folder (incl. its own name), used to mirror the folder
      // tree inside a chosen output folder. Files dropped directly have none.
      files.push({ path: p, size: st.size, rel: root ? path.relative(path.dirname(root), path.dirname(p)) : '', root: root || '' });
    }
  }
  let root = null;
  for (const p of paths) {
    let isDir = false; try { isDir = (await fsp.stat(p)).isDirectory(); } catch {}
    root = isDir ? p : null;
    await walk(p, true);
  }
  return files;
}

const reservedNames = new Set(); // output paths picked by a worker but not written yet
const taken = (p) => fs.existsSync(p) || fs.existsSync(p + '.pixelpress-part') || reservedNames.has(p.toLowerCase());

async function uniquePath(p) {
  let c = p;
  if (taken(c)) {
    const dir = path.dirname(p), ext = path.extname(p), stem = path.basename(p, ext);
    for (let i = 2; ; i++) { c = path.join(dir, `${stem} (${i})${ext}`); if (!taken(c)) break; }
  }
  reservedNames.add(c.toLowerCase());
  return c;
}

const releaseReservedPath = (p) => { if (p) reservedNames.delete(p.toLowerCase()); };
const clearReservedPaths = () => { reservedNames.clear(); };

async function destinationFor(src, outExt, opts, outRoot) {
  const stem = path.basename(src, path.extname(src));
  if (opts.outputMode === 'overwrite') {
    let dest = path.join(path.dirname(src), stem + outExt);
    if (dest.toLowerCase() !== src.toLowerCase()) dest = await uniquePath(dest);
    return dest;
  }
  const dir = opts.outputMode === 'folder' && outRoot ? outRoot : path.join(path.dirname(src), 'compressed');
  await fsp.mkdir(dir, { recursive: true });
  return uniquePath(path.join(dir, stem + outExt));
}

/** Output folder for one file: the chosen folder plus the file's sub-path (never outside it). */
function outDirFor(outRoot, file, opts) {
  if (!outRoot || opts.outputMode !== 'folder' || opts.keepStructure === false || !file.rel) return outRoot;
  const rel = path.normalize(file.rel);
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return outRoot;
  return path.join(outRoot, rel);
}

// ---------------------------------------------------------------- output verification
const OTHER_DECODER = { '.webp': (f) => ['dwebp', ['-quiet', '-pam', f, '-o', NULDEV]], '.avif': (f) => ['avifdec', ['--info', f]], '.jxl': (f) => ['djxl', [f, '--disable_output', '--quiet']] };
/** The same promise for the other formats: decoded by their own decoder; PNG by its checksums and data. */
async function verifyOther(file) {
  const ext = path.extname(file).toLowerCase(), fail = (t) => { throw new Error('output check failed: ' + t); };
  if (ext === '.png') {
    const b = await fsp.readFile(file), data = []; let i = 8, end = false;
    if (b.length < 45 || b.readUInt32BE(0) !== 0x89504e47) fail('not a PNG');
    while (i + 12 <= b.length && !end) {
      const len = b.readUInt32BE(i); if (i + 12 + len > b.length) fail('incomplete PNG');
      if (typeof zlib.crc32 === 'function' && zlib.crc32(b.subarray(i + 4, i + 8 + len)) !== b.readUInt32BE(i + 8 + len)) fail('damaged PNG');
      const type = b.toString('latin1', i + 4, i + 8);
      if (type === 'IDAT') data.push(b.subarray(i + 8, i + 8 + len)); else if (type === 'IEND') end = true;
      i += 12 + len;
    }
    if (!end || !data.length) fail('incomplete PNG');
    // decompress without keeping the pixels: proves that the data is whole
    await new Promise((res, rej) => { const z = zlib.createInflate(); z.on('data', () => {}); z.on('end', res); z.on('error', () => rej(new Error('output check failed: damaged PNG'))); z.end(Buffer.concat(data)); });
    return;
  }
  const d = OTHER_DECODER[ext]; if (!d) return;
  const [tool, args] = d(path.basename(file));
  const r = await slotted(1, () => run(tool, args, path.dirname(file)));
  if (r.code !== 0) fail(tail(r));
}

/** The new file must decode completely before it may replace anything. */
async function verifyOutput(file, expect) {
  const st = await fsp.stat(file);
  if (!st.size) throw new Error('output check failed: empty file');
  if (st.size < 2) throw new Error('output check failed: incomplete file');
  if (!/\.jpe?g$/i.test(file)) return verifyOther(file);
  const slice = (await readHead(file)) || Buffer.alloc(0);
  if (slice.length < 2 || slice[0] !== 0xff || slice[1] !== 0xd8) throw new Error('output check failed: incomplete JPEG');
  const d = imageDims(slice);
  if (expect && d && (d.w !== expect.w || d.h !== expect.h)) throw new Error(`output check failed: size ${d.w}x${d.h}, expected ${expect.w}x${expect.h}`);
  const dir = path.dirname(file);
  // 1/8 scale with -fast still reads and decodes every block of the file (truncation and bad data are caught)
  // while skipping slow upsampling/IDCT maths, and nothing is written to disk.
  const r = await slotted(1, () => run('djpeg', ['-fast', '-scale', '1/8', '-outfile', NULDEV, path.basename(file)], dir));
  if (r.code !== 0 || /corrupt|premature|warning|invalid|bogus/i.test(r.err)) throw new Error('output check failed: ' + tail(r));
}

// ---------------------------------------------------------------- timestamps
/** Exact Unix ms -> Windows FILETIME (100 ns intervals since 1601-01-01) without float64 precision loss. */
function msToFiletime(ms) {
  const wholeMs = Math.floor(ms);
  const sub100ns = Math.round((ms - wholeMs) * 10000);
  return (BigInt(wholeMs) + 11644473600000n) * 10000n + BigInt(sub100ns);
}

/** During a batch the creation dates are set up to 40 files (and <=24 KB args) per ppdate call
 *  instead of one call each (starting a program per photo cost about 7 % of the batch time on Windows). */
const DATE_BATCH_MAX_ARGS = 80; // 40 files (2 args each)
const DATE_BATCH_MAX_CHARS = 24000; // safely under Windows 32,767-char CreateProcessW limit
let dateQueue = null;
let dateQueueChars = 0;

function initDateQueue() { dateQueue = []; dateQueueChars = 0; }
function clearDateQueue() { dateQueue = null; dateQueueChars = 0; }

/** Preserve mtime/atime and (on Windows, via ppdate.exe) CreationTime when opts.keepDates is set. */
async function applyDates(dest, srcStat, opts, standalone = false) {
  if (!opts || !opts.keepDates || !srcStat) return;
  try { await fsp.utimes(dest, srcStat.atime, srcStat.mtime); } catch {}
  // Windows "date created": Node cannot set it, the bundled ppdate.exe can.
  if ((process.platform === 'win32' || hasMappedBin('ppdate')) && srcStat.birthtimeMs > 0) {
    const ft = msToFiletime(srcStat.birthtimeMs).toString();
    const abs = path.resolve(dest);
    if (!standalone && dateQueue) {
      const pairChars = ft.length + abs.length + 6;
      if (dateQueue.length && (dateQueue.length >= DATE_BATCH_MAX_ARGS || dateQueueChars + pairChars > DATE_BATCH_MAX_CHARS)) {
        await flushDates();
      }
      if (dateQueue) {
        dateQueue.push(ft, abs);
        dateQueueChars += pairChars;
        if (dateQueue.length >= DATE_BATCH_MAX_ARGS || dateQueueChars >= DATE_BATCH_MAX_CHARS) await flushDates();
      } else {
        await run('ppdate', [ft, abs], path.dirname(abs), 15000, true).catch(() => {});
      }
    } else {
      await run('ppdate', [ft, abs], path.dirname(abs), 15000, true).catch(() => {});
    }
  }
}

async function flushDates() {
  while (dateQueue && dateQueue.length) {
    let take = 0, chars = 0;
    while (take + 1 < dateQueue.length && take < DATE_BATCH_MAX_ARGS) {
      const pairChars = dateQueue[take].length + dateQueue[take + 1].length + 6;
      if (take > 0 && chars + pairChars > DATE_BATCH_MAX_CHARS) break;
      chars += pairChars;
      take += 2;
    }
    const args = dateQueue.splice(0, take);
    dateQueueChars = Math.max(0, dateQueueChars - chars);
    const r = await run('ppdate', args, os.tmpdir(), 60000, true).catch((e) => ({ code: -1, err: String(e) }));
    if (r.code !== 0 && args.length > 2) {
      logLine(`ppdate batch (${args.length / 2} files) failed (code ${r.code}): ${tail(r)} - retrying per file`);
      for (let i = 0; i + 1 < args.length; i += 2) {
        await run('ppdate', [args[i], args[i + 1]], path.dirname(args[i + 1]), 15000, true).catch(() => {});
      }
    }
  }
}

// ---------------------------------------------------------------- batch journal
// Append-only log of the running batch. If the app or PC stops mid-batch, the next
// start finishes or removes half-written files and says what happened.
const journalPath = () => process.env.PIXELPRESS_JOURNAL || (process.env.PIXELPRESS_TEST ? null : path.join(app.getPath('userData'), 'batch-journal.log'));
let journalActive = false;
let journalKeep = false; // a step was left half done: the journal must survive this batch

// Each line that announces a step is forced to disk before the step goes ahead, so a crash or power
// cut at any point leaves enough to finish or undo the batch at the next start. 'undo' and 'done'
// follow a finished step and are rebuilt from the lines before them if a power cut loses them, so
// they are only written: forcing them too held up the app three times per photo instead of once.
let journalFd = null;
const closeJournal = () => { if (journalFd != null) { try { fs.closeSync(journalFd); } catch {} journalFd = null; } };
function journalLog(o) {
  const p = journalPath(); if (!p || !journalActive) return;
  try {
    if (journalFd == null) journalFd = fs.openSync(p, 'a');
    fs.writeSync(journalFd, JSON.stringify({ t: Date.now(), ...o }) + '\n');
    if (o.ev !== 'undo' && o.ev !== 'done') fs.fsyncSync(journalFd);
  } catch { closeJournal(); }
}
function journalStart(n, mode) {
  const p = journalPath(); if (!p) return;
  closeJournal();
  if (fs.existsSync(p)) recoverOneJournal(p); // a previous batch whose record could not be saved
  if (fs.existsSync(p)) try { fs.renameSync(p, `${p}.${Date.now()}.pending`); } catch {} // still unfinished: set aside, never overwrite
  journalActive = true;
  try { fs.writeFileSync(p, JSON.stringify({ t: Date.now(), ev: 'start', n, mode }) + '\n'); } catch {}
}
function journalEnd(keepFile = false) { journalActive = false; closeJournal(); const keep = keepFile || journalKeep; journalKeep = false; const p = journalPath(); if (p && !keep) try { fs.rmSync(p, { force: true }); } catch {} }

function recoverOneJournal(p) {
  if (!p || !fs.existsSync(p)) return null;
  let lines = [];
  try { lines = fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch {}
  const start = lines.find((l) => l.ev === 'start') || {};
  const total = start.n || 0;
  const done = new Set(lines.filter((l) => l.ev === 'done').map((l) => l.src));
  const trashedEv = new Map(lines.filter((l) => l.ev === 'trashed').map((l) => [l.src, l]));
  const backupOf = new Map(lines.filter((l) => l.ev === 'backup' && l.backup).map((l) => [l.src, l.backup]));
  let finished = 0, removed = 0, stuck = 0, offline = 0;
  // A drive or share that is not connected now: its files are not gone, so this record must stay until
  // it is back (at most 30 days - it may never come back).
  const driveReady = driveCheck(), waits = Date.now() - (start.t || 0) < 30 * 86400000;
  const finishedSrc = new Set();
  for (const l of lines.filter((x) => x.ev === 'part' && !done.has(x.src))) {
    if (waits && !driveReady(l.dest)) { offline++; continue; }
    if (!fs.existsSync(l.part)) continue;
    try {
      // the original is already in the Recycle Bin / backup folder: the verified copy takes its place
      if ((trashedEv.has(l.src) || l.overwrite) && !fs.existsSync(l.src)) { fs.renameSync(l.part, l.dest); finished++; finishedSrc.add(l.src); }
      else { fs.rmSync(l.part, { force: true }); removed++; } // the original is still there: drop the copy
    } catch { stuck++; } // never delete a copy that could not be put in place; keep the journal for it
  }
  // Undo record of the interrupted batch: every recorded entry, plus files placed after their
  // last record (crash between placing a file and recording it, or finished just above).
  const entries = lines.filter((l) => l.ev === 'undo' && l.e).map((l) => l.e);
  for (const e of entries) if (e.kind === 'replace' && !e.backup && backupOf.has(e.src)) e.backup = backupOf.get(e.src);
  const have = new Set(entries.map((e) => e.dest));
  for (const l of lines.filter((x) => x.ev === 'part')) {
    if (have.has(l.dest) || !fs.existsSync(l.dest) || fs.existsSync(l.part)) continue;
    let outSize = null; try { outSize = fs.statSync(l.dest).size; } catch {}
    if (l.overwrite) { if (fs.existsSync(l.src) && l.src !== l.dest) continue; const tv = trashedEv.get(l.src); if (!tv && !finishedSrc.has(l.src)) continue; entries.push({ kind: 'replace', src: l.src, dest: l.dest, backup: (tv && tv.backup) || backupOf.get(l.src) || null, srcSize: l.srcSize, outSize }); }
    else entries.push({ kind: 'output', dest: l.dest, outSize });
    have.add(l.dest);
  }
  let undoSaved = false;
  if (entries.length) {
    undoSaved = saveUndo({ when: start.t || Date.now(), mode: entries.some((e) => e.kind === 'replace') ? 'overwrite' : (start.mode || 'folder'), entries, recovered: true });
  }
  // the journal goes only once its undo record is safely written
  if (!stuck && !offline && (!entries.length || undoSaved)) try { fs.rmSync(p, { force: true }); } catch {}
  return { total, done: done.size, finished, removed, stuck, offline, undoable: entries.length };
}

/** Returns a short report of an interrupted batch (GUI or stale CLI), or null. */
function journalRecover() {
  const targets = [];
  const mainP = journalPath();
  if (mainP && fs.existsSync(mainP)) targets.push(mainP);
  if (mainP) try { const d = path.dirname(mainP), b = path.basename(mainP); for (const n of fs.readdirSync(d)) if (n.startsWith(b + '.') && n.endsWith('.pending')) targets.push(path.join(d, n)); } catch {}
  if (!process.env.PIXELPRESS_JOURNAL && !process.env.PIXELPRESS_TEST) {
    try {
      const dir = app.getPath('userData');
      for (const n of fs.readdirSync(dir)) {
        const m = /^cli-journal(?:-(\d+))?\.log$/.exec(n);
        if (!m) continue;
        if (m[1] && isPidAlive(Number(m[1]))) continue;
        targets.push(path.join(dir, n));
      }
    } catch {}
  }
  let agg = null;
  for (const p of targets) {
    const r = recoverOneJournal(p);
    if (!r) continue;
    if (!agg) agg = r;
    else { agg.total += r.total; agg.done += r.done; agg.finished += r.finished; agg.removed += r.removed; agg.stuck = (agg.stuck || 0) + (r.stuck || 0); agg.offline = (agg.offline || 0) + (r.offline || 0); if (r.undoable) agg.undoable = r.undoable; } // the last record written is the one Undo uses
  }
  return agg;
}

// ---------------------------------------------------------------- safe placement & undo
let undoLog = null; // entries of the running batch, written to last-batch.json when it ends
function initUndoLog() { undoLog = []; }
function takeUndoLog() { const entries = undoLog || []; undoLog = null; return entries; }
function undoNote(e) { if (!undoLog) return; const x = { t: Date.now(), ...e }; undoLog.push(x); journalLog({ ev: 'undo', e: x }); }

/** Copy to "<dest>.pixelpress-part", check the copy byte for byte, and only then
 *  move the original to the Recycle Bin (overwrite mode) and rename into place. */
async function placeOutput(finalTmp, dest, src, opts, srcStat, { standalone = false, releaseReserved = true } = {}) {
  const placed = {};
  const part = dest + '.pixelpress-part';
  let movedOriginal = false;
  try {
    try { await fsp.copyFile(finalTmp, part); } catch (e) { await fsp.rm(part, { force: true }).catch(() => {}); throw e; }
    const [a, b] = await Promise.all([sha256File(finalTmp), sha256File(part)]);
    if (a !== b) { await fsp.rm(part, { force: true }).catch(() => {}); throw new Error('copy to the destination was not identical - original untouched'); }
    if (!standalone) journalLog({ ev: 'part', src, dest, part, overwrite: opts.outputMode === 'overwrite', srcSize: srcStat && srcStat.size });
    // Edited, rotated or synced while it was being processed? Then this result belongs to an older
    // version of the photo and must not take the place of the new one.
    if (srcStat && opts.outputMode === 'overwrite') {
      const now = await fsp.stat(src).catch(() => null);
      if (!now || now.size !== srcStat.size || now.mtimeMs !== srcStat.mtimeMs) {
        await fsp.rm(part, { force: true }).catch(() => {});
        throw new Error('The photo was changed by another program while it was being processed - left as it is; run it again');
      }
    }
    if (opts.outputMode === 'overwrite') {
      try { await shell.trashItem(src); } catch (e) {
        // No Recycle Bin here (network drive, NAS): keep the original in a folder next to it.
        let bPath = null;
        try {
          const bdir = path.join(path.dirname(src), BACKUP_DIR);
          await fsp.mkdir(bdir, { recursive: true });
          bPath = await uniquePath(path.join(bdir, path.basename(src)));
          if (!standalone) journalLog({ ev: 'backup', src, backup: bPath }); // before the move: recovery and Undo know where it went
          await fsp.rename(src, bPath);
          placed.backup = bPath;
        } catch (e2) { await fsp.rm(part, { force: true }).catch(() => {}); throw new Error('could not move the original aside (no Recycle Bin, no write access) - original untouched'); }
        finally { if (bPath) reservedNames.delete(bPath.toLowerCase()); }
      }
      movedOriginal = true;
      if (!standalone) journalLog({ ev: 'trashed', src, backup: placed.backup || null });
    }
    try { await fsp.rename(part, dest); } catch (e) {
      if (movedOriginal) {
        journalKeep = true; // keep the journal: the next start puts the verified copy in place and records it for Undo
        const where = placed.backup ? `"${placed.backup}"` : 'the Recycle Bin';
        throw new Error(`Could not rename verified output into place (${e.code || e.message}). Original is in ${where}; verified output is at "${part}"`);
      }
      await fsp.rm(part, { force: true }).catch(() => {});
      throw e;
    }
  } finally {
    if (releaseReserved) reservedNames.delete(dest.toLowerCase());
  }
  if (!standalone) {
    try {
      const outSize = (await fsp.stat(dest)).size;
      if (opts.outputMode === 'overwrite') undoNote({ kind: 'replace', src, dest, backup: placed.backup || null, srcSize: srcStat.size, outSize });
      else undoNote({ kind: 'output', dest, outSize });
    } catch {}
  }
  await applyDates(dest, srcStat, opts, standalone);
  return placed;
}

async function copyKeptOriginal(src, outExt, opts, outRoot) {
  const srcStat = await fsp.stat(src);
  const dest = await destinationFor(src, outExt, opts, outRoot);
  const part = dest + '.pixelpress-copy';
  journalLog({ ev: 'part', src, dest, part, overwrite: false });
  // copied under a temporary name and renamed: a crash never leaves a cut-off copy under the real name
  try { await fsp.copyFile(src, part); await fsp.rename(part, dest); }
  catch (e) { await fsp.rm(part, { force: true }).catch(() => {}); throw e; }
  finally { reservedNames.delete(dest.toLowerCase()); }
  await applyDates(dest, srcStat, opts);
  undoNote({ kind: 'output', dest, outSize: srcStat.size });
  return dest;
}

const undoPath = () => process.env.PIXELPRESS_UNDO || (process.env.PIXELPRESS_TEST ? null : path.join(app.getPath('userData'), 'last-batch.json'));

function saveUndo(m, { retireOnFail = false } = {}) {
  const p = undoPath();
  if (!p) return true;
  const tmpP = `${p}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmpP, 'w');
    try { fs.writeSync(fd, JSON.stringify(m)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmpP, p); // atomic: the old record or the new one, never a half-written file
    return true;
  } catch {
    try { fs.rmSync(tmpP, { force: true }); } catch {}
    // at the end of a batch: the previous batch's record must not stay as "last batch" (Undo would
    // revert the wrong batch); this batch's record stays in the journal and is rebuilt at the next start
    if (retireOnFail) try { fs.rmSync(p, { force: true }); } catch {}
    return false;
  }
}

function loadUndo() { const p = undoPath(); if (!p) return null; try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

function undoInfo() {
  const m = loadUndo();
  if (!m || !m.entries || !m.entries.length) return null;
  return { when: m.when, mode: m.mode, outputs: m.entries.filter((e) => e.kind === 'output').length, replaced: m.entries.filter((e) => e.kind === 'replace').length };
}

/** Windows Recycle Bin: every deleted file is a pair "$I<id>" (original path, size, time) and
 *  "$R<id>" (the file itself) in <drive>\$Recycle.Bin\<user id>. Find the pair for `src`. */
function parseRecycleInfo(buf) {
  try {
    const ver = Number(buf.readBigInt64LE(0));
    const size = Number(buf.readBigInt64LE(8));
    const when = Number(buf.readBigInt64LE(16) / 10000n) - 11644473600000; // FILETIME -> ms
    let p;
    if (ver === 2) { const n = buf.readInt32LE(24); if (n < 0) return null; p = buf.toString('utf16le', 28, Math.min(buf.length, 28 + n * 2)); }
    else p = buf.toString('utf16le', 24, Math.min(buf.length, 24 + 520));
    // Windows stores long paths (over 260 characters) with the \\?\ prefix: compare without it
    const clean = p.replace(/\0.*$/s, '').replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
    return { size, when, path: clean };
  } catch { return null; }
}

/** Every Recycle Bin record of the drives in `srcs`, by lower-case original path. Undo of a large
 *  batch looks up each photo here; reading the whole bin again for every photo took minutes. */
async function recycleIndex(srcs, afterMs) {
  const roots = process.env.PIXELPRESS_RECYCLE ? [process.env.PIXELPRESS_RECYCLE]
    : [...new Set(srcs.map((s) => path.join(path.parse(s).root, '$Recycle.Bin')))];
  const index = new Map();
  for (const root of roots) {
    let sids = []; try { sids = await fsp.readdir(root); } catch { continue; }
    for (const sid of sids) {
      const dir = path.join(root, sid);
      let names = []; try { names = (await fsp.readdir(dir)).filter((n) => /^\$I/i.test(n)); } catch { continue; } // other users' bins are not readable
      for (let i = 0; i < names.length; i += 32) {
        await Promise.all(names.slice(i, i + 32).map(async (n) => {
          let info = null; try { info = parseRecycleInfo(await fsp.readFile(path.join(dir, n))); } catch {}
          if (!info || info.when < afterMs - 60000) return;
          const k = info.path.toLowerCase();
          if (!index.has(k)) index.set(k, []);
          index.get(k).push({ i: path.join(dir, n), r: path.join(dir, '$R' + n.slice(2)), when: info.when, size: info.size });
        }));
      }
    }
  }
  return index;
}
/** Newest record of `src` with the right size whose file is still in the bin. */
function indexFind(index, src, size) {
  let best = null;
  for (const c of index.get(src.toLowerCase()) || []) {
    if ((size != null && c.size !== size) || (best && c.when <= best.when) || !fs.existsSync(c.r)) continue;
    best = c;
  }
  return best;
}

function recycleFind(src, afterMs, size) {
  const root = process.env.PIXELPRESS_RECYCLE || path.join(path.parse(src).root, '$Recycle.Bin');
  let best = null;
  let sids = []; try { sids = fs.readdirSync(root); } catch { return null; }
  for (const sid of sids) {
    const dir = path.join(root, sid);
    let names = []; try { names = fs.readdirSync(dir); } catch { continue; } // other users' bins are not readable
    for (const n of names) {
      if (!/^\$I/i.test(n)) continue;
      let info = null; try { info = parseRecycleInfo(fs.readFileSync(path.join(dir, n))); } catch {}
      if (!info || info.path.toLowerCase() !== src.toLowerCase() || info.when < afterMs - 60000) continue;
      const r = path.join(dir, '$R' + n.slice(2));
      if (!fs.existsSync(r)) continue;
      if (size != null && info.size !== size) continue;
      if (!best || info.when > best.when) best = { i: path.join(dir, n), r, when: info.when };
    }
  }
  return best;
}

/** Put everything back as it was before the last batch. Each step is checked; a photo that
 *  can't be restored keeps its optimized file and is reported, never lost. */
async function undoLastBatch() {
  const m = loadUndo();
  if (!m || !m.entries || !m.entries.length) return { ok: false, error: 'Nothing to undo' };
  const res = { restored: 0, removed: 0, failed: [] }, driveReady = driveCheck();
  const left = [];
  const inBin = m.entries.filter((e) => e.kind === 'replace' && !(e.backup && fs.existsSync(e.backup))).map((e) => e.src);
  const index = inBin.length ? await recycleIndex(inBin, m.when) : new Map();
  for (const e of m.entries.slice().reverse()) {
    try {
      if (!driveReady(e.dest)) throw new Error('its drive is not connected - connect it and use Undo again');
      if (e.kind === 'output') {
        // Our own output next to an untouched original: remove it (only if it is still our file).
        if (fs.existsSync(e.dest)) {
          if (fs.statSync(e.dest).size !== e.outSize) throw new Error('file was changed after the batch - left as it is');
          try { await shell.trashItem(e.dest); } catch { await fsp.rm(e.dest, { force: true }); }
        }
        res.removed++;
        continue;
      }
      // Replaced original: find it (backup folder on a NAS, otherwise the Recycle Bin).
      let from = null, info = null;
      if (e.backup && fs.existsSync(e.backup)) from = e.backup;
      else { info = indexFind(index, e.src, e.srcSize); if (info) from = info.r; }
      if (!from) throw new Error('original not found in the Recycle Bin (emptied?) - optimized file kept');
      const aside = e.dest + '.pixelpress-undo';
      const hadDest = fs.existsSync(e.dest);
      if (hadDest && fs.statSync(e.dest).size !== e.outSize) throw new Error('file was changed after the batch - left as it is');
      if (hadDest) await fsp.rename(e.dest, aside);
      try {
        if (fs.existsSync(e.src)) throw new Error('another file now has the original name');
        await fsp.rename(from, e.src);
        if (fs.statSync(e.src).size !== e.srcSize) { await fsp.rename(e.src, from); throw new Error('restored file has the wrong size'); }
      } catch (err) {
        if (hadDest && !fs.existsSync(e.dest)) await fsp.rename(aside, e.dest).catch(() => {}); // put the optimized file back
        throw err;
      }
      if (info) await fsp.rm(info.i, { force: true });
      if (hadDest) await fsp.rm(aside, { force: true });
      if (e.backup) { try { await fsp.rmdir(path.dirname(e.backup)); } catch {} } // only if now empty
      res.restored++;
    } catch (err) {
      res.failed.push({ file: e.src || e.dest, error: String(err.message || err) });
      left.push(e);
    }
  }
  const p = undoPath();
  if (left.length) saveUndo({ ...m, entries: left.reverse() });
  else if (p) { try { fs.rmSync(p, { force: true }); } catch {} }
  logLine(`undo: restored ${res.restored}, removed ${res.removed}, failed ${res.failed.length}`);
  return { ok: true, ...res };
}

const inFlightSrc = new Map(); // serialize concurrent workers targeting the exact same source file
function serializeSrc(srcPath, fn) {
  const k = pathKey(srcPath);
  const prev = inFlightSrc.get(k) || Promise.resolve();
  const runNext = prev.then(fn, fn);
  const tailP = runNext.catch(() => {});
  inFlightSrc.set(k, tailP);
  tailP.finally(() => { if (inFlightSrc.get(k) === tailP) inFlightSrc.delete(k); });
  return runNext;
}

module.exports = {
  BACKUP_DIR,
  expandPaths,
  isInside,
  isEarlierOutput,
  uniquePath,
  releaseReservedPath,
  clearReservedPaths,
  destinationFor,
  outDirFor,
  verifyOutput,
  verifyOther,
  msToFiletime,
  initDateQueue,
  clearDateQueue,
  applyDates,
  flushDates,
  journalLog,
  journalStart,
  journalEnd,
  journalRecover,
  initUndoLog,
  takeUndoLog,
  undoNote,
  placeOutput,
  copyKeptOriginal,
  saveUndo,
  loadUndo,
  undoInfo,
  parseRecycleInfo,
  recycleFind,
  undoLastBatch,
  serializeSrc,
};
