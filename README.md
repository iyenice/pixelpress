# PixelPress

A photo compressor for Windows. It makes JPEG, HEIC, WebP and TIFF photos from phones and cameras much smaller at the same resolution, keeps them looking the same, and keeps their metadata. Batch or single image, no installation.

**Download:** [PixelPress for Windows (x64)](https://github.com/iyenice/pixelpress/releases/latest). Unzip it anywhere and run `PixelPress.exe`; nothing is installed and settings stay in the `data` folder next to it. To build it yourself, see **Building** below.

## What it does

- **Compresses with Jpegli** (and optionally MozJPEG, WebP, AVIF, JPEG XL). The default "Instant" speed makes one Jpegli pass at a setting that aims for the quality target, without measuring the result. Fast, Balanced and Maximum check every photo with SSIMULACRA2 and Butteraugli and search for the smallest file that still passes.
- **Keeps what belongs to the photo:** EXIF, XMP, IPTC, comments, thermal data (FLIR), colour profile, HDR gain maps, data stored after the image (Samsung extras, Android motion-photo video), file dates including "Date created".
- **Auto-rotate:** photos with a rotation tag are turned upright for real, gain map included.
- **Never makes things worse:** a file is kept as it is when the saving is under 5 %, when it is already heavily compressed, or when it was already optimized. Where possible such files get a lossless repack (identical pixels). Kept photos are copied to the output folder so it holds the whole set; a setting (or `--skip-kept`) switches that off.
- **Safe replacing:** in "Replace originals" mode the new file is written, verified and compared before the original goes to the Recycle Bin. "Undo last batch" puts everything back.
- **Colour profiles are carried over**, also unusual ones that the encoders refuse (black-and-white scans with an RGB profile); a damaged one is left out, with a note.
- **Refuses damaged input:** truncated or corrupt JPEGs are left untouched with a clear message; CMYK print files are never converted. A TIFF or HEIC that cannot be converted faithfully (unsupported compression, separate colour planes, HDR colours without a profile) is left alone; in "Replace originals" mode so is a file that holds several pictures.
- **Resize and metadata control:** optional resize (long edge, width, height, percent, megapixels; never enlarges), and a choice to keep all metadata, remove only the location, or remove everything except the colour profile. Settings can be saved as named presets.
- **Inputs:** JPEG, HEIC, PNG, WebP and TIFF. When a folder or drive is added, recycle bins and the thumbnail and snapshot folders of NAS systems are not searched.
- **Portable:** settings, presets, log, undo record and work files stay in a `data` folder next to `PixelPress.exe`; nothing is written to AppData or the Windows temp folder.
- **Command line:** `pixelpress.cmd <files or folders> [--out folder | --replace] [--speed instant|fast|balanced|max] [--quality 60-95] [--pack auto|smallest|faster|fastest] [--resize long:2048] [--metadata all|no-location|none] [--jobs n] [--report file.csv]`.

`build/README.txt` is the user guide that ships with the app, including the change history.

## Measured results

These are measurements on specific photo sets, not general claims.

- 331 iPhone and camera photos, Instant speed, 8-core laptop: 1124 MB → 614 MB (−45 %) at about 0.2–0.3 s per photo.
- 430 files from 45 camera makers (incl. 98 deliberately malformed files): no wrong or damaged output, no changed original.
- 1,512 full-resolution photos that a photo service had already re-compressed: 4.70 GB → 3.55 GB (−24 %), no errors.
- Instant aims for the quality target but does not measure it: in tests about 1 photo in 5 landed a little below the target (lowest 70.4 for 80; on 1,512 already re-compressed photos the median was 81.5). Fast, Balanced and Maximum check every photo and never save a result below the target (pictures narrower than 64 px are too small to measure and use the standard setting).

Result files are in `tests/reference/`.

## Repository layout

| Path | Contents |
|---|---|
| `src/` | Electron app: `main.js` (entrypoint & IPC wiring), `engine/` (modular compression, codec, media/metadata, safety/undo, and CLI submodules), `heic.js` (HEIC decode), `preload.js`, and `renderer.js` / `index.html` / `styles.css` |
| `native/` | Own native tools: `ppscore` (quality checker built on libjxl's SSIMULACRA2 and Butteraugli), `ppdate` (Windows creation date) |
| `build/` | Portable build, packaging, and benchmark scripts, icon, the shipped `README.txt` and `pixelpress.cmd` |
| `tests/` | Standalone audit tests (`audit_fixes_test.js`), regression suite, undo/command-line tests, Windows audit tests, stress test, bug-hunt harness, UI test, reference-run tools and results |
| `.github/workflows/` | CI workflow (`ci.yml`) running syntax checks and standalone tests on Linux and Windows |

## Building

The encoder binaries are not in this repository; `THIRD_PARTY.txt` lists them with versions and licences.

1. `npm install` (runtime dependency: `libheif-js`; dev/packaging tools: `electron`, `@electron/asar`, `resedit`).
2. Put the encoder binaries in `bin/`: `build/build.sh` cross-compiles the own tools (`cjpegli`, `ppscore`, MozJPEG `mozcjpeg`/`djpeg`/`jpegtran`, `ppdate`) with MinGW-w64 from libjxl 0.11.1 and MozJPEG 4.1.5; the others (`cjxl`, `cwebp`, `avifenc`, `oxipng` and their decoders) are the official upstream Windows builds.
3. `npm start` (or `npx electron .`) to run from source, or `build/pack.sh` to package a portable Windows `.zip`.

All build and packaging scripts default to repo-relative paths (staging under `out/`, binaries under `bin/`) and accept environment variable overrides:

- `build/build.sh` & `build/mingw.cmake`: `LIBJXL_SRC`, `MOZJPEG_SRC`, `BUILD_DIR`, `MINGW_PREFIX`, `TOOLCHAIN_FILE`, `BIN_DIR`, `JOBS` (plus `SKIP_LIBJXL=1`, `SKIP_MOZJPEG=1`, `SKIP_PPDATE=1`).
- `build/pack.sh`: `ELECTRON_ZIP`, `OUT_DIR`, `BIN_DIR`, `APP_NAME`, `APP_VERSION`, `DIST_ZIP`, `ASAR_BIN`.
- Benchmark helpers (`build/perf.js`, `build/tune.js`, `build/fixed.py`): `PIXELPRESS_BINMAP`, `LIBJXL_TOOLS_DIR`, `MOZJPEG_BUILD_DIR`, `DIR`, `SAMPLES_DIR` / `ORIG_DIR` / `MINI_DIR`, `OUT_DIR` / `TUNE_DIR`.

## Tests

```
npm test                         # standalone suites; without the encoders (CI) crash_recovery and the whole-batch parts of inputs, stop_offload, deep_audit, files_and_places and formats are skipped and say so
npm run lint:syntax              # syntax-check JS files across src/ (incl. src/engine/), tests/, and build/
node tests/audit_fixes_test.js   # standalone audit regression tests
node tests/run_tests.js          # full corpus regression suite
node tests/undo_cli_test.js      # undo, folder structure, command line
node tests/win_audit_test.js     # header parsing, dates, packing, Windows specifics
node tests/inputs_test.js        # resize, metadata options, WebP and TIFF input
node tests/deep_audit_test.js    # TIFF/HEIC/PNG fidelity, location removal, changed originals (22 Dec 2026 audit)
node tests/formats_test.js       # WebP, AVIF, JPEG XL and PNG results: camera data, colour profile, location, animation
node tests/files_and_places_test.js  # which files are taken, drone locations, disconnected drives, Save as
node tests/portable_test.js      # everything stays in the data folder next to the exe
node tests/stress_test.js <dir>  # stop mid-batch, full disk, name clashes, odd names (needs 12+ JPEGs)
```

On Linux or macOS set `PIXELPRESS_BINMAP` to a JSON map of tool name → native binary path.

The sample photos the regression suite uses are not included (some are personal, the others are third-party test images). `tests/corpus/MANIFEST.sha256` lists their names; tests that need a missing file fail or skip. The stress test and the reference tools work with any folder of photos.

## Status and known limits

Version 1.0.0 (15 Dec 2026) is the first public release. Known limits:

- HEIC → JPEG does not keep the HDR gain map; the result says so when the photo had one.
- Damage inside a HEIC picture that its decoder does not report cannot be detected (cut-off files are refused).
- TIFF: Zstandard, LZMA, WebP and JPEG 2000 compression, separate colour planes, 4-bit gray and BigTIFF are not read; such files are left untouched.
- Balanced and Maximum: the Butteraugli check skips up to 511 px at the right and bottom edge.
- Motion-photo data is carried over byte for byte, verified on a Samsung file only.
- AVIF is not offered for 16-bit gray PNGs: the bundled encoder turns them white. Animated PNGs stay PNG; animated WebP is refused.
- WebP, AVIF and JPEG XL results carry EXIF, XMP and the colour profile, but no IPTC, HDR gain map or data stored after the image.
- Undo covers the last batch only.
- Live Photo pairs are not handled. The app is not code-signed.
- The packaged app was tested mainly through its source on Windows and Linux; see `tests/` for what is covered.

## Licence

PixelPress's own code is under the MIT licence (`LICENSE`). The bundled encoders and libraries keep their own licences; see `THIRD_PARTY.txt`.
