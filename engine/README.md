# GPT-Image-opencode local engine

`gpt-image` handles local validation, previews and conversion. It has no account,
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

## Commands

```sh
gpt-image --version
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

## Reports and limits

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
  "bytes": 70
}
```

`path` is absolute, except `"-"` for stdin inspection. `alpha` reports whether
the decoded format has an alpha channel, including palette transparency.
`transparent` checks for actual non-opaque pixels. The dimensions on `save`
and `inspect` reflect the stored raster. `--preview N` works with all four
commands. A positive value up to 1024 includes a base64 PNG in `preview`
without a data URL prefix. The thumbnail fits inside N×N without upscaling.
Zero (the default) omits the field.

Only static PNG, JPEG and WebP are accepted. Input is limited to 32 MiB per
image, 16,383 pixels per edge and 16,777,216 pixels total. The same edge and
pixel limits apply to outputs, which may reach 64 MiB. A file over 32 MiB
cannot be fed back as input. The PNG decode buffer and intermediate resize
buffer each have a 128 MiB limit. These are per-buffer limits. Decoder
scratch space and concurrent processes can raise total memory use.

The engine stages a completed file in the destination directory, syncs it and
publishes it without replacing an existing file. On a collision it tries
`-v2` through `-v999` before the extension. A normal failure cleans up the
staging file. A forced termination or power loss may leave a `.gpt-image-*`
temporary file. Use the returned path for all subsequent operations.
