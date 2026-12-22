'use strict';
const { nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { spawn } = require('child_process');
const heic = require('../heic');
const offload = require('./offload');
const {
  NULDEV,
  CHILDREN,
  exe,
  hasBin,
  recordProfile,
  run,
  tail,
  slotted,
  mkWorkDir,
  RM_DIR,
  readSource,
  sha256File,
  memGuard,
} = require('./runtime');
const {
  HEIC_EXT,
  sniff,
  jpegOrientation,
  segIs,
  metaSegmentsFromJpeg,
  otherSegments,
  optimizedBy,
  jfifDensity,
  pngHasText,
  pngIsAnimated,
  iccSegments,
  transplantJpegMetadata,
  jpegTrailer,
  jpegCheckResult,
  extractMpf,
  rotateSecondaries,
  extractApp14,
  spliceApp14,
  extractPngMeta,
  joinIcc,
  iccUse,
  pngWithoutIcc,
  isIccSeg,
  jpegWithIcc,
  fixContainerLengths,
  finalizeJpeg,
  pngMetaSegments,
  readPnm,
  orientRaw,
  exifUpright,
  pngHasAlpha,
  pngHasIcc,
  jpegComponents,
  jpegNeedsDecode,
  jpegSampling,
  imageDims,
  exifMake,
  looksLikeGraphic,
} = require('./media');
const {
  WEBP_EXT, TIFF_EXT, resizeTarget, resample, metaPolicy, applyMetaPolicy, stripMpfPlaces, minimalExifTiff, exifSetDims, exifSegOf, xmpSegOf, stripGpsTiff, scrubMakerPlaces, exifOrientation, webpWithMeta,
  rewriteJpegMeta, decodeWebp, decodeTiff, foreignDims,
} = require('./inputs');

// ---------------------------------------------------------------- quality presets
// target: SSIMULACRA2 score. baMax: Butteraugli max-norm limit (final validation).
// grainMin: 10th-percentile fraction of fine grain/texture energy kept in noisy tiles.
function qualityGates(opts) {
  const t = opts.target;
  return {
    target: t,
    baMax: opts.baMax != null ? opts.baMax : +(1.4 + Math.max(0, 90 - t) * 0.1).toFixed(2),
    grainMin: opts.grainMin != null ? opts.grainMin : +(0.92 - Math.max(0, 90 - t) * 0.022).toFixed(3),
  };
}

const SPEED = {
  // Instant: one Jpegli encode at the measured setting for the target (d 1.6 at Auto), no scoring.
  instant:  { probes: 0, probesOther: 0, tol: 0, butteraugli: false, oneShot: true },
  fast:     { probes: 3, probesOther: 0, tol: 2.0, butteraugli: false },
  balanced: { probes: 4, probesOther: 3, tol: 1.2, butteraugli: true },
  max:      { probes: 7, probesOther: 7, tol: 0.4, butteraugli: true },
};

/** Decode with Chromium (nativeImage) and write a binary PPM for MozJPEG,
 *  whose old cjpeg build only reads PPM/BMP/Targa. */
async function writePPM(srcInTmp, ppmPath, dims) {
  await memGuard(dims, 4, { waitMs: 0 }); // runs inside a CPU slot: never wait here
  const img = nativeImage.createFromPath(srcInTmp);
  if (img.isEmpty()) throw new Error('decode failed');
  const { width, height } = img.getSize();
  const bgra = img.toBitmap();
  const header = Buffer.from(`P6\n${width} ${height}\n255\n`, 'ascii');
  const rgb = Buffer.allocUnsafe(width * height * 3);
  for (let i = 0, j = 0; i < bgra.length; i += 4, j += 3) {
    rgb[j] = bgra[i + 2]; rgb[j + 1] = bgra[i + 1]; rgb[j + 2] = bgra[i];
  }
  await fsp.writeFile(ppmPath, Buffer.concat([header, rgb]));
}

// ---------------------------------------------------------------- scorer
// One ppscore process per image: decodes the original once, keeps its SSIMULACRA2
// reference data in memory, and scores each candidate path written to stdin.
class Scorer {
  constructor(tmp, refName) {
    this.tmp = tmp; this.refName = refName; this.queue = []; this.buf = ''; this.dead = false; this.proc = null;
    this.native = hasBin('ppscore');
    this.threads = 3;
    this.bigRam = os.totalmem() >= 15.5e9;
  }
  // Started lazily: photos that need no scoring never spawn a checker.
  start() {
    if (this.proc || !this.native) return this.ready || Promise.resolve();
    // >= 16 GB RAM: 3 workers even for 24-48 MP photos (the memory budget limits concurrency);
    // smaller machines let ppscore pick its low-memory single-worker mode above 16 MP.
    this.proc = spawn(exe('ppscore'), this.bigRam ? [this.refName, '--threads', '3'] : [this.refName], { cwd: this.tmp, windowsHide: true });
    CHILDREN.add(this.proc);
    const untrack = () => CHILDREN.delete(this.proc);
    this.proc.on('close', untrack);
    this.proc.on('error', untrack);
    this.exited = new Promise((res) => this.proc.on('close', res));
    this.ready = new Promise((res, rej) => {
      this.queue.push({
        res: (l) => {
          const m = /^READY (\d+) (\d+)/.exec(l);
          if (!m) return rej(new Error('quality checker: ' + l));
          this.threads = this.bigRam || (+m[1] * +m[2]) / 1e6 <= 16 ? 3 : 1; // matches ppscore's worker count
          res();
        },
        rej,
      });
    });
    this.ready.catch(() => {}); // surfaced through score(); never an unhandled rejection
    this.proc.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
        const w = this.queue.shift(); if (w) w.res(line);
      }
    });
    // Always drain stderr so warnings from libjxl/libpng/lcms can never fill the OS pipe buffer and deadlock.
    this.errTail = '';
    if (this.proc.stderr) {
      this.proc.stderr.on('data', (d) => { this.errTail = (this.errTail + d).slice(-2048); });
    }
    this.proc.stdin.on('error', () => {});
    const fail = (e) => { this.dead = true; while (this.queue.length) this.queue.shift().rej(e); };
    this.proc.on('error', fail);
    this.proc.on('close', () => fail(new Error('quality checker exited')));
    return this.ready;
  }
  async score(file, withBa = false, timeoutMs = 10 * 60 * 1000) {
    if (!this.native) return this.scoreCli(file);
    await this.start();
    const t0 = Date.now();
    // ppscore runs 3 blur threads; Butteraugli adds more work. Reserve slots accordingly.
    const line = await slotted(this.threads, () => new Promise((res, rej) => {
      if (this.dead) return rej(new Error('quality checker not running'));
      const entry = { res: (v) => { clearTimeout(timer); res(v); }, rej: (e) => { clearTimeout(timer); rej(e); } };
      const timer = setTimeout(() => {
        try { this.proc.kill(); } catch {}
        entry.rej(new Error('quality checker timed out'));
      }, timeoutMs);
      this.queue.push(entry);
      this.proc.stdin.write((withBa === 'only' ? 'BO ' : withBa ? 'BA ' : '') + file + '\n'); // BO: Butteraugli without the score
    }));
    recordProfile(withBa === 'only' ? 'ba' : withBa ? 'score+ba' : 'score', Date.now() - t0);
    const m = line.split(/\s+/);
    if (m[0] !== 'OK') throw new Error('quality check failed: ' + line);
    return { s2: +m[1], ba: +m[2], ba3: +m[3], grain: +m[4], grainLow: +m[5] };
  }
  async scoreCli(file) { // fallback when ppscore is unavailable
    const s = await slotted(1, () => run('ssimulacra2', [this.refName || 'in', file], this.tmp));
    const m = /(-?\d+(?:\.\d+)?)\s*$/.exec(s.out.trim());
    if (s.code !== 0 || !m) throw new Error('quality check failed');
    return { s2: parseFloat(m[1]), ba: -1, ba3: -1, grain: null, grainLow: 0, fallback: true }; // no Butteraugli / detail measure here
  }
  // Resolves once the checker has exited, so its temp files can be deleted safely.
  async close() {
    if (!this.proc) return;
    try { if (!this.dead) { this.proc.stdin.write('quit\n'); this.proc.stdin.end(); } } catch {}
    const t = setTimeout(() => { try { this.proc.kill(); } catch {} }, 5000);
    await this.exited; clearTimeout(t);
  }
}

// ---------------------------------------------------------------- encoders
// Each lossy encoder exposes a quality knob k where higher k = higher quality,
// a predicted starting point for a SSIMULACRA2 target, and its local slope
// (score points per knob unit) used by the secant search.
/** Jpegli progressive packing level (-p 0/1/2): 'auto' uses faster -p 1 in Instant and smallest -p 2 otherwise. */
function jpegliProgLevel(opts) {
  if (opts && opts.progressive === false) return '0';
  const p = opts ? opts.progressiveLevel : undefined;
  if (p === 0 || p === '0' || p === 'fastest') return '0';
  if (p === 1 || p === '1' || p === 'faster') return '1';
  if (p === 2 || p === '2' || p === 'smallest') return '2';
  return opts && opts.speed === 'instant' ? '1' : '2';
}

/** The camera data, XMP and colour profile this photo keeps (ctx.metaSegs: the metadata choice is already
 *  applied), as files for the WebP, AVIF and JPEG XL encoders. They get their metadata only from here:
 *  what they would read from the work copy depends on the format and on the program, and could still
 *  hold a location that was to be removed. */
async function writeSideMeta(ctx) {
  const m = extractPngMeta(ctx.metaSegs) || {}, tiff = m.exifTiff || ctx.bigExif || null, icc = joinIcc(ctx.lateIcc || ctx.metaSegs);
  ctx.side = { exifTiff: tiff, xmp: m.xmp || null, icc };
  if (tiff) { await fsp.writeFile(path.join(ctx.tmp, 'exif.tif'), tiff); await fsp.writeFile(path.join(ctx.tmp, 'exif.bin'), Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])); }
  if (m.xmp) await fsp.writeFile(path.join(ctx.tmp, 'xmp.xml'), m.xmp);
}
const avifMeta = ({ side }) => ['--ignore-exif', '--ignore-xmp', ...(side.exifTiff ? ['--exif', 'exif.bin'] : []), ...(side.xmp ? ['--xmp', 'xmp.xml'] : [])];
const jxlMeta = ({ side }) => ['-x', side.exifTiff ? 'exif=exif.tif' : 'strip=exif', '-x', side.xmp ? 'xmp=xmp.xml' : 'strip=xmp'];
/** cwebp on Windows passes on no metadata but the colour profile, so all of it is added here. */
async function cwebp(ctx, args, out) {
  const r = await run('cwebp', [...args, '-mt', '-metadata', 'none', '-quiet', ctx.inName, '-o', out], ctx.tmp), f = path.join(ctx.tmp, out);
  if (r.code === 0 && fs.existsSync(f)) await fsp.writeFile(f, webpWithMeta(await fsp.readFile(f), ctx.side));
  return r;
}

const ENCODERS = {
  jpegli: {
    label: 'Jpegli', ext: '.jpg', family: 'jpg', alpha: false,
    range: [-6.0, -0.2], step: 0.03, slope: 6.0, // k = -distance
    predict: (t) => -Math.min(5, Math.max(0.25, 0.72 * Math.exp((90 - t) * 0.08))), // ~1.6 at 80, measured median on iPhone/camera JPEGs
    show: (k) => `d ${(-k).toFixed(2)}`,
    encode: (ctx, k, out) => {
      const a = [ctx.inName, out, '-d', (-k).toFixed(3), '-p', jpegliProgLevel(ctx.opts)];
      if (ctx.opts.chroma444) a.push('--chroma_subsampling=444');
      return run('cjpegli', a, ctx.tmp);
    },
  },
  mozjpeg: {
    label: 'MozJPEG', ext: '.jpg', family: 'jpg', alpha: false,
    range: [30, 99], step: 1, int: true, slope: 0.8,
    predict: (t) => Math.round(Math.min(97, Math.max(40, 92 - (90 - t) * 0.9))), // ~83 at 80
    show: (k) => `q ${k}`,
    // JPEG sources are read directly by cjpeg (same libjpeg-turbo decode the scorer uses as
    // its reference). If this cjpeg build can't read JPEG, fall back to a Chromium (libjpeg-turbo)
    // decode to PPM. HEIC: exact pixels from the HEIC decoder. EXIF/ICC are transplanted after.
    prepare: async (ctx) => {
      if (ctx.ppm || ctx.isJpeg) return;
      if (!fs.existsSync(path.join(ctx.tmp, 'src.ppm'))) await writePPM(path.join(ctx.tmp, ctx.inName), path.join(ctx.tmp, 'src.ppm'), ctx.dims);
      ctx.ppm = 'src.ppm';
    },
    encode: (ctx, k, out) => {
      const a = ['-quality', String(k), '-optimize'];
      if (ctx.opts.progressive && jpegliProgLevel(ctx.opts) !== '0') a.push('-progressive');
      if (ctx.opts.chroma444 || ctx.src444) a.push('-sample', '1x1');
      const go = (input) => run('mozcjpeg', [...a, '-outfile', out, input], ctx.tmp);
      if (ctx.isJpeg && !ctx.ppm) {
        return go(ctx.inName).then(async (r) => {
          if (r.code === 0 && fs.existsSync(path.join(ctx.tmp, out))) return r;
          await writePPM(path.join(ctx.tmp, ctx.inName), path.join(ctx.tmp, 'src.ppm'), ctx.dims);
          ctx.ppm = 'src.ppm';
          return go(ctx.ppm);
        });
      }
      return go(ctx.ppm);
    },
  },
  webp: {
    label: 'WebP', ext: '.webp', family: 'webp', alpha: true,
    range: [30, 100], step: 1, int: true, slope: 0.6,
    predict: (t) => Math.round(Math.min(98, Math.max(40, 90 - (90 - t) * 1.3))),
    show: (k) => `q ${k}`,
    encode: (ctx, k, out) => cwebp(ctx, ['-q', String(k), '-m', '6', '-sharp_yuv'], out),
    decode: (ctx, file, png) => run('dwebp', [file, '-o', png], ctx.tmp),
  },
  avif: {
    label: 'AVIF', ext: '.avif', family: 'avif', alpha: true,
    range: [20, 99], step: 1, int: true, slope: 0.5,
    predict: (t) => Math.round(Math.min(97, Math.max(30, 86 - (90 - t) * 1.5))),
    show: (k) => `q ${k}`,
    encode: (ctx, k, out) => run('avifenc', ['-q', String(k), '-s', String(ctx.opts.avifSpeed), '-j', 'all', ...avifMeta(ctx), ctx.inName, out], ctx.tmp),
    decode: (ctx, file, png) => run('avifdec', [file, png], ctx.tmp),
  },
  jxl: {
    label: 'JPEG XL', ext: '.jxl', family: 'jxl', alpha: true,
    range: [-6.0, -0.2], step: 0.03, slope: 8.0,
    predict: (t) => -Math.min(5, Math.max(0.25, 0.75 * Math.exp((90 - t) * 0.1))),
    show: (k) => `d ${(-k).toFixed(2)}`,
    encode: (ctx, k, out) => run('cjxl', [ctx.inName, out, '-d', (-k).toFixed(3), '-e', '7', '--lossless_jpeg=0', ...jxlMeta(ctx), '--quiet'], ctx.tmp),
    decode: (ctx, file, png) => run('djxl', [file, png, '--quiet'], ctx.tmp),
  },
};

// Lossless candidates (score = 100 by construction)
const LOSSLESS = {
  png: {
    label: 'PNG (oxipng)', ext: '.png', family: 'png', forPng: true,
    encode: async (ctx, out) => {
      const raw = ctx.opts.oxipngLevel != null && Number.isFinite(+ctx.opts.oxipngLevel) ? +ctx.opts.oxipngLevel : 2;
      // Metadata removed: what shows the picture correctly stays (colour profile, gamma, animation), and what
      // may stay of the camera data is put back. Otherwise only signatures go: void once the file is rewritten.
      const clean = ctx.metaStripped || metaPolicy(ctx.opts) === 'none';
      const r = await run('oxipng', ['-o', String(Math.min(6, Math.max(0, Math.round(raw)))), ...(clean ? ['--keep', 'display,gAMA,cHRM'] : ['--strip', 'caBX,dSIG']), '--alpha', '-q', '--out', out, ctx.inName], ctx.tmp);
      const f = path.join(ctx.tmp, out), keep = clean && extractPngMeta(ctx.metaSegs);
      if (keep && r.code === 0 && fs.existsSync(f)) await fsp.writeFile(f, heic.pngWithMeta(await fsp.readFile(f), keep));
      return r;
    },
  },
  jxl: {
    label: 'JPEG XL lossless', ext: '.jxl', family: 'jxl', forPng: true, forJpeg: true,
    // For JPEG input cjxl does bit-exact, reversible JPEG recompression by default.
    encode: (ctx, out) => run('cjxl', ctx.isJpeg ? [ctx.inName, out, '--quiet'] : [ctx.inName, out, '-d', '0', '-e', '7', ...jxlMeta(ctx), '--quiet'], ctx.tmp),
  },
  webp: {
    label: 'WebP lossless', ext: '.webp', family: 'webp', forPng: true,
    encode: (ctx, out) => cwebp(ctx, ['-lossless', '-z', '9'], out),
  },
};

const COMPAT_RANK = { jpg: 0, png: 0, webp: 1, avif: 2, jxl: 3 };

async function scoreCandidate(ctx, enc, file, withBa = false) {
  let cmp = file;
  if (enc.decode) {
    cmp = file + '.png';
    const d = await slotted(1, () => enc.decode(ctx, file, cmp));
    if (d.code !== 0) throw new Error(`${enc.label}: could not decode output for scoring`);
  }
  return ctx.scorer.score(cmp, withBa);
}

/** Why a lossy result may not be saved, or null when it meets the selected quality.
 *  The last word before anything is written: the measured file must have passed every check of
 *  the chosen speed at its full size. Instant measures nothing by design (fixed setting). */
function qualityProblem(c, ctx) {
  if (!c || c.lossless) return null;
  const g = ctx.gates, sp = ctx.speed || {};
  if (sp.oneShot && c.score == null) return null;
  if (c.belowTarget) return 'below the quality target';
  if (c.unverified) return 'not measured on the full photo';
  if (typeof c.score !== 'number' || !Number.isFinite(c.score)) return 'quality measurement missing or invalid';
  if (c.score < g.target) return `below the quality target (${c.score.toFixed(1)} < ${g.target})`;
  if (c.grain != null && (!Number.isFinite(c.grain) || c.grain < g.grainMin)) return 'fine detail below the threshold';
  if (sp.butteraugli) {
    if (c.ba == null || Number.isNaN(c.ba)) return 'not validated';
    // -1: Butteraugli could not be measured. Only transparent pictures have a known reason for
    // that; for anything else the result counts as unvalidated.
    if (c.ba < 0 && !ctx.alpha) return 'Butteraugli could not be measured';
    if (c.ba >= 0 && c.ba > g.baMax) return 'Butteraugli over the limit';
  }
  return null;
}

/** Secant search on the quality knob: smallest output meeting the SSIMULACRA2 target
 *  and the grain-retention floor, with early termination. */
async function searchEncoder(ctx, key, onStage, maxProbes, startK = null) {
  const enc = ENCODERS[key];
  const g = ctx.gates, sp = ctx.speed;
  if (enc.prepare) await enc.prepare(ctx);
  let n = 0;
  const probes = [];
  const clamp = (k) => Math.min(enc.range[1], Math.max(enc.range[0], enc.int ? Math.round(k) : +k.toFixed(3)));
  const tryK = async (k) => {
    const out = `${key}_${n++}${enc.ext}`;
    onStage(`${enc.label} ${enc.show(k)}`);
    const r = await slotted(1, () => enc.encode(ctx, k, out));
    if (r.code !== 0 || !fs.existsSync(path.join(ctx.tmp, out))) throw new Error(`${enc.label}: ${tail(r)}`);
    if (enc.family === 'jpg') {
      const op = path.join(ctx.tmp, out);
      await fsp.writeFile(op, finalizeJpeg(ctx, await fsp.readFile(op)));
    }
    const q = await scoreCandidate(ctx, enc, out);
    const size = (await fsp.stat(path.join(ctx.tmp, out))).size;
    const pass = q.s2 >= g.target && q.grain >= g.grainMin;
    const p = { k, file: out, size, pass, ...q };
    probes.push(p);
    return p;
  };
  const aim = g.target + sp.tol / 2;
  let k = clamp(startK != null ? startK : enc.predict(g.target));
  // Up to 3 tries more for the main encoder when nothing has passed yet: it is often a hair short.
  const goOn = (i) => i < maxProbes || (key === ctx.primary && i < maxProbes + 3 && !probes.some((p) => p.pass));
  for (let i = 0; goOn(i); i++) {
    if (probes.some((p) => Math.abs(p.k - k) < enc.step * 0.5)) break;
    const p = await tryK(k);
    const best = probes.filter((x) => x.pass).sort((a, b) => a.size - b.size)[0];
    if (best) ctx.bestSize = Math.min(ctx.bestSize || Infinity, best.size);
    // Early termination: passing and within tolerance of the target.
    if (best && best.s2 - g.target <= sp.tol && best.grain >= g.grainMin) break;
    // A failing probe that is already larger than the best result so far can't win.
    if (!p.pass && ctx.bestSize && p.size >= ctx.bestSize && key !== ctx.primary) break;
    // Bracket: highest failing k (lo) and lowest passing k (hi).
    const fails = probes.filter((x) => !x.pass), passes = probes.filter((x) => x.pass);
    const lo = fails.length ? Math.max(...fails.map((x) => x.k)) : null;
    const hi = passes.length ? Math.min(...passes.map((x) => x.k)) : null;
    let next;
    const s2pts = probes.filter((x) => x.s2 > -50).sort((a, b) => a.k - b.k);
    if (s2pts.length >= 2) {
      // Secant on the two probes closest to the aim score.
      const two = s2pts.slice().sort((a, b) => Math.abs(a.s2 - aim) - Math.abs(b.s2 - aim)).slice(0, 2);
      const slope = (two[1].s2 - two[0].s2) / (two[1].k - two[0].k || 1e-9);
      next = slope > 0.01 ? two[0].k + (aim - two[0].s2) / slope : null;
    }
    if (next == null || !isFinite(next)) next = p.k + (aim - p.s2) / enc.slope;
    // Grain failure with a passing score: need more quality than the score suggests.
    if (p.s2 >= g.target && p.grain < g.grainMin) {
      const far = p.k + enc.step * 4 * (enc.int ? 1 : 3), near = p.k + enc.step * (enc.int ? 1 : 2);
      // With two tries, their grain tells how far to go; a blind step often overshot by a lot.
      const q = probes.filter((x) => x !== p && x.grain != null && x.k !== p.k).sort((a, b) => Math.abs(a.k - p.k) - Math.abs(b.k - p.k))[0];
      const rise = q ? (p.grain - q.grain) / (p.k - q.k) : 0;
      next = Math.max(next, rise > 0 ? Math.max(near, Math.min(far, p.k + (g.grainMin + 0.03 - p.grain) / rise)) : far);
    }
    // Stay strictly inside the bracket.
    if (lo != null && next <= lo) next = hi != null ? (lo + hi) / 2 : lo + enc.step * (enc.int ? 1 : 3);
    if (hi != null && next >= hi) next = lo != null ? (lo + hi) / 2 : hi - enc.step * (enc.int ? 1 : 3);
    k = clamp(next);
    if (lo != null && hi != null && hi - lo <= enc.step * 1.5) break;
  }
  const passes = probes.filter((x) => x.pass).sort((a, b) => a.size - b.size);
  const best = passes[0] || probes.slice().sort((a, b) => b.s2 - a.s2)[0];
  return {
    key, label: enc.label, ext: enc.ext, family: enc.family, file: best.file, size: best.size,
    score: best.s2, grain: best.grain, setting: enc.show(best.k), k: best.k, belowTarget: !best.pass, probes: probes.length,
  };
}

function pickWinner(candidates, opts) {
  const passing = candidates.filter((c) => !c.belowTarget && !c.rejected);
  const pool = (passing.length ? passing : candidates.filter((c) => !c.rejected)).slice().sort((a, b) => a.size - b.size);
  let winner = pool[0] || null;
  if (winner) {
    // Prefer the most compatible format unless a newer one saves >= compatMargin %.
    const margin = 1 - opts.compatMargin / 100;
    const smallest = winner;
    for (const c of pool) {
      if (COMPAT_RANK[c.family] < COMPAT_RANK[winner.family] && smallest.size > c.size * margin) winner = c;
    }
  }
  return winner;
}

const JPEGTRAN_ORIENT = {
  2: ['-flip', 'horizontal'],
  3: ['-rotate', '180'],
  4: ['-flip', 'vertical'],
  5: ['-transpose'],
  6: ['-rotate', '90'],
  7: ['-transverse'],
  8: ['-rotate', '270'],
};
let jpegtranHasRevert = true; // MozJPEG jpegtran needs -revert to skip slow progressive crushing on temp files

/** Copy the source into a fresh temp folder and run every allowed encoder. */
async function buildCandidates(file, opts, onStage) {
  const src = file.path;
  const head = await readSource(src);
  // Real format from the file's first bytes (a PNG named .jpg, a JPEG named .png, ...).
  const kind = sniff(head);
  if (!kind) throw new Error(head.length ? 'Not a supported image (unknown or damaged file)' : 'Empty file');
  // "isHeic" = any input that is decoded and converted (HEIC, WebP, TIFF): never re-saved in its own format.
  const isHeic = kind === 'heic' || kind === 'webp' || kind === 'tiff', isJpeg = kind === 'jpeg';
  const rawExt = path.extname(src), lowExt = rawExt.toLowerCase();
  const ext = isJpeg ? (/^\.(jpe?g|jfif)$/.test(lowExt) ? rawExt : '.jpg')
    : kind === 'heic' ? (HEIC_EXT.has(lowExt) ? rawExt : '.heic')
    : kind === 'webp' ? (WEBP_EXT.has(lowExt) ? rawExt : '.webp')
    : kind === 'tiff' ? (TIFF_EXT.has(lowExt) ? rawExt : '.tif')
    : (lowExt === '.png' ? rawExt : '.png');
  const tmp = await mkWorkDir();
  try { return await buildCandidatesIn(file, opts, onStage, { src, head, isHeic, isJpeg, ext, tmp, kind }); }
  catch (e) { await fsp.rm(tmp, RM_DIR).catch(() => {}); throw e; } // never leave temp files behind
}

const BAD_ICC = 'The colour profile of this picture is damaged or made for another kind of picture - not carried over';
const isGray = (rgba) => { for (let i = 0; i < rgba.length; i += 4) if (rgba[i] !== rgba[i + 1] || rgba[i] !== rgba[i + 2]) return false; return true; };

async function buildCandidatesIn(file, opts, onStage, { src, head, isHeic, isJpeg, ext, tmp, kind }) {
  const pol = metaPolicy(opts), fmtsIn = opts.formats || {};
  const note = (t) => { (ctx.notes = ctx.notes || []).push(t); };
  const ctx = { tmp, inName: 'in' + (isJpeg ? '.jpg' : '.png'), isJpeg, wasJpeg: isJpeg, isHeic, opts };
  let work = head; // what the encoders read (a JPEG may lose an unusable colour profile first)
  ctx.gates = qualityGates(opts);
  ctx.speed = SPEED[opts.speed] || SPEED.balanced;
  if (isJpeg) {
    // Refuse damaged JPEGs instead of re-encoding the decoder's grey fill into a new file.
    if (head.length < 4 || head[0] !== 0xff || head[1] !== 0xd8) throw new Error('Not a valid JPEG file');
    ctx.metaSegs = [...(metaSegmentsFromJpeg(head) || []), ...otherSegments(head)];
    if (pol !== 'none') ctx.density = jfifDensity(head);
    const needGraphic = opts.detectGraphics !== false && !exifMake(ctx.metaSegs);
    // Full read of the compressed data (1/8 scale, or 1/4 PNM when an EXIF-less JPEG also needs
    // the screenshot/graphic check, merging two djpeg passes into one): damaged data would be
    // re-encoded as the decoder's guess - keep the original instead.
    await fsp.writeFile(path.join(tmp, ctx.inName), head); // the work copy; nothing else is written for this check
    ctx.copied = true;
    const chkArgs = needGraphic ? ['-scale', '1/4', '-pnm', '-outfile', 'g.pnm', ctx.inName] : ['-scale', '1/8', '-outfile', NULDEV, ctx.inName];
    onStage('Checking file');
    const chk = await slotted(1, () => run('djpeg', chkArgs, tmp));
    const state = jpegCheckResult(chk);
    if (state === 'truncated') throw new Error('JPEG is truncated or damaged (no end marker) - skipped to avoid saving a broken image');
    if (state === 'damaged') throw new Error('JPEG data is damaged - original left untouched (re-saving would bake in the damage)');
    ctx.quirk = state === 'quirk'; // readable, but written in a non-standard way: decode with the reference decoder
    if (needGraphic && fs.existsSync(path.join(tmp, 'g.pnm'))) ctx.graphicPnm = 'g.pnm';
    if (jpegComponents(head) === 4) {
      const e = new Error('CMYK JPEG (print file) - converting to RGB would change its colours; only a lossless repack is attempted');
      e.keepLossless = true; throw e;
    }
    // A profile the encoder refuses (black-and-white scans often carry an RGB one): encoded without it.
    const icc = joinIcc(ctx.metaSegs), use = icc ? iccUse(icc, jpegComponents(head) === 1) : 'ok';
    if (use !== 'ok') {
      if (use === 'later' && !extractMpf(head)) ctx.lateIcc = ctx.metaSegs.filter(isIccSeg);
      else note(BAD_ICC);
      ctx.metaSegs = ctx.metaSegs.filter((s) => !isIccSeg(s));
      work = jpegWithIcc(head, []);
      await fsp.writeFile(path.join(tmp, ctx.inName), work);
    }
  }
  if (isHeic) {
    // Kept as it is instead of being converted: the result would lose or change something for good.
    const asIs = (m) => Object.assign(new Error(m), { keepLossless: true, notJpeg: true });
    if (kind === 'heic') {
      const hm = heic.heifMetadata(head);
      if (hm.wideColour) throw asIs('This HEIC uses wide-gamut or HDR colours without a colour profile - a JPEG would show them wrongly, so it is not converted');
      if (hm.hdrLayer) note('The HDR brightness layer of this HEIC is not carried over - the JPEG looks like the normal (non-HDR) photo');
      await memGuard(hm.dims || imageDims(head), hm.bits > 8 ? 8 : 4);
    }
    else if (kind === 'webp') await memGuard(foreignDims(head), 4);
    // TIFF: checked in decodeTiff, once the page to convert and its sample size are known
    onStage(kind === 'webp' ? 'Decoding WebP' : kind === 'tiff' ? 'Decoding TIFF' : 'Decoding HEIC');
    let raw = kind === 'webp' ? await decodeWebp(head, tmp) : kind === 'tiff' ? await decodeTiff(head) : await offload.heicDecode(head);
    if (raw.pages > 1) {
      const what = kind === 'tiff' ? `TIFF with ${raw.pages} pages` : `HEIC with ${raw.pages} pictures`;
      // in replace mode the other pictures would leave the folder together with the original
      if (opts.outputMode === 'overwrite') throw asIs(`${what} - replacing it would lose the others, so it is not converted`);
      note(`${what} - only the ${kind === 'tiff' ? 'largest' : 'main'} picture was converted`);
    }
    if (raw.icc && iccUse(raw.icc, false) !== 'ok') {
      if (iccUse(raw.icc, false) === 'later') { ctx.lateIcc = iccSegments(raw.icc); raw.icc = null; }
      else if (!raw.hasAlpha && iccUse(raw.icc, true) === 'ok' && isGray(raw.rgba)) raw.gray = true; // a gray profile needs a gray file
      else { raw.icc = null; note(BAD_ICC); }
    }
    let segs = [raw.exifTiff ? exifSegOf(raw.exifTiff) : null, raw.xmp ? xmpSegOf(raw.xmp) : null, raw.iptc || null, ...(raw.icc ? iccSegments(raw.icc) : [])].filter(Boolean);
    let exifTooBig = !!(raw.exifTiff && !segs.some((x) => segIs(x, 0xe1, 'Exif\0')));
    if (exifTooBig && pol !== 'none') note('Camera data (EXIF) is over 64 KB and does not fit into a JPEG - not carried over');
    if (raw.xmp && pol !== 'none' && !segs.some((x) => segIs(x, 0xe1, 'http://ns.adobe.com/'))) note('Extra data (XMP) is over 64 KB and does not fit into a JPEG - not carried over');
    ctx.hadMake = !!exifMake(segs);
    if (pol !== 'all') {
      const r = applyMetaPolicy(segs, pol);
      if (r.changed || (pol === 'none' && exifTooBig)) { segs = r.segs; ctx.metaStripped = true; if (pol === 'none') exifTooBig = false; }
    }
    const rz = resizeTarget(raw.width, raw.height, opts.resize);
    if (rz) {
      onStage('Resizing');
      if (raw.hasAlpha) raw = { ...raw, rgba: await resample(raw.rgba, raw.width, raw.height, 4, rz.w, rz.h), width: rz.w, height: rz.h };
      else {
        const n = raw.width * raw.height, rgb = Buffer.allocUnsafe(n * 3);
        for (let i = 0, j = 0; i < n * 4; i += 4, j += 3) { rgb[j] = raw.rgba[i]; rgb[j + 1] = raw.rgba[i + 1]; rgb[j + 2] = raw.rgba[i + 2]; }
        const small = await resample(rgb, raw.width, raw.height, 3, rz.w, rz.h), m = rz.w * rz.h, rgba = Buffer.allocUnsafe(m * 4);
        for (let i = 0, j = 0; j < m * 3; i += 4, j += 3) { rgba[i] = small[j]; rgba[i + 1] = small[j + 1]; rgba[i + 2] = small[j + 2]; rgba[i + 3] = 255; }
        raw = { ...raw, rgba, width: rz.w, height: rz.h };
      }
      ctx.resized = true; segs = exifSetDims(segs, rz.w, rz.h);
    }
    if (kind !== 'heic') segs = exifSetDims(segs, raw.width, raw.height); // TIFF/WebP camera data may describe another size
    const exifNow = segs.find((x) => segIs(x, 0xe1, 'Exif\0')), xmpNow = segs.find((x) => segIs(x, 0xe1, 'http://ns.adobe.com/xap/1.0/\0'));
    // Only MozJPEG reads the PPM: Instant with Jpegli does without it.
    const needPpm = !!(fmtsIn.mozjpeg && !(ctx.speed.oneShot && fmtsIn.jpegli));
    const h = await offload.rasterToInput({ ...raw, needPpm, exifTiff: exifNow ? exifNow.buf.subarray(10) : (exifTooBig ? (pol === 'no-location' ? scrubMakerPlaces(stripGpsTiff(raw.exifTiff).tiff).tiff : raw.exifTiff) : null), xmp: xmpNow ? xmpNow.buf.subarray(33) : null });
    await fsp.writeFile(path.join(tmp, ctx.inName), h.png);
    if (h.ppm) await fsp.writeFile(path.join(tmp, 'src.ppm'), h.ppm);
    ctx.metaSegs = segs;
    if (exifTooBig) ctx.bigExif = h.exifTiff; // no room in a JPEG, but the other formats can hold it
    head = h.png;
    ctx.dims = { w: h.width, h: h.height };
  } else {
    if (!ctx.copied) await fsp.writeFile(path.join(tmp, ctx.inName), head);
    if (!isJpeg) {
      ctx.metaSegs = pngMetaSegments(head);
      const icc = joinIcc(ctx.metaSegs);
      // The encoders refuse a PNG whose profile is damaged or for another kind of picture (programs ignore such a profile).
      if (opts.pngLossy && opts.mode === 'smart' && icc && (iccUse(icc, head[25] === 0 || head[25] === 4) === 'bad' || ((head[25] === 0 || head[25] === 4) && icc.toString('latin1', 16, 20) !== 'GRAY'))) {
        head = pngWithoutIcc(head); note(BAD_ICC);
        ctx.metaSegs = ctx.metaSegs.filter((s) => !isIccSeg(s));
        await fsp.writeFile(path.join(tmp, ctx.inName), head);
      }
    }
    const pngExif = !isJpeg && (extractPngMeta(ctx.metaSegs) || {}).exifTiff, pngTurn = pngExif ? exifOrientation(pngExif) : 1;
    if (isJpeg) ctx.mpf = extractMpf(head); // HDR gain map / secondary images, if intact
    if (isJpeg) {
      ctx.trailer = jpegTrailer(head, ctx.mpf);
      if (ctx.trailer) (ctx.notes = ctx.notes || []).push('Extra data stored after the image (motion photo, camera extras) kept unchanged');
    }
    if (ctx.mpf && ctx.mpf.invalid) (ctx.notes = ctx.notes || []).push('The HDR layer (gain map) in this file was already damaged or cut off - not carried over');
    ctx.dims = imageDims(head);
    ctx.src444 = isJpeg && jpegSampling(head) === '444';
    const o0 = isJpeg ? jpegOrientation(head) : 1;
    ctx.hadMake = !!exifMake(ctx.metaSegs);
    if (pol !== 'all') {
      const r = applyMetaPolicy(ctx.metaSegs, pol);
      const extras = isJpeg ? pol === 'none' && ((ctx.mpf && !ctx.mpf.invalid) || ctx.trailer) : pngHasText(head, pol === 'none');
      const sec = isJpeg && pol === 'no-location' ? stripMpfPlaces(ctx.mpf) : { changed: false };
      if (r.changed || extras || sec.changed) {
        ctx.metaSegs = r.segs; ctx.metaStripped = true;
        if (sec.changed) { ctx.mpf = sec.mpf; ctx.metaSegs = fixContainerLengths(ctx.metaSegs, ctx.mpf.secondaries); }
        if (pol === 'none' && ctx.mpf) ctx.mpf = null; // an HDR layer needs the metadata that describes it
        if (ctx.trailer) { ctx.trailer = null; ctx.notes = (ctx.notes || []).filter((x) => !/^Extra data stored after the image/.test(x)); note('Extra data stored after the image (motion photo, camera extras) removed with the metadata'); }
        // a photo that stays sideways still needs its orientation
        const o1 = isJpeg ? (opts.autoRotate === false ? o0 : 1) : pngTurn;
        if (pol === 'none' && o1 > 1) ctx.metaSegs = [exifSegOf(minimalExifTiff(o1)), ...ctx.metaSegs];
        // the work copy must not carry what was removed (WebP/AVIF/JPEG XL encoders read it from there)
        if (isJpeg) await fsp.writeFile(path.join(tmp, ctx.inName), rewriteJpegMeta(work, ctx.metaSegs));
      }
    }
    if (!isJpeg && opts.resize && resizeTarget(ctx.dims ? ctx.dims.w : 0, ctx.dims ? ctx.dims.h : 0, opts.resize)) note('Resize is not applied to PNG files');
    // Auto-rotate: make the pixels upright and set EXIF orientation to 1, so every viewer
    // shows the photo correctly. Skipped when an intact HDR gain map would end up misaligned.
    const o = o0;
    const hasGain = !!(ctx.mpf && !ctx.mpf.invalid);
    const wantRotate = o > 1 && o <= 8 && opts.autoRotate !== false;
    // Resize target for the picture as it is displayed (a sideways photo has width and height swapped).
    const shown = ctx.dims ? (o >= 5 && o <= 8 ? { w: ctx.dims.h, h: ctx.dims.w } : ctx.dims) : null;
    const rz0 = isJpeg && shown ? resizeTarget(shown.w, shown.h, opts.resize) : null;
    if (wantRotate || rz0) {
      onStage(wantRotate ? 'Rotating upright' : 'Resizing');
      // Photos with an HDR gain map: rotate the gain map too, or leave everything as it was.
      const scale = rz0 && shown ? rz0.w / shown.w : 1;
      let rotSec = wantRotate && hasGain ? await rotateSecondaries(ctx.mpf, o, tmp, scale).catch(() => null) : null;
      const doRotate = wantRotate && (!hasGain || !!rotSec);
      if (!rotSec && rz0 && hasGain) rotSec = await rotateSecondaries(ctx.mpf, 1, tmp, scale).catch(() => null); // resize only
      if (doRotate || rz0) {
        let rotatedFast = false;
        const app14 = isJpeg ? extractApp14(head) : [];
        // Fast path: lossless DCT-domain rotation via jpegtran -perfect (avoids full decode + 72 MB PNG encode).
        if (doRotate && !rz0 && isJpeg && !ctx.quirk && !jpegNeedsDecode(head) && JPEGTRAN_ORIENT[o]) {
          const rotPath = path.join(tmp, 'rot.jpg');
          const runJt = (withRev) => slotted(1, () => run('jpegtran', [...(withRev ? ['-revert'] : []), '-perfect', '-copy', 'icc', ...JPEGTRAN_ORIENT[o], '-outfile', 'rot.jpg', ctx.inName], tmp));
          const withRevert = jpegtranHasRevert; // another photo may clear the flag while this one runs
          let jr = await runJt(withRevert);
          if (jr.code !== 0 && withRevert && /revert|usage/i.test(jr.err)) {
            jpegtranHasRevert = false;
            jr = await runJt(false);
          }
          if (jr.code === 0 && fs.existsSync(rotPath)) {
            try {
              const fd = await fsp.open(rotPath, 'r');
              let rotHead;
              try { const b = Buffer.alloc(65536); const { bytesRead } = await fd.read(b, 0, b.length, 0); rotHead = b.subarray(0, bytesRead); }
              finally { await fd.close(); }
              const rd = imageDims(rotHead);
              const expW = ctx.dims ? (o >= 5 ? ctx.dims.h : ctx.dims.w) : null;
              const expH = ctx.dims ? (o >= 5 ? ctx.dims.w : ctx.dims.h) : null;
              if (rd && (!ctx.dims || (rd.w === expW && rd.h === expH))) {
                ctx.inName = 'rot.jpg'; ctx.rotated = o; ctx.dims = rd;
                ctx.metaSegs = exifUpright(ctx.metaSegs, o);
                if (rotSec) { ctx.mpf.secondaries = rotSec; ctx.metaSegs = fixContainerLengths(ctx.metaSegs, rotSec); }
                const needNonJpgMeta = !!(opts.formats && (opts.formats.webp || opts.formats.avif || opts.formats.jxl));
                if (app14.length || needNonJpgMeta) {
                  let rotBuf = await fsp.readFile(rotPath);
                  if (app14.length) rotBuf = spliceApp14(rotBuf, app14);
                  if (needNonJpgMeta && ctx.metaSegs.length) rotBuf = transplantJpegMetadata(ctx.metaSegs, rotBuf);
                  await fsp.writeFile(rotPath, rotBuf);
                }
                rotatedFast = true;
              }
            } catch {}
          }
          if (!rotatedFast) await fsp.rm(rotPath, { force: true }).catch(() => {});
        }
        if (!rotatedFast) {
          await memGuard(ctx.dims, 3);
          const d = await slotted(1, () => run('djpeg', ['-outfile', 'raw.pnm', ctx.inName], tmp));
          if ((d.code === 0 || jpegCheckResult(d) === 'quirk') && fs.existsSync(path.join(tmp, 'raw.pnm'))) {
            try {
              let up = readPnm(await fsp.readFile(path.join(tmp, 'raw.pnm')));
              if (doRotate) up = orientRaw(up, o);
              const icc = joinIcc(ctx.metaSegs);
              if (doRotate) ctx.metaSegs = exifUpright(ctx.metaSegs, o);
              if (rotSec) { ctx.mpf.secondaries = rotSec; ctx.metaSegs = fixContainerLengths(ctx.metaSegs, rotSec); }
              if (rz0) {
                // stored size of the target: swapped back when the photo stays sideways
                const tw = !doRotate && o >= 5 && o <= 8 ? rz0.h : rz0.w, th = !doRotate && o >= 5 && o <= 8 ? rz0.w : rz0.h;
                onStage('Resizing');
                up = { w: tw, h: th, c: up.c, data: await resample(up.data, up.w, up.h, up.c, tw, th) };
                ctx.resized = true; ctx.metaSegs = exifSetDims(ctx.metaSegs, tw, th);
              }
              await fsp.writeFile(path.join(tmp, 'in.png'), heic.encodePNGraw(up.w, up.h, up.c, up.data, icc, 0));
              // MozJPEG reads a PPM; Instant (Jpegli only) does not need it.
              const needPpm = !ctx.speed.oneShot || !fmtsIn.jpegli;
              if (needPpm) await fsp.writeFile(path.join(tmp, 'src.ppm'), Buffer.concat([Buffer.from(`${up.c === 1 ? 'P5' : 'P6'}\n${up.w} ${up.h}\n255\n`, 'ascii'), up.data]));
              await fsp.rm(path.join(tmp, 'raw.pnm'), { force: true });
              ctx.inName = 'in.png'; ctx.isJpeg = false; ctx.ppm = needPpm ? 'src.ppm' : null; if (doRotate) ctx.rotated = o; ctx.dims = { w: up.w, h: up.h };
            } catch (e) { if (rz0) throw new Error('Resize failed: ' + String((e && e.message) || e)); /* else unsupported (e.g. CMYK): keep the orientation tag */ }
          }
        }
      }
    }
  }
  if (ctx.isJpeg && (jpegNeedsDecode(head) || ctx.quirk)) {
    await memGuard(ctx.dims, 3);
    const d = await slotted(1, () => run('djpeg', ['-outfile', 'dec.pnm', ctx.inName], tmp));
    if (d.code !== 0 && jpegCheckResult(d) !== 'quirk') throw new Error('Could not decode this JPEG variant');
    const raw = readPnm(await fsp.readFile(path.join(tmp, 'dec.pnm')));
    const icc = joinIcc(ctx.metaSegs);
    await fsp.writeFile(path.join(tmp, 'in.png'), heic.encodePNGraw(raw.w, raw.h, raw.c, raw.data, icc, 0));
    await fsp.rename(path.join(tmp, 'dec.pnm'), path.join(tmp, 'src.ppm'));
    ctx.inName = 'in.png'; ctx.isJpeg = false; ctx.ppm = 'src.ppm';
  }
  // Quality metrics can't judge tiny images (thin strips, icons): use the fixed standard setting.
  if (ctx.dims && Math.min(ctx.dims.w, ctx.dims.h) < 64 && !ctx.speed.oneShot) { ctx.speed = { ...SPEED.instant }; note('Too narrow for the quality check - the standard setting was used, not measured'); }
  const alpha = !isJpeg && pngHasAlpha(head);
  ctx.alpha = alpha;
  // PNG with an embedded colour profile: Chromium's decode may colour-convert, so skip MozJPEG.
  const mozOk = isJpeg || isHeic || !pngHasIcc(head);
  const fmts = opts.formats;
  const candidates = [];
  const errors = [];
  if (fmts.webp || fmts.avif || fmts.jxl) await writeSideMeta(ctx);
  if (ctx.lateIcc && (fmts.avif || fmts.jxl)) note('The unusual colour profile of this picture does not fit into AVIF or JPEG XL files');
  if (ctx.metaStripped) note(pol === 'none' ? 'Metadata removed (colour profile kept)' : 'Location data removed' + (!isJpeg && !isHeic ? ' (text notes stored in this PNG went with it)' : ''));
  if (ctx.resized && ctx.dims) note(`Resized to ${ctx.dims.w} x ${ctx.dims.h}`);
  ctx.scorer = new Scorer(tmp, ctx.inName);
  ctx.scorer.refName = ctx.inName;
  // Screenshots and graphics: stricter quality (High preset) and full colour detail for text.
  if (opts.detectGraphics !== false && await looksLikeGraphic(ctx).catch(() => false)) {
    ctx.graphic = true;
    ctx.gates = qualityGates({ ...opts, target: Math.max(opts.target, 88) });
    ctx.opts = { ...ctx.opts, chroma444: true };
    note('Screenshot or graphic detected - stricter quality and full colour detail used');
  }
  try {
    const grayProfile = ctx.side && ctx.side.icc && ctx.side.icc.toString('latin1', 16, 20) === 'GRAY'; // WebP pictures are always RGB
    const animated = !isJpeg && !isHeic && pngIsAnimated(head); // any other format would keep only the first picture
    for (const [key, L] of Object.entries(LOSSLESS)) {
      if (isHeic) break; // a lossless copy of a decoded HEIC is always far larger
      const allowed = key === 'png' ? !isJpeg : (key === 'jxl' ? fmts.jxl : fmts.webp);
      if (!allowed) continue;
      if ((isJpeg ? !L.forJpeg : !L.forPng) || (animated && key !== 'png') || (grayProfile && key === 'webp')) continue;
      if (opts.mode === 'smart' && (opts.speed === 'fast' || opts.speed === 'instant') && key !== 'png') continue;
      onStage(L.label);
      const out = `ll_${key}${L.ext}`;
      const r = await slotted(1, () => L.encode(ctx, out));
      if (r.code === 0 && fs.existsSync(path.join(tmp, out))) {
        candidates.push({
          key: 'll_' + key, label: L.label, ext: L.ext, family: L.family, file: out,
          size: (await fsp.stat(path.join(tmp, out))).size, score: 100, setting: 'lossless', lossless: true,
        });
      } else {
        // the encoder says little; say it plainly when the picture itself is broken
        if (key === 'png' && !isJpeg && !isHeic) { try { await require('./safety').verifyOther(path.join(tmp, ctx.inName)); } catch { throw new Error('PNG is damaged or cut off - original left untouched'); } }
        errors.push(`${L.label}: ${tail(r)}`);
      }
    }

    const lossyAllowed = opts.mode === 'smart' && (isJpeg || isHeic || (opts.pngLossy && !animated));
    if (lossyAllowed) {
      let keys = Object.keys(ENCODERS).filter((k) => fmts[k] && (!alpha || ENCODERS[k].alpha));
      if (!mozOk && keys.includes('mozjpeg')) { errors.push('MozJPEG: skipped (PNG has a colour profile)'); keys = keys.filter((k) => k !== 'mozjpeg'); }
      // The bundled AVIF encoder turns 16-bit gray PNGs almost white.
      if (!isJpeg && !isHeic && head[24] === 16 && (head[25] === 0 || head[25] === 4) && keys.includes('avif')) { errors.push('AVIF: skipped (16-bit gray PNG)'); keys = keys.filter((k) => k !== 'avif'); }
      if (grayProfile && keys.includes('webp')) { errors.push('WebP: skipped (gray colour profile)'); keys = keys.filter((k) => k !== 'webp'); }
      ctx.primary = keys.includes('jpegli') ? 'jpegli' : keys[0];
      if (opts.speed === 'fast' || opts.speed === 'instant') keys = keys.filter((k) => k === ctx.primary);
      if (ctx.speed.oneShot && ctx.primary) {
        // JPEGmini-style: a single encode, no quality checks.
        const enc = ENCODERS[ctx.primary];
        if (enc.prepare) await enc.prepare(ctx);
        const k = enc.predict(ctx.gates.target);
        const out = `${ctx.primary}_0${enc.ext}`;
        onStage(`${enc.label} ${enc.show(k)}`);
        const r = await slotted(1, () => enc.encode(ctx, k, out));
        const made = r.code === 0 && fs.existsSync(path.join(tmp, out));
        if (!made && !candidates.length) throw new Error(`${enc.label}: ${tail(r)}`);
        if (!made) errors.push(`${enc.label}: ${tail(r)}`); // the lossless result still counts
        if (made && enc.family === 'jpg') await fsp.writeFile(path.join(tmp, out), finalizeJpeg(ctx, await fsp.readFile(path.join(tmp, out))));
        if (made) candidates.push({
          key: ctx.primary, label: enc.label, ext: enc.ext, family: enc.family, file: out,
          size: (await fsp.stat(path.join(tmp, out))).size, score: null, setting: enc.show(k), k, belowTarget: false, probes: 1,
        });
        keys = [];
      }
      // Primary encoder first (sets the size to beat), the rest in parallel after it.
      const runKey = async (k) => {
        try {
          const n = k === ctx.primary ? ctx.speed.probes : ctx.speed.probesOther || ctx.speed.probes;
          // Jpegli's result tells how demanding this photo is, and with that where MozJPEG will end up
          // (within 2.5 steps on 36 of 48 test photos; the fixed starting point missed by 7).
          const j = k === 'mozjpeg' && candidates.find((c) => c.key === 'jpegli' && !c.belowTarget);
          candidates.push(await searchEncoder(ctx, k, onStage, n, j ? 86 - 11.6 * Math.log(-j.k) : null));
        } catch (e) { errors.push(String(e.message || e)); }
      };
      if (ctx.primary && keys.includes(ctx.primary)) await runKey(ctx.primary);
      await Promise.all(keys.filter((k) => k !== ctx.primary).map(runKey));
    }
    candidates.sort((a, b) => a.size - b.size);
    let winner = pickWinner(candidates, opts);

    // Final validation of the pick with Butteraugli (the slow metric runs once per image).
    if (winner && !winner.lossless && ctx.speed.butteraugli && winner.ba == null) {
      for (let attempt = 0; attempt < 4 && winner; attempt++) {
        if (winner.lossless || winner.ba != null) break;
        onStage(`Validating ${winner.label}`);
        const enc = ENCODERS[winner.key];
        if (!enc) break;
        let q;
        try { q = await scoreCandidate(ctx, enc, winner.file, 'only'); } catch { break; } // only Butteraugli: its score is known
        winner.ba = q.ba; winner.ba3 = q.ba3;
        if (q.ba < 0 || q.ba <= ctx.gates.baMax) break;
        winner.rejected = true;
        errors.push(`${winner.label} ${winner.setting}: Butteraugli ${q.ba.toFixed(2)} > ${ctx.gates.baMax} - rejected`);
        const rejectedThis = winner;
        // Next best candidate, or step this encoder up one notch.
        winner = pickWinner(candidates, opts);
        if (!winner || winner.rejected) {
          if (attempt >= 2) { winner = null; break; }
          const e2 = ENCODERS[rejectedThis.key];
          if (!e2) { winner = null; break; }
          const rawK2 = Math.min(e2.range[1], rejectedThis.k + (e2.int ? 3 : 0.25 * Math.abs(rejectedThis.k)));
          const k2 = e2.int ? Math.round(rawK2) : +rawK2.toFixed(3);
          if (k2 === rejectedThis.k) { winner = null; break; }
          const out = `${rejectedThis.key}_v${attempt}${e2.ext}`;
          const r = await slotted(1, () => e2.encode(ctx, k2, out));
          if (r.code !== 0 || !fs.existsSync(path.join(tmp, out))) { winner = null; break; }
          if (e2.family === 'jpg') await fsp.writeFile(path.join(tmp, out), finalizeJpeg(ctx, await fsp.readFile(path.join(tmp, out))));
          const q2 = await scoreCandidate(ctx, e2, out);
          const pass2 = q2.s2 >= ctx.gates.target && q2.grain >= ctx.gates.grainMin;
          const c2 = {
            key: rejectedThis.key, label: e2.label, ext: e2.ext, family: e2.family, file: out, size: (await fsp.stat(path.join(tmp, out))).size,
            score: q2.s2, grain: q2.grain, setting: e2.show(k2), k: k2, belowTarget: !pass2, probes: 1,
          };
          candidates.push(c2); winner = c2;
        }
      }
      // Never hand back a lossy result that has not passed this check.
      if (winner && !winner.lossless && winner.ba == null) {
        errors.push(`${winner.label} ${winner.setting}: could not be validated - rejected`);
        winner.rejected = true; winner = null;
      }
    }
    if (ctx.lateIcc) for (const c of candidates) {
      if (c.family !== 'jpg' || c.rejected) continue;
      const f = path.join(tmp, c.file); await fsp.writeFile(f, jpegWithIcc(await fsp.readFile(f), ctx.lateIcc)); c.size = (await fsp.stat(f)).size;
    }
    candidates.sort((a, b) => a.size - b.size);
    // errors: encoder failures and rejected results; notes: information about the photo
    // (kept apart so a note can never turn "original kept" into a failure)
    return { ctx, tmp, ext, candidates: candidates.filter((c) => !c.rejected), errors, notes: ctx.notes || [], winner };
  } finally {
    await ctx.scorer.close();
  }
}

const summarize = (cands) => cands.map((c) => ({
  key: c.key, label: c.label, size: c.size, score: c.score, grain: c.grain, ba: c.ba,
  setting: c.setting, ext: c.ext, belowTarget: !!c.belowTarget, lossless: !!c.lossless, probes: c.probes,
}));

/** Lossless repack of a JPEG: same decoded pixels, smaller file (optimized Huffman tables,
 *  progressive scans). Metadata and HDR gain map are carried over as in the lossy path.
 *  Returns the file name inside tmp, or null if not possible or not proven identical. */
async function losslessRepack(src, tmp, opts, srcSize = 0) {
  try {
    const buf = await readSource(src);
    if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
    const app14 = extractApp14(buf);
    await fsp.writeFile(path.join(tmp, 'll_in.jpg'), buf);
    const a = ['-copy', 'none', '-optimize', ...(opts.progressive === false ? [] : ['-progressive']), '-outfile', 'll_core.jpg', 'll_in.jpg'];
    const r = await slotted(1, () => run('jpegtran', a, tmp));
    if (r.code !== 0 || !fs.existsSync(path.join(tmp, 'll_core.jpg'))) return null;
    let coreBuf = await fsp.readFile(path.join(tmp, 'll_core.jpg'));
    if (app14.length) {
      // Preserve Adobe APP14 color-transform marker (essential for YCCK/CMYK and Adobe RGB JPEGs).
      coreBuf = spliceApp14(coreBuf, app14);
      await fsp.writeFile(path.join(tmp, 'll_core.jpg'), coreBuf);
    }
    let mpf0 = extractMpf(buf), trailer = jpegTrailer(buf, mpf0), segs = [...(metaSegmentsFromJpeg(buf) || []), ...otherSegments(buf)], stripped = false;
    const pol = metaPolicy(opts);
    if (pol !== 'all') {
      const r = applyMetaPolicy(segs, pol);
      const sec = pol === 'no-location' ? stripMpfPlaces(mpf0) : { changed: false };
      if (r.changed || sec.changed || (pol === 'none' && ((mpf0 && !mpf0.invalid) || trailer))) {
        segs = r.segs; stripped = true; trailer = null;
        if (sec.changed) { mpf0 = sec.mpf; segs = fixContainerLengths(segs, mpf0.secondaries); }
        if (pol === 'none') { mpf0 = null; const o = jpegOrientation(buf); if (o > 1 && o <= 8) segs = [exifSegOf(minimalExifTiff(o)), ...segs]; }
      }
    }
    const out = finalizeJpeg({ metaSegs: segs, mpf: mpf0, trailer, density: pol === 'none' ? null : jfifDensity(buf), before: optimizedBy(buf), gates: { target: 'lossless' } }, coreBuf);
    // Too little saved and nothing to remove: the result would not be used, so skip the proof
    // (two full decodes), which is most of the time spent on a photo that is kept as it is.
    const limit = srcSize * (1 - Math.max(0, opts.minLosslessSavings ?? 2) / 100);
    if (srcSize && !stripped && (opts.losslessFallback === false || out.length > limit)) return null;
    // Proof: both files must decode to exactly the same pixels.
    const [d1, d2] = await Promise.all([['ll_a.pnm', 'll_in.jpg'], ['ll_b.pnm', 'll_core.jpg']]
      .map((x) => slotted(1, () => run('djpeg', ['-outfile', ...x], tmp))));
    if (d1.code !== 0 || d2.code !== 0) return null;
    const [h1, h2] = await Promise.all([sha256File(path.join(tmp, 'll_a.pnm')), sha256File(path.join(tmp, 'll_b.pnm'))]);
    await fsp.rm(path.join(tmp, 'll_a.pnm'), { force: true }); await fsp.rm(path.join(tmp, 'll_b.pnm'), { force: true });
    if (h1 !== h2) return null;
    await fsp.writeFile(path.join(tmp, 'll.jpg'), out);
    return { file: 'll.jpg', size: out.length, dims: imageDims(buf), stripped };
  } catch { return null; }
}

const LOSSLESS_WIN = { key: 'lossless', label: 'Lossless repack', score: 100, setting: 'pixels identical', ext: '.jpg', belowTarget: false };

module.exports = {
  SPEED,
  LOSSLESS_WIN,
  jpegliProgLevel,
  qualityProblem,
  searchEncoder,
  buildCandidates,
  summarize,
  losslessRepack,
};
