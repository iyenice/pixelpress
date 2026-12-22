'use strict';
const electron = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const {
  NULDEV,
  resetProfile,
  getProfile,
  run,
  slotted,
  memAcquire,
  memRelease,
  mkWorkDir,
  RM_DIR,
  logLine,
  isStopping,
  stoppedError,
  setStopping,
  readSource,
  keepSource,
  friendlyError,
} = require('./runtime');
const {
  sniff,
  metaSegmentsFromJpeg,
  otherSegments,
  extractMpf,
  jpegTrailer,
  jpegOrientation,
  jpegCheckResult,
  optimizedBy,
  imageDims,
  readHead,
  memEstimate,
  jpegQuality,
} = require('./media');
const {
  LOSSLESS_WIN,
  buildCandidates,
  summarize,
  losslessRepack,
  qualityProblem,
} = require('./codecs');
const {
  BACKUP_DIR,
  clearReservedPaths,
  destinationFor,
  outDirFor,
  verifyOutput,
  initDateQueue,
  clearDateQueue,
  flushDates,
  journalLog,
  journalStart,
  journalEnd,
  initUndoLog,
  isEarlierOutput,
  takeUndoLog,
  placeOutput,
  copyKeptOriginal,
  saveUndo,
  serializeSrc,
} = require('./safety');

const sniffExt = (e) => /^\.(jpe?g|jfif)$/i.test(e || '');
const { metaPolicy, applyMetaPolicy, stripMpfPlaces, resizeSpec, resizeTarget, foreignDims } = require('./inputs');
const NO_STRIP = 'The metadata could not be removed from this file without re-compressing it - skipped, original untouched';
/** Would the metadata policy change this JPEG? (Used when the file is otherwise kept as it is.) */
async function jpegNeedsStrip(src, pol) {
  if (pol === 'all') return false;
  const buf = await readSource(src);
  if (sniff(buf) !== 'jpeg') return false;
  if (applyMetaPolicy([...(metaSegmentsFromJpeg(buf) || []), ...otherSegments(buf)], pol).changed) return true;
  const mpf = extractMpf(buf);
  if (pol !== 'none') return stripMpfPlaces(mpf).changed;
  return !!((mpf && !mpf.invalid) || jpegTrailer(buf, mpf));
}

/** A photo that is kept as it is gets no copy in the output folder: when originals are replaced (it is
 *  already where it belongs), or when "also copy photos that can't be made smaller" is off. */
const staysInPlace = (opts) => opts.outputMode === 'overwrite' || opts.copyKept === false;

async function compressOne(file, opts, outRoot, onStage) {
  return serializeSrc(file.path, async () => {
    const head = await readHead(file.path);
    const need = memEstimate(head && (imageDims(head) || foreignDims(head)), opts.speed);
    onStage('Waiting for memory');
    const got = await memAcquire(need);
    if (isStopping()) { memRelease(got); throw stoppedError(); }
    onStage('Reading file'); // the memory wait is over: never leave that label on a photo that is being worked on
    try { return await keepSource(file.path, () => compressOneInner(file, opts, outRoot, onStage)); } finally { memRelease(got); }
  });
}

async function compressOneInner(listed, opts, outRootIn, onStage) {
  // The file as it is now (it may have changed since it was added to the list). Nothing is put in its
  // place later unless it is still this very file: see placeOutput.
  let srcStat;
  try { srcStat = await fsp.stat(listed.path); } catch (e) { return { ok: false, error: friendlyError(e) }; }
  const file = listed; file.size = srcStat.size; // reports and savings use the real size too
  if (isEarlierOutput(file, opts, outRootIn)) {
    return { ok: true, dest: file.path, newSize: file.size, keptOriginal: true, winner: null, candidates: [], errors: ['Already in the output folder (result of an earlier run) - left as it is'] };
  }
  const outRoot = outDirFor(outRootIn, file, opts);
  const src = file.path;
  let tmp = null;
  // Original stays as it is - unless a lossless repack (identical pixels) saves at least 2 %.
  const keepOrRepack = async (note, extra, summary = [], keepExt = null) => {
    const jext = keepExt || (path.extname(src).toLowerCase() === '.jfif' ? '.jpg' : path.extname(src));
    const pol = metaPolicy(opts);
    if ((opts.losslessFallback !== false || pol !== 'all') && /\.(jpe?g|jfif)$/i.test(keepExt || src)) {
      onStage('Lossless repack');
      if (!tmp) tmp = await mkWorkDir();
      const ll = await losslessRepack(src, tmp, opts, file.size);
      if (isStopping()) throw stoppedError(); // a stopped check proves nothing: leave the photo for the next run
      const saves = ll && opts.losslessFallback !== false && ll.size <= file.size * (1 - Math.max(0, opts.minLosslessSavings ?? 2) / 100);
      if (ll && (saves || ll.stripped)) {
        if (ll.stripped) { const t = pol === 'none' ? 'Metadata removed (colour profile kept)' : 'Location data removed'; if (!note.includes(t)) note = [...note, t]; }
        const f = path.join(tmp, ll.file);
        await verifyOutput(f, ll.dims);
        const dest = await destinationFor(src, jext, opts, outRoot);
        const placed = await placeOutput(f, dest, src, opts, srcStat);
        const errs = [...note.filter((n) => !/original kept/.test(n)), 'Repacked without any pixel change (lossless)'];
        if (placed.backup) errs.push(`No Recycle Bin on this drive - original kept in "${BACKUP_DIR}"`);
        journalLog({ ev: 'done', src });
        return { ok: true, dest, newSize: ll.size, keptOriginal: false, lossless: true, winner: { ...LOSSLESS_WIN }, candidates: summary, errors: errs, ...extra };
      }
    }
    if (await jpegNeedsStrip(src, pol)) throw new Error(NO_STRIP); // never hand back a copy that still carries what was to be removed
    if (staysInPlace(opts)) return { ok: true, dest: src, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note, ...extra };
    const dest = await copyKeptOriginal(src, jext, opts, outRoot);
    return { ok: true, dest, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note, ...extra };
  };
  try {
    if (!opts.reoptimize) {
      const hb = await readSource(src); // all of it: metadata can push the marks looked for here far back
      if (sniff(hb) === 'jpeg') {
        const rawExt = path.extname(src), lowExt = rawExt.toLowerCase();
        const jExt = /^\.(jpe?g|jfif)$/.test(lowExt) ? (lowExt === '.jfif' ? '.jpg' : rawExt) : '.jpg';
        // A resize re-encodes the photo anyway: the "leave it alone" checks do not apply then.
        const d0 = imageDims(hb), o0 = jpegOrientation(hb);
        const willResize = !!(d0 && resizeTarget(o0 >= 5 && o0 <= 8 ? d0.h : d0.w, o0 >= 5 && o0 <= 8 ? d0.w : d0.h, opts.resize));
        const by = willResize ? null : optimizedBy(hb);
        if (by) {
          const note = [`Already optimized by ${by} - kept as is (re-compressing would add loss)`];
          if (metaPolicy(opts) !== 'all') return await keepOrRepack(note, { alreadyOptimized: by }, [], jExt);
          if (staysInPlace(opts)) return { ok: true, dest: src, newSize: file.size, keptOriginal: true, winner: null, candidates: [], errors: note, alreadyOptimized: by };
          const dest = await copyKeptOriginal(src, jExt, opts, outRoot);
          return { ok: true, dest, newSize: file.size, keptOriginal: true, winner: null, candidates: [], errors: note, alreadyOptimized: by };
        }
        // Already heavily compressed (messaging apps, web downloads): re-compressing only adds loss.
        const q = jpegQuality(hb), minQ = opts.skipBelowQuality ?? 75;
        if (!willResize && q != null && minQ > 0 && q < minQ) {
          // Still verify the JPEG isn't truncated or damaged before treating it as a valid kept file.
          if (!tmp) tmp = await mkWorkDir();
          await fsp.writeFile(path.join(tmp, 'chk.jpg'), await readSource(src));
          onStage('Checking file');
          const chk = await slotted(1, () => run('djpeg', ['-scale', '1/8', '-outfile', NULDEV, 'chk.jpg'], tmp));
          const state = jpegCheckResult(chk);
          if (state === 'truncated') throw new Error('JPEG is truncated or damaged (no end marker) - skipped to avoid saving a broken image');
          if (state === 'damaged') throw new Error('JPEG data is damaged - original left untouched (re-saving would bake in the damage)');
          return await keepOrRepack([`Already heavily compressed (JPEG quality about ${q}) - not re-compressed`], { sourceQuality: q }, [], jExt);
        }
      }
    }
    let b;
    try { b = await buildCandidates(file, opts, onStage); }
    catch (e) {
      if (!e.keepLossless) throw e;
      // Kept as it is - unless a change was asked for that only a new file could carry.
      if (e.notJpeg && (metaPolicy(opts) !== 'all' || resizeSpec(opts.resize))) throw new Error(e.message + ' - original left untouched');
      return await keepOrRepack([e.message]);
    }
    tmp = b.tmp;
    // Stop cuts encoders and checks short: what is left is not a fair result, so nothing is written.
    if (isStopping()) throw stoppedError();
    const { candidates, ext } = b;
    const failures = b.errors; // encoder failures and rejected results only
    const errors = [...b.errors, ...(b.notes || [])]; // everything shown with the result
    let { winner } = b;
    const summary = summarize(candidates);
    // A resize, or removing metadata from a picture that cannot be repacked losslessly (HEIC, WebP,
    // TIFF, PNG), needs a new file: keeping the original would silently undo what was asked.
    const jpegSource = !b.ctx.isHeic && /\.(jpe?g|jfif)$/i.test(ext);
    const needNew = !!b.ctx.resized || (!!b.ctx.metaStripped && !jpegSource);
    const forceConvert = needNew || (b.ctx.isHeic && opts.heicAlwaysConvert);
    // The selected quality is never lowered: a lossy result is saved only if its own file passed
    // every check at full size (search exhausted, missing or invalid measurement -> rejected).
    const problem = winner && qualityProblem(winner, b.ctx);
    if (problem || (winner && !winner.lossless && !fs.existsSync(path.join(tmp, winner.file)))) {
      const m = `${winner.label} ${winner.setting}: ${problem || 'result file missing'} - rejected`;
      failures.push(m); errors.push(m); winner = null;
    }
    if (!winner && needNew && failures.length && failures.every((x) => /- rejected$|skipped/.test(x))) {
      const what = b.ctx.resized ? 'Not resized' : 'Metadata not removed';
      return { ok: false, error: `${what}: no result reached the selected quality - original left untouched`, candidates: summary };
    }
    if (!winner) {
      if (!failures.length || failures.every((x) => /skipped/.test(x))) {
        // "Lossless only" and a JPEG: the lossless repack is exactly what was asked for.
        if (opts.mode === 'lossless' && jpegSource) return await keepOrRepack(['Lossless only: no smaller file with the same pixels - original kept'], {}, summary, ext.toLowerCase() === '.jfif' ? '.jpg' : ext);
        // Nothing applicable (e.g. transparent HEIC with JPEG-only output): keep the original untouched.
        if (b.ctx.resized) return { ok: false, error: 'Not resized: no enabled format can store this picture (transparency) - original left untouched', candidates: summary };
        if (b.ctx.metaStripped) throw new Error(NO_STRIP);
        const note = [opts.mode === 'lossless' ? 'Lossless only: this kind of file cannot be made smaller without loss - original kept' : 'No enabled format supports this image (transparency or gray colour profile) - original kept'];
        if (staysInPlace(opts)) return { ok: true, dest: src, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note };
        const dest = await copyKeptOriginal(src, ext, opts, outRoot);
        return { ok: true, dest, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note };
      }
      // Every result was turned down by a quality check (nothing failed technically): the photo
      // cannot be made smaller at this quality, so keep it - that is a result, not an error.
      if (failures.length && failures.every((x) => /- rejected$|skipped/.test(x))) {
        const note = ['No result passed the quality check at this target - original kept', ...errors];
        if (!b.ctx.isHeic && sniffExt(ext)) return await keepOrRepack(note, {}, summary, ext.toLowerCase() === '.jfif' ? '.jpg' : ext);
        if (b.ctx.metaStripped) throw new Error(NO_STRIP);
        if (staysInPlace(opts)) return { ok: true, dest: src, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note };
        const dest = await copyKeptOriginal(src, ext, opts, outRoot);
        return { ok: true, dest, newSize: file.size, keptOriginal: true, winner: null, candidates: summary, errors: note };
      }
      return { ok: false, error: failures.filter((x) => !/- rejected$|skipped/.test(x)).join(' | ') || errors.join(' | '), candidates: summary };
    }

    let keptOriginal = false;
    let finalTmp = path.join(tmp, winner.file);
    // Same-format output: keep the original extension case (IMG_1.JPG stays .JPG, IMG_1.PNG stays .PNG),
    // so the name is unchanged in replace mode - it matters on case-sensitive drives such as a NAS.
    const sameExt = (winner.ext === '.jpg' && /\.jpe?g$/i.test(src)) || (winner.ext === '.png' && /\.png$/i.test(src));
    let outExt = sameExt ? path.extname(src) : winner.ext;
    let newSize = winner.size;
    const minSave = Math.max(0, opts.minSavings ?? 5) / 100;
    if (newSize > file.size * (1 - minSave) && !forceConvert) {
      errors.push(newSize < file.size ? `Saving under ${Math.round(minSave * 100)}% - original kept` : 'Already as small as it can get at this quality - original kept');
      keptOriginal = true; finalTmp = src; outExt = ext.toLowerCase() === '.jfif' ? '.jpg' : ext; newSize = file.size;
    }
    if (keptOriginal && !b.ctx.isHeic && /\.(jpe?g|jfif)$/i.test(ext)) return await keepOrRepack(errors, {}, summary, outExt);
    if (keptOriginal && staysInPlace(opts)) {
      return { ok: true, dest: src, newSize, keptOriginal, winner: null, candidates: summary, errors };
    }
    if (!keptOriginal) {
      const d0 = b.ctx.dims;
      await verifyOutput(finalTmp, d0 && winner.ext === '.jpg' ? d0 : null);
    }
    const dest = await destinationFor(src, outExt, opts, outRoot);
    const placed = await placeOutput(finalTmp, dest, src, opts, srcStat);
    if (placed.backup) errors.push(`No Recycle Bin on this drive - original kept in "${BACKUP_DIR}"`);
    journalLog({ ev: 'done', src });

    return {
      ok: true, dest, newSize, keptOriginal, candidates: summary, errors,
      winner: keptOriginal ? null : { key: winner.key, label: winner.label, score: winner.score, grain: winner.grain, ba: winner.ba, setting: winner.setting, ext: winner.ext, belowTarget: !!winner.belowTarget },
    };
  } catch (e) {
    return { ok: false, error: friendlyError(e) };
  } finally {
    if (tmp) await fsp.rm(tmp, RM_DIR).catch(() => {});
  }
}

let cancelFlag = false;
let batchRunning = false;
function cancelBatch() {
  if (!batchRunning) return; // nothing to stop
  cancelFlag = true;
  setStopping(true);
}

/** One batch at a time: a batch owns the journal, the undo list, the reserved names and the
 *  date queue, so a second call waits for the running one instead of sharing them. */
let batchChain = Promise.resolve();
function runBatch(files, opts, outRoot, send) {
  const p = batchChain.then(() => runBatchNow(files, opts, outRoot, send));
  batchChain = p.catch(() => {});
  return p;
}

async function runBatchNow(files, opts, outRoot, send) {
  cancelFlag = false; batchRunning = true;
  clearReservedPaths();
  journalStart(files.length, opts.outputMode);
  initUndoLog();
  initDateQueue();
  resetProfile();
  const started = Date.now();
  const workers = Math.max(1, Math.min(opts.threads || 1, files.length));
  let i = 0;
  // Final state of every file, also returned with the batch: progress messages and the batch's
  // reply travel separately, so the last few messages can arrive after the reply.
  const results = new Array(files.length).fill(null);
  async function worker() {
    while (!cancelFlag && i < files.length) {
      const idx = i++;
      send({ idx, status: 'working', stage: 'starting' });
      const r = await compressOne(files[idx], opts, outRoot, (stage) => send({ idx, status: 'working', stage }))
        .catch((e) => ({ ok: false, error: friendlyError(e) })); // one file's surprise never stops the batch
      if (cancelFlag && !r.ok) { results[idx] = { idx, status: 'queued' }; send(results[idx]); continue; } // stopped by Cancel, nothing was changed
      if (!r.ok) logLine(`${files[idx].path}: ${r.error}`);
      results[idx] = { idx, status: r.ok ? 'done' : 'error', srcSize: files[idx].size, ...r };
      send(results[idx]);
    }
  }
  // A long batch must not be cut off by the PC going to sleep (the screen may still turn off).
  const psb = electron.powerSaveBlocker; let awake = null;
  try { if (psb) awake = psb.start('prevent-app-suspension'); } catch {}
  let entries = [];
  try { await Promise.all(Array.from({ length: workers }, worker)); }
  finally {
    batchRunning = false; setStopping(false);
    try { if (awake != null) psb.stop(awake); } catch {}
    // Also when something unexpected stopped the batch: dates set, journal closed, and every
    // file already changed stays undoable.
    await flushDates().catch(() => {}); clearDateQueue();
    entries = takeUndoLog();
    // the journal (which also holds the undo entries) is removed only after the record is saved
    journalEnd(!!entries.length && !saveUndo({ when: started, mode: opts.outputMode, entries }, { retireOnFail: true }));
  }
  const ms = Date.now() - started;
  logLine(`batch: ${files.length} files, ${opts.speed}, ${workers} jobs, ${(ms / 1000).toFixed(1)} s (${Math.round(ms / Math.max(1, files.length))} ms/photo), tools ${JSON.stringify(getProfile())}`);
  return { cancelled: cancelFlag, undoable: entries.length, results };
}

module.exports = {
  batchActive: () => batchRunning,
  batchDone: () => batchChain,
  compressOne,
  runBatch,
  cancelBatch,
};
