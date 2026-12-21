# GPT-Image-opencode local engine

`gpt-image` handles local validation, previews, conversion and animation. It has no account,
model or network interface. The OpenCode adapter deals with user permissions,
generation and the provider connection.

## Build and check

Use stable Rust (1.88 or later) with Cargo and the platform C compiler. The
WebP encoder builds from the bundled libwebp sources. From this directory run

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --release --locked
```

The executable is `target/release/gpt-image` (`gpt-image.exe` on Windows).
The repository's `npm run build` also places it next to the packaged plugin.
The examples below assume the executable is on your PATH. Each invocation is a
short-lived local process. Relative paths resolve against its working directory.

## Static image commands

```sh
gpt-image --version
gpt-image convert --input sticker.png --out cut.png --trim
gpt-image convert --input icon.png --out centered.png --center-alpha
gpt-image inspect --input source.jpg --preview 256
gpt-image convert --input source.jpg --out cover.webp --preset thumbnail --quality 86
gpt-image convert --input logo.png --out icon.png --size 256x256 --fit contain --background transparent
gpt-image convert --input photo.png --out review.jpg --size 1080x1440 --fit contain --background "#ffffff" --max-bytes 300000
gpt-image batch --input first.png --input second.jpg --out-dir ready --format webp --preset avatar
```

- `inspect` detects the format from bytes and decodes the pixels. Both `inspect`
  and `convert` accept `--input -` to read raw image bytes from standard input.
- `save --out result.png --preview 512` reads **raw PNG bytes** from standard
  input. The adapter uses this path for generated images. It checks the PNG
  frame, checksums, end marker and trailing bytes before publishing the
  original file. Metadata and source precision are preserved.
- `convert` applies EXIF orientation, optional resizing and any background
  compositing, then re-encodes the pixels without copying EXIF, ICC or text
  metadata. The conversion path processes 8-bit RGBA pixels. It decodes the
  output again for the report and preview. The extension selects PNG, JPEG
  (`.jpg` or `.jpeg`) or WebP. An explicit `--format` must agree with it.
- `batch` accepts repeated file inputs. It requires `--format` and `--out-dir`.
  It processes one file at a time, in order, using the original stems. On
  failure it stops and returns a nonzero exit code. Earlier successful
  outputs remain available in the emitted JSON lines.

## Local conversion options

`--size` accepts `x`, `X` and `×` between positive decimal dimensions.
For example, `--size "1920 × 1080"` and `--size 1920x1080` are equivalent.

`--trim` removes fully transparent outer rows and columns. `--center-alpha`
moves the visible rectangle to the center of the original canvas. Choose
one or omit both. They preserve even faint nonzero alpha and leave an
all-transparent image at its original size. The operation runs after
EXIF orientation and before resizing or compositing.

| Option                     | Behavior                                                                                                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--size WIDTHxHEIGHT`      | Exact output dimensions in pixels. Omit both size and preset to retain the oriented dimensions.                                                                                                                                                         |
| `--preset NAME`            | Alternative to `--size`. See the table below.                                                                                                                                                                                                           |
| `--fit cover`              | Default. Center-crop to the requested aspect ratio and resize.                                                                                                                                                                                          |
| `--fit contain`            | Preserve the entire image and center it on a padded canvas.                                                                                                                                                                                             |
| `--fit stretch`            | Resize both axes independently. This may distort the image.                                                                                                                                                                                             |
| `--background transparent` | Keep alpha and use transparent padding. This is the PNG and WebP default. JPEG rejects explicit transparency.                                                                                                                                           |
| `--background "#RRGGBB"`   | Composite transparent pixels and padding over a solid color. JPEG defaults to white.                                                                                                                                                                    |
| `--quality 1..100`         | JPEG quality defaults to 90. WebP uses lossless encoding unless a quality is supplied or a byte budget requires lossy encoding. PNG maps the number to compression effort and stays lossless at 8-bit precision.                                        |
| `--max-bytes N`            | Limit each output to 1–67,108,864 bytes. JPEG and lossy WebP try lower qualities when necessary. A WebP without explicit quality first tries lossless encoding, then starts the lossy search at 90. An unmet budget is an error. Dimensions stay fixed. |

| Preset      | Size      |
| ----------- | --------- |
| `avatar`    | 512×512   |
| `thumbnail` | 1280×720  |
| `wallpaper` | 1920×1080 |
| `phone`     | 1080×1920 |
| `poster`    | 1080×1440 |
| `square`    | 1080×1080 |
| `4k`        | 3840×2160 |

The presets are local transforms. A 4K export does not imply 4K source detail.
WebP's default lossless encoder may discard hidden RGB in fully transparent
pixels. Use `save` to preserve exact source PNG bytes.

## Local review and contact sheets

`inspect`, `save`, `convert` and `batch` include a `diagnostics` object.

- `transparentRatio` counts pixels with any transparency as a fraction of all
  pixels. `blank` flags nearly uniform or nearly invisible rasters.
- `clippedEdges` names edges touched by visible pixels on a canvas with
  transparent areas. `fringe` flags possible white, green or magenta color
  contamination near opaque neighbors. Intentional designs may trigger either.
- `fingerprint` is a 64-bit horizontal difference hash in hexadecimal.
  Compare it together with `meanRgb` (composited on white) and alpha coverage.
  Similarity only suggests images to review. Use byte comparisons for identity.

`gpt-image contact` reads a UTF-8 JSON object on stdin. The absolute `inputs`
paths determine display order. Thumbnails retain aspect ratio and use a
checkerboard behind transparency. In PowerShell 7, run

```powershell
@{
    inputs = @((Resolve-Path ./first.png).Path, (Resolve-Path ./second.jpg).Path)
    cols = 2
    cell = 256
    out = Join-Path $PWD 'overview.png'
    preview = 128
} | ConvertTo-Json -Compress | gpt-image contact
```

Omit `out` for a preview without a file. `preview` accepts 0–256 and defaults
to 256. A zero value omits the preview. Use 1–240 images, 1–16 columns and
a cell edge of 16–512 pixels (default 128). The default layout uses the
ceiling of the square root of the image count for columns. If the layout
exceeds the canvas limits, the nearest valid column count is used, preferring
fewer columns in a tie. An explicit column count is never changed. Inputs
must fit within 256 MiB total. The normal static pixel and output limits apply.

## Animation commands

`gpt-image animate` reads a single UTF-8 JSON object from stdin. All input
and output paths in this object must be absolute. Use a sheet or a list of
static images. The suffix of `out` selects GIF, animated WebP or APNG. With
a sheet of 60 frames, this PowerShell example writes a one-second WebP.

```powershell
@{
    sheet = (Resolve-Path -LiteralPath ./sheet.png).Path
    cols = 10
    rows = 6
    fps = 60
    once = $true
    preview = 256
    out = Join-Path $PWD 'motion.webp'
} | ConvertTo-Json -Compress | gpt-image animate
```

- For `sheet`, use `autoGrid: true` or set `cols` and `rows` (1–240 per
  axis, 256 cells total). Select 2–240 frames. For a padded 16×16 grid,
  `"frames": "1-240"` omits the last row. Cells run left to right, then
  top to bottom. Grid boundaries round to the nearest
  pixel. For uneven grids the common dimensions use the smaller cell size.
- `inputs` accepts 2–240 static file paths with matching oriented dimensions.
  Omit `cols` and `rows` in this mode.
- `frames` selects one-based positions and inclusive ranges. For example,
  `"1-4,3,2"` plays six frames. Repetition is allowed. Without this field the
  engine plays every input in order. It does no motion estimation.
  Both `frames` and `frame_ms` accept padded decimal values, spaces around
  separators and either `,` or `，`. Each list is limited to 4096 characters.
  For example, `"0001 - 0003, 0002"` selects the first three frames and
  then repeats the second.
- `inset` trims 0–40 pixels from each side before resizing. `width` optionally
  scales frames to 16–2048 pixels wide with proportional height.
- `key` accepts `"#RRGGBB"`. The engine makes pixels transparent when the sum
  of the three absolute channel differences is at most `tolerance` (0–255,
  default 60). The key is applied before resizing. GIF uses binary alpha
  with a threshold of 128 and up to 256 palette entries per frame.
  Animated WebP retains partial alpha and encodes full lossless frames,
  including repeated frames.
- `loop` defaults to 0 for infinite playback. A positive value up to 65534
  sets the number of repeats after the first play. For one play use
  `once: true` and omit `loop`.
- `centerAlpha: true` centers visible pixels on each frame after keying.
  This can remove intentional motion across the frame. The default is off.
- Set either integer `fps` (1–60) or `frame_ms`, a string containing one
  delay or a comma-separated delay for each selected frame. The allowed
  values are 10–60000 ms with an average rate up to 60 fps. The default
  is `"100"`.

The engine rounds cumulative timestamps to the closest available time unit.
A 60-frame sequence at 30 fps lasts two seconds. At 60 fps it lasts one
second in the encoded file. WebP and APNG can encode this using a repeating
17/16/17 ms sequence. GIF uses 10 ms units, so the same request produces
20/10/20 ms. Many viewers expand 10 ms to 100 ms. Prefer WebP for 60 fps.
The report includes a warning for short delays. These rates describe the
encoded timeline. Screen refresh, decoding and viewer behavior affect playback.

### Grid detection and export

```sh
gpt-image inspect-grid --input sheet.png
gpt-image inspect-gif --input motion.gif --preview 256
```

`inspect-grid` reports a proposed grid without writing a file.
`animate` with `autoGrid: true` applies the same detection and includes
the result in `grid`. The detector looks for clear gutters and flat divider
lines up to four pixels wide. It allows a cell size spread of 10% of the
smallest span, rounded down and bounded to 1–4 pixels. Gap widths can differ
by up to two pixels. The exact `columnSpans` and `rowSpans` entries are
zero-based pairs of start coordinate and length. The grid also reports
outer margins, minimum gaps, common cell size, `removedLines` and
`variableSpacing`. Uneven, empty or ambiguous layouts may be rejected.
Specify rows and columns manually for artwork with no reliable separators.

To assemble an animation or related assets, feed the following PowerShell
request to `animate`, adjusting `format` and `out` together.

```powershell
@{
    inputs = @((Resolve-Path ./first.png).Path, (Resolve-Path ./second.png).Path)
    format = 'sequence'
    out = Join-Path $PWD 'frames'
    frame_ms = '80,120,160'
    frames = '1,2,1'
} | ConvertTo-Json -Compress | gpt-image animate
```

- `gif` and `webp` use their corresponding extensions. `apng` accepts
  `.apng`, or `.png` when the format is explicit. APNG uses full RGBA
  frames with millisecond delays.
- `sequence` expects a directory as `out`. The engine verifies and stages
  `frame-0001.png` onward plus `timeline.json` with `width`, `height`,
  `loop`, `once` and `delaysMs`. It publishes the completed directory
  with an exclusive rename. Existing directories are preserved. A filesystem
  without support for that operation may reject the export.
- `sheet` expects `.png`. It packs unscaled frames in row-major order with
  transparent unused cells. As with contact sheets, the default uses the
  closest layout that fits the canvas limits. `sheetCols` explicitly fixes
  the column count at 1–16. The canvas must fit static image limits. The report
  gives the complete layout in `sheetWidth`, `sheetHeight`, `sheetCols`
  and `sheetRows`. `width` and `height` still describe an individual frame.
  A sheet has no internal playback clock. Reported timing is the requested
  animation timeline.

### GIF validation and motion review

`gpt-image save-gif --out result.gif` reads up to 32 MiB of **raw GIF bytes**
from stdin. This is the provider-response path. It decodes every frame and
checks canvas bounds, palettes, LZW data, positive delays, the trailer and
visible changes on the composited canvas. It rejects static responses,
including multiple frames that render identically. Valid bytes are published
unchanged. This command does not contact a provider.

Use `inspect-gif --input motion.gif` for read-only review. This also accepts
multi-frame files with no visual change so duplicate frames can be examined.
The `motion` object in animation results lists one-based candidate frame
numbers. `duplicates` compares adjacent sampled images, `jumps` looks for
large changes in color, alpha or subject position, and `missing` highlights
unexpectedly uniform frames. `loopSeam` compares the first and last frames
when playback repeats. The analysis uses small pixel samples and can miss
fine movement or flag intentional edits. It does no object recognition.

Use `--preview 256` with `inspect-gif` or `save-gif`, or `preview: 256`
with `animate`, to see up to nine evenly spaced frames as one base64 PNG.
The default is 0. Preview images do not measure actual display timing.

Animation files use the same collision-safe publication as static output. Each
returns `path`, `versioned`, `format`, `width`, `height`, `frames`, `durationMs`
(one loop), `fps` (encoded average), `bytes` and `warnings`. In the Rust path
`sourceFrames` counts the selected frames and `interpolatedFrames` is zero.

Animation requests are limited to 1 MiB of JSON, 32 MiB per still and
256 MiB of total listed and read input bytes. Reusing an input can count
toward the read limit again. A loop must contain 2–240 frames within
60 seconds. Each edge is limited to 2048 pixels and the full canvas area
multiplied by the frame count must fit in 134,217,728 pixels. The local
encoded result is limited to 64 MiB. Encoders process frames sequentially.

## Static image reports and file publication

Each success writes a JSON line to stdout. Diagnostics go to stderr. A
nonzero exit means the caller should inspect any reported paths before retrying.

```json
{
  "path": "-",
  "format": "png",
  "width": 1,
  "height": 1,
  "versioned": false,
  "alpha": true,
  "transparent": false,
  "bytes": 70,
  "diagnostics": {
    "blank": true,
    "clippedEdges": [],
    "fringe": false,
    "transparentRatio": 0,
    "fingerprint": "0000000000000000",
    "meanRgb": [0, 0, 0]
  }
}
```

`path` is absolute, except `"-"` for stdin inspection or an in-memory contact sheet. `alpha` reports whether
the decoded format has an alpha channel, including palette transparency.
`transparent` checks for actual non-opaque pixels. The dimensions on `save`
and `inspect` reflect the stored raster. `--preview N` works with all four
commands. A positive value up to 1024 includes a base64 PNG in `preview`
without a data URL prefix. The thumbnail fits inside N×N without upscaling.
Zero (the default) omits the field.

Static image input accepts PNG, JPEG and WebP. Input is limited to 32 MiB per
image, 16,383 pixels per edge and 16,777,216 pixels total. The same edge and
pixel limits apply to outputs, which may reach 64 MiB. A file over 32 MiB
cannot be fed back as input. The PNG decode buffer and intermediate resize
buffer each have a 128 MiB limit. These are per-buffer limits. Decoder
scratch space and concurrent processes can raise total memory use.

The decoder expands ordinary non-interlaced PNGs directly into RGBA storage
or converts one scanline at a time. Adam7 interlacing can require a second
full-size buffer. When the animation length is known, the preview keeps up
to nine thumbnails while still checking motion on every frame.

A disk-full or storage-quota error returns status 73. The adapter maps this to
`ENOSPC` without forwarding engine diagnostics containing private paths.

The engine stages a completed file in the destination directory, syncs it and
publishes it without replacing an existing file. On a collision it tries
`-v2` through `-v999` before the extension. A normal failure cleans up the
staging file. A forced termination or power loss may leave a `.gpt-image-*`
temporary file. Use the returned path for all subsequent operations.
