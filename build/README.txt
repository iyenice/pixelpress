PixelPress 1.0.0 - perceptual photo compressor for Windows
==========================================================

Makes JPEG, HEIC, WebP and TIFF photos smaller at the same resolution while keeping them visually
the same, with their camera data, colour profile, HDR layer and file dates.
Made by Ilker Yenice. MIT licence. Source: https://github.com/iyenice/pixelpress

Start
- Unzip anywhere and double-click PixelPress.exe. No installation.
- Windows SmartScreen may warn because the app is not signed: "More info" -> "Run anyway".
- Click the PixelPress logo at the top left (or press F1) for the About box.

Portable
- Everything PixelPress keeps for itself - settings, presets, statistics, the log, the Undo
  record and its temporary work files - is stored in the "data" folder next to PixelPress.exe.
  Nothing goes to AppData or the Windows temp folder. Move or copy the PixelPress folder and the
  settings go with it; delete it and nothing is left behind.
- If that folder cannot be written (for example under Program Files) the usual Windows folders
  are used instead; the About box shows which.

How to use
- Drop photos or folders on the window (Batch tab) and press Optimize. Results go to a
  "compressed" folder next to the originals, to a folder you choose (keeping the folder
  structure), or replace the originals (the originals go to the Recycle Bin).
- Photos that can't be made smaller are copied to that folder unchanged, so it holds the whole
  set. Switch off "Also copy photos that can't be made smaller" to get only the smaller ones.
- Undo last batch removes the outputs, or puts replaced originals back from the Recycle Bin.
- Single image tab: one photo, every encoder's result side by side, a before/after slider,
  Save or Save as.

Speed
- Instant (default): one Jpegli pass at a setting that aims for the quality target. The result
  is not measured: in tests about 1 photo in 5 landed a little below the target (lowest 70 for a
  target of 80, no visible difference at normal size). Fastest.
- Fast: Jpegli with up to 3 checked attempts per photo.
- Balanced: Jpegli and MozJPEG compete; a final Butteraugli check on the riskiest areas.
- Maximum: every enabled encoder, finer search.
- For photos that a website or app already re-compressed, Fast or Balanced is the safer choice:
  they check each photo, Instant does not.

Quality target
- Auto (default, SSIMULACRA2 80 with a fine-grain floor and a Butteraugli limit), High (85),
  Strict (90), Web (75), or any value with the slider. A score of 90 is very high quality, not a
  guarantee of being visually lossless.

Resize & metadata (left panel)
- Resize: long edge, width, height, percent or megapixels. Never enlarges. The HDR layer is
  resized with the photo. PNG files are not resized.
- Metadata: keep everything (default); remove location (GPS position and place names, everything
  else stays); or remove all (only the colour profile stays; the HDR layer goes too). Photos that
  are not re-compressed are repacked without changing a single pixel so the choice still applies.

Presets
- Save the current settings under a name and switch between them (Preset, top of the left panel).
  "Default" restores the factory settings.

What is kept
- EXIF, XMP, IPTC, comments and colour profiles; iPhone and Android HDR gain maps (rotated or resized with
  the photo); data stored after the image (Samsung extras, Android motion photos); "Date
  modified" and "Date created".
- Auto-rotate (on by default, Advanced): photos with a rotation tag are turned upright for real
  and the tag is set to normal, so every viewer shows them the same way.

Safety
- A photo is kept as it is when the saving would be under 5 %, when it is already heavily
  compressed, or when PixelPress or JPEGmini already optimized it. Such JPEGs get a lossless
  repack (identical pixels) when that saves at least 2 %.
- In "Replace originals" mode the new file is written, checked byte for byte and only then is the
  original moved to the Recycle Bin. On drives without a Recycle Bin the original is kept in a
  "PixelPress originals" folder next to it.
- Damaged or cut-off JPEGs, WebPs and TIFFs are refused with a message, never re-encoded.
- CMYK print files are never converted to RGB. A crash mid-batch is cleaned up on the next start.
- A photo that another program changes while PixelPress is working on it is left as it is.

Inputs
- JPEG, HEIC/HEIF, PNG, WebP and TIFF. HEIC, WebP and TIFF are converted to JPEG (only if smaller,
  unless "Convert HEIC, WebP and TIFF to JPEG even if larger" is ticked).
- Not supported (left untouched, with a message): animated WebP; TIFF in CMYK, Lab, floating point,
  4-bit gray, separate colour planes, BigTIFF, or compressed with Zstandard, LZMA, WebP or JPEG 2000;
  HEIC with wide-gamut or HDR colours but no colour profile.
- Of a TIFF or HEIC with several pictures only the largest / main one is converted. In "Replace
  originals" mode such a file is kept as it is, so nothing is lost.

Command line
  pixelpress.cmd <files or folders> [--out folder | --replace] [--speed instant|fast|balanced|max]
                 [--quality 60-95] [--pack auto|smallest|faster|fastest] [--resize long:2048]
                 [--metadata all|no-location|none] [--jobs n] [--report report.csv]
  Run "pixelpress --help" for all options. Exit code 0 = all fine, 1 = a file failed,
  2 = wrong arguments.

Known limits
- HEIC to JPEG does not keep the HDR layer (the result says so when the photo had one).
- Damage inside a HEIC picture that its decoder does not report cannot be detected.
- Balanced and Maximum: the Butteraugli check skips up to 511 px at the right and bottom edge.
- Undo covers the last batch only; Single image saves are not recorded.
- Live Photo pairs (photo + video) are not handled.

Third-party tools and their licences: THIRD_PARTY.txt and resources\bin\licenses

Version history
- 1.0.0 (15 Dec 2026): first public release.
