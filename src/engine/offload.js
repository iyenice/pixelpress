'use strict';
// Decoding a HEIC or TIFF photo and writing the encoders' work files takes one to two seconds of
// pure computing. Doing it in the main process handled one photo at a time however many CPU cores
// there are, and held up the window. Here it runs in worker threads, one per CPU slot in use.
const path = require('path');
const heic = require('../heic');
const tiff = require('../tiff');
const { slotted, isStopping, onStop, stoppedError } = require('./runtime');

const MAX_MS = 10 * 60 * 1000; // same limit as for the encoders: a decoder that hangs must not hold a batch forever
const IDLE_MS = 4000; // an unused worker (and its decoder memory) goes away after this time
const idle = [];
const busy = new Set();
let proven = false; // a worker has already answered
let usable = true; // false: worker threads cannot run here, use the main thread

function spawnWorker() {
  const { Worker } = require('worker_threads');
  const w = new Worker(path.join(__dirname, 'decode-worker.js'));
  w.unref();
  const slot = { w, job: null, timer: null, answered: false };
  const end = (e) => {
    clearTimeout(slot.timer);
    const i = idle.indexOf(slot); if (i >= 0) idle.splice(i, 1);
    busy.delete(slot);
    const j = slot.job; slot.job = null;
    if (j) j.rej(e);
  };
  w.on('message', (m) => {
    slot.answered = proven = true;
    const j = slot.job; slot.job = null;
    busy.delete(slot);
    if (m.error) { // a decoder that failed may be left in a bad state: the next photo gets a fresh one
      w.terminate();
      if (j) { const e = new Error(m.error); e.fromWorker = true; j.rej(e); }
      return;
    }
    idle.push(slot);
    slot.timer = setTimeout(() => { const i = idle.indexOf(slot); if (i >= 0) idle.splice(i, 1); w.terminate(); }, IDLE_MS);
    if (slot.timer.unref) slot.timer.unref();
    w.unref();
    if (j) j.res(m.out);
  });
  w.on('error', (e) => end(Object.assign(new Error(String((e && e.message) || e)), { crashed: true, started: slot.answered, code: e && e.code })));
  w.on('exit', () => end(Object.assign(new Error('decoder stopped'), { crashed: true, started: slot.answered })));
  return slot;
}

function inWorker(op, arg, transfer) {
  return new Promise((res, rej) => {
    const slot = idle.pop() || spawnWorker();
    clearTimeout(slot.timer);
    const limit = setTimeout(() => slot.w.terminate(), MAX_MS); if (limit.unref) limit.unref();
    slot.job = { res: (v) => { clearTimeout(limit); res(v); }, rej: (e) => { clearTimeout(limit); rej(e); } };
    busy.add(slot);
    slot.w.ref();
    try { slot.w.postMessage({ op, arg }, transfer); } catch (e) { clearTimeout(limit); slot.job = null; busy.delete(slot); slot.w.terminate(); rej(e); }
  });
}

onStop(() => { for (const s of [...busy]) s.w.terminate(); });

const toBuf = (o) => { for (const k of Object.keys(o)) if (ArrayBuffer.isView(o[k]) && !Buffer.isBuffer(o[k])) o[k] = Buffer.from(o[k].buffer, o[k].byteOffset, o[k].byteLength); return o; };

async function offload(op, arg, here, transfer = []) {
  return slotted(1, async () => {
    if (isStopping()) throw stoppedError();
    if (usable) {
      try { return toBuf(await inWorker(op, arg, transfer)); }
      catch (e) {
        if (isStopping()) throw stoppedError();
        if (e.fromWorker) throw e;
        // The worker ran out of memory or died on this photo: never try it again in the main process.
        if (e.code === 'ERR_WORKER_OUT_OF_MEMORY' || e.started || proven) throw new Error('This photo could not be decoded (not enough memory or damaged file) - original left untouched');
        usable = false; // worker threads do not start here
      }
    }
    return here();
  });
}

const heicDecode = (head) => offload('heicDecode', { head }, () => heic.heicDecode(head));
const tiffPixels = (head, page) => offload('tiffPixels', { head, page }, () => ({ rgba: tiff.tiffPixels(head, page) })).then((r) => r.rgba);
/** `r` is used up: once workers are known to run, its pixels move to the worker instead of being copied. */
const rasterToInput = (r) => {
  const b = r.rgba, own = proven && b.byteOffset === 0 && b.byteLength === b.buffer.byteLength && b.byteLength > 65536;
  return offload('rasterToInput', r, () => heic.rasterToInput(r), own ? [b.buffer] : []);
};

module.exports = { heicDecode, tiffPixels, rasterToInput };
