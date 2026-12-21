'use strict';
// Worker thread for the heavy pixel work of HEIC and TIFF photos (see offload.js).
// Uses only modules that need no Electron.
const { parentPort } = require('worker_threads');
const heic = require('../heic');
const { tiffPixels } = require('../tiff');

const asBuf = (u) => (u ? Buffer.from(u.buffer, u.byteOffset, u.byteLength) : null);
const OPS = {
  heicDecode: async ({ head }) => heic.heicDecode(asBuf(head)),
  tiffPixels: async ({ head, page }) => ({ rgba: tiffPixels(asBuf(head), page) }),
  rasterToInput: async (r) => heic.rasterToInput({ ...r, rgba: asBuf(r.rgba), icc: asBuf(r.icc), exifTiff: asBuf(r.exifTiff), xmp: asBuf(r.xmp) }),
};

parentPort.on('message', async ({ op, arg }) => {
  try {
    const out = await OPS[op](arg);
    // Big buffers move to the main thread without a copy; small ones may share Node's buffer pool.
    const move = Object.values(out).filter((v) => ArrayBuffer.isView(v) && v.byteOffset === 0 && v.byteLength === v.buffer.byteLength && v.byteLength > 65536).map((v) => v.buffer);
    parentPort.postMessage({ out }, [...new Set(move)]);
  } catch (e) { parentPort.postMessage({ error: String((e && e.message) || e) }); }
});
