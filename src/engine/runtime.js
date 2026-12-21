'use strict';
const { app } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { spawn } = require('child_process');
const crypto = require('crypto');

const APP_VERSION = (() => {
  try { return require('../../package.json').version; } catch { return '1.0.0'; }
})();

const NULDEV = process.platform === 'win32' ? 'NUL' : '/dev/null';
const CHILDREN = new Set(); // running encoder/scorer processes, so Cancel can stop them

// Stop button: while a batch is being stopped no new encoder is started and every wait ends, so
// only photos already being written are finished.
let stopping = false;
const stopHooks = [];
const isStopping = () => stopping;
const onStop = (fn) => { stopHooks.push(fn); };
const stoppedError = () => new Error('Stopped - original untouched');
function setStopping(on) { stopping = !!on; if (stopping) { killChildren(); for (const f of stopHooks) { try { f(); } catch {} } } }

let binmap = null;
let binRoot = path.join(__dirname, '..', '..', 'bin');

// Every heavy process (encoder or scorer request) holds slots from one global pool,
// so batch workers x encoders x scorer threads never oversubscribe the CPU.
const SLOTS = { limit: Math.max(1, os.cpus().length - 1), used: 0, q: [] };

// The quality checker holds float copies of the photo: roughly 100 MB per megapixel
// below 16 MP and ~95 MB/MP in its low-memory mode above that, plus encoder buffers.
// Batch workers wait for budget, so several 24-48 MP photos never run at once on a small machine.
const MEM = { limit: Math.max(1.5e9, os.totalmem() * 0.5), used: 0, q: [] };

function initRuntime({ binmap: map = null, isCli = false, binRoot: root } = {}) {
  binmap = map;
  if (root) binRoot = root;
  SLOTS.limit = Math.max(1, isCli ? os.cpus().length : os.cpus().length - 1);
}

function binDir() {
  return app.isPackaged ? path.join(process.resourcesPath, 'bin') : binRoot;
}

const exe = (n) => (binmap ? binmap[n] : path.join(binDir(), n + '.exe'));
const hasMappedBin = (n) => !!(binmap && binmap[n]);
const hasBin = (n) => fs.existsSync(exe(n)) || hasMappedBin(n);

// Per-tool timing (count, total ms) for profiling.
let PROFILE = {};
const resetProfile = () => { PROFILE = {}; };
const recordProfile = (name, ms) => {
  const p = PROFILE[name] || (PROFILE[name] = { n: 0, ms: 0 });
  p.n++;
  p.ms += ms;
};
const getProfile = () => Object.fromEntries(Object.entries(PROFILE).map(([k, v]) => [k, `${v.n}x ${(v.ms / 1000).toFixed(1)}s`]));

/** Run a tool with cwd = per-image temp folder. Every file argument is a short
 *  ASCII name in that folder, so Turkish / non-ASCII Windows paths never reach
 *  the C/C++ command-line tools. */
function run(name, args, cwd, timeoutMs = 10 * 60 * 1000, noCancel = false) {
  const t0 = Date.now();
  return runRaw(name, args, cwd, timeoutMs, noCancel).then((r) => {
    recordProfile(name, Date.now() - t0);
    return r;
  });
}

function runRaw(name, args, cwd, timeoutMs, noCancel = false) {
  return new Promise((resolve) => {
    let out = '', err = '';
    let p;
    if (stopping && !noCancel) return resolve({ code: -1, out, err: 'stopped' });
    try { p = spawn(exe(name), args, { cwd, windowsHide: true }); }
    catch (e) { return resolve({ code: -1, out, err: String(e) }); }
    if (!noCancel) {
      CHILDREN.add(p);
      p.on('close', () => CHILDREN.delete(p));
      p.on('error', () => CHILDREN.delete(p));
    }
    const t = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: String(e) }); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

const tail = (r) => (r.err || r.out || 'failed').trim().split(/\r?\n/).slice(-2).join(' ');

function killChildren() {
  for (const p of CHILDREN) { try { p.kill(); } catch {} }
}

function acquire(n = 1) {
  n = Math.min(n, SLOTS.limit);
  return new Promise((res) => {
    const tryGo = () => { if (SLOTS.used + n <= SLOTS.limit) { SLOTS.used += n; res(); return true; } return false; };
    if (!tryGo()) SLOTS.q.push(tryGo);
  });
}

function release(n = 1) {
  SLOTS.used -= Math.min(n, SLOTS.limit);
  while (SLOTS.q.length && SLOTS.q[0]()) SLOTS.q.shift();
}

async function slotted(n, fn) {
  await acquire(n);
  try { return await fn(); }
  finally { release(n); }
}

// ---------------------------------------------------------------- in-process memory guard
// Some steps hold a whole picture in this process: decoding HEIC/WebP/TIFF, rotating or resizing a
// JPEG, the crop check. Measured: the decoded samples plus about 22 bytes per pixel of working
// copies (RGBA, resampling, PNG encoding). Running out of memory here would end the whole app, so:
//  - a picture that can never fit on this PC (over 60 % of its memory) is refused at once;
//  - how many big pictures are worked on at once is already limited by memAcquire (each job
//    reserves its estimate - at least this need - from half of the PC's memory);
//  - if other programs have taken the memory, the job waits up to a minute for it, then refuses.
// The original is always left untouched.
const WORK_BYTES_PER_PX = 22;
function inProcessNeed(dims, sampleBytesPerPx = 3) {
  if (!dims) return 0;
  return dims.w * dims.h * (sampleBytesPerPx + WORK_BYTES_PER_PX);
}
const gb = (b) => (b / 1e9).toFixed(1);
async function memGuard(dims, sampleBytesPerPx = 3, { waitMs = 60000 } = {}) {
  if (!dims) return;
  const { w, h } = dims;
  if (!(Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w <= 1e6 && h <= 1e6)) {
    throw new Error('Invalid picture size in the file - not processed, original untouched');
  }
  const need = inProcessNeed(dims, sampleBytesPerPx), mp = (w * h) / 1e6;
  const capMP = Number(process.env.PIXELPRESS_MAX_MP); // tests: pretend a smaller PC
  const hard = os.totalmem() * 0.6;
  if ((capMP > 0 && mp > capMP) || need > hard) {
    throw new Error(`Too large to process safely on this PC (${Math.round(mp)} MP needs about ${gb(need)} GB; this PC has ${gb(os.totalmem())} GB) - not processed, original untouched`);
  }
  const enough = () => os.freemem() >= need * 1.1;
  for (let t = 0; !enough() && t < waitMs && !stopping; t += 1000) await new Promise((r) => setTimeout(r, 1000));
  if (stopping) throw stoppedError();
  if (!enough()) {
    throw new Error(`Not enough free memory right now (${Math.round(mp)} MP needs about ${gb(need)} GB, ${gb(os.freemem())} GB free) - not processed, original untouched; close other programs and run it again`);
  }
}

function memAcquire(bytes) {
  bytes = Math.min(bytes, MEM.limit);
  return new Promise((res) => {
    const go = () => { if (MEM.used === 0 || MEM.used + bytes <= MEM.limit) { MEM.used += bytes; res(bytes); return true; } return false; };
    if (!go()) MEM.q.push(go);
  });
}

function memRelease(bytes) {
  MEM.used -= bytes;
  while (MEM.q.length && MEM.q[0]()) MEM.q.shift();
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

// Windows keeps a folder busy for a moment after an encoder that ran in it has ended (or while a virus
// scanner reads it): try again instead of leaving the work folder behind.
const RM_DIR = { recursive: true, force: true, maxRetries: 8, retryDelay: 60 };
const mkWorkDir = () => fsp.mkdtemp(path.join(os.tmpdir(), `pixelpress-${process.pid}-`));

function logLine(t) {
  if (process.env.PIXELPRESS_TEST) return;
  try {
    const f = path.join(app.getPath('userData'), 'pixelpress.log');
    try { if (fs.statSync(f).size > 2e6) fs.renameSync(f, f + '.old'); } catch {}
    fs.appendFileSync(f, `${new Date().toISOString()} ${t}\n`);
  } catch {}
}

/** Work folders left in %TEMP% by a crash or power cut. Skips non-directories and folders
 *  owned by a still-running CLI/GUI process (pixelpress-<pid>-*). */
function cleanStaleTemp() {
  try {
    for (const n of fs.readdirSync(os.tmpdir())) {
      if (!/^pixelpress-/.test(n)) continue;
      const full = path.join(os.tmpdir(), n);
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (!st.isDirectory()) continue;
      const m = /^pixelpress-(\d+)-/.exec(n);
      if (m && isPidAlive(Number(m[1]))) continue;
      try { fs.rmSync(full, { recursive: true, force: true }); } catch {}
    }
  } catch {}
}

/** The original's bytes, read from its drive once per photo: the encoders, the lossless repack and the
 *  metadata check all need them, and on a network drive each extra read costs as much as the first.
 *  The buffer is shared - never change it in place. Outside keepSource it is an ordinary read. */
const sources = new Map();
function readSource(p) {
  const s = sources.get(p);
  if (!s) return fsp.readFile(p);
  if (!s.data) s.data = fsp.readFile(p);
  return s.data;
}
async function keepSource(p, fn) {
  const own = {}; sources.set(p, own);
  try { return await fn(); } finally { if (sources.get(p) === own) sources.delete(p); }
}

const pathKey = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

const sha256File = (f) => new Promise((res, rej) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(f)
    .on('data', (d) => h.update(d))
    .on('end', () => res(h.digest('hex')))
    .on('error', rej);
});

/** Plain wording for the common file-system failures; the technical text stays in brackets. */
function friendlyError(e) {
  const raw = String((e && e.message) || e);
  const msg = {
    ENOSPC: 'Not enough disk space (output or temp drive is full) - original untouched',
    ENOENT: 'File or folder not found (moved, renamed or deleted?)',
    EACCES: 'No permission to read or write here - original untouched',
    EPERM: 'No permission to read or write here - original untouched',
    EBUSY: 'File is in use by another program - original untouched',
    EROFS: 'Drive is read-only - original untouched',
    ENAMETOOLONG: 'File path is too long for this drive',
  }[e && e.code];
  return msg ? `${msg} [${raw.slice(0, 160)}]` : raw;
}

module.exports = {
  APP_VERSION,
  NULDEV,
  CHILDREN,
  SLOTS,
  MEM,
  memGuard,
  inProcessNeed,
  initRuntime,
  binDir,
  exe,
  hasBin,
  hasMappedBin,
  resetProfile,
  recordProfile,
  getProfile,
  run,
  runRaw,
  tail,
  killChildren,
  isStopping,
  onStop,
  stoppedError,
  setStopping,
  acquire,
  release,
  slotted,
  memAcquire,
  memRelease,
  isPidAlive,
  mkWorkDir,
  RM_DIR,
  logLine,
  cleanStaleTemp,
  readSource,
  keepSource,
  pathKey,
  sha256File,
  friendlyError,
};
