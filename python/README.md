# Optional Python animation engine

This local encoder takes one UTF-8 JSON object on standard input. It makes no network requests. The plugin normally uses
the bundled Rust executable for sheets and image sequences. Configure `pythonPath` with an absolute path to an isolated
Python interpreter to enable the extra timing, GIF decoding and local video options. The Python command reads local
absolute paths only. The OpenCode plugin checks file permissions before invoking it.

## Setup

Use Python 3.12 or later with binary wheels for your platform. In a dedicated virtual environment, from the repository
root, install one of the following sets.

```sh
python -m pip install --only-binary=:all: -r python/requirements.txt
# For optical flow, install the complete set instead
python -m pip install --only-binary=:all: -r python/requirements-flow.txt
```

Run the offline tests with `python -I -B python/test_sprite_gif.py -v`. The optical flow test is skipped when its optional
dependencies are absent. The video test runs only with `GPT_IMAGE_TEST_FFMPEG` set to the absolute path of an
installed FFmpeg executable. Use `python -I -B python/sprite_gif.py` with a single request on stdin. These example paths
are illustrative. Supply absolute paths on the current machine, including a drive letter on Windows.

```json
{
  "sheet": "/work/icons.png",
  "cols": 4,
  "rows": 3,
  "frames": "1-12,11,10",
  "out": "/work/icons.gif",
  "frame_ms": "100",
  "key": "#00B140",
  "tolerance": 60
}
```

```json
{
  "sourceGif": "/work/original.gif",
  "out": "/work/loop.webp",
  "width": 512,
  "fps": 60,
  "interpolate": 6
}
```

## Sources and playback

- Choose one source. Use `sheet` with explicit `cols` and `rows` in 1–240, `inputs` with 2–240 static PNG, JPEG or WebP
  paths of the same oriented dimensions, or `sourceGif` with an animated GIF. A sheet can contain up to 256 cells
  read row by row. If the final row has padding, select the actual frames, e.g. `frames: "1-240"`. GIF frames
  are composited with their disposal rules. They retain their delays and repeat behavior by default.
- Optional `frames` selects 2–240 one-based frame numbers or ascending inclusive ranges. Repetition is preserved.
  Both `frames` and `frame_ms` accept zero-padded numbers, ASCII or fullwidth commas and spaces around
  separators, up to 4096 characters.
  `inset` trims 0–40 pixels from each edge. Optional `width` scales the trimmed frame to 16–2048 pixels.
  For static inputs, original dimensions are compared after EXIF orientation and before cropping or resizing.
  `key` removes colors within the sum of RGB channel distances specified by `tolerance` (0–255, default 60).
  GIF uses a binary alpha threshold of 128, while WebP and APNG support partial transparency.
- Select `playback` as `forward`, `reverse` or `pingpong`. Durations follow their frames. A repeating ping-pong
  sequence with poses A, B, C plays A B C B and reaches A on the next cycle. A single play ends on A.
  `once: true` forces one play. Alternatively, `loop: 0` repeats forever and 1–65534 specifies additional plays.
  A GIF with no loop metadata stays single-play. Sheets and still sequences loop by default.
- Use `speed` from 0.1 to 10. Twice the speed halves the duration. `frame_ms` sets one delay or comma-separated
  delays in playback-selection order before reversal. Each duration is 10–60000 ms. Still sources default to 100 ms.
- Use integer `fps` from 1 to 60 instead of `frame_ms`. With `sourceGif`, `preserveDuration` defaults to true. The
  target frame count is rounded from the adjusted duration and fps. Frame boundaries are allocated from cumulative
  source delays. Short exposures may be skipped, but both endpoint poses are retained. Holds do not generate new
  visual detail. The receipt reports `heldFrames`, `droppedFrames`, and `delaysMs`.
- For the previous direct timing behavior, set `preserveDuration: false` with `sourceGif`. This also describes the
  default for still sequences. Each rendered sample is timed at the requested fps before the speed adjustment.
- GIF timestamps are rounded to 10 ms. At 60 fps GIF repeats 20/10/20 ms. Some players extend 10 ms delays to
  100 ms. WebP and APNG support 17/16/17 ms. The receipt uses the average encoded frame rate.

## Optional motion processing

- `centerAlpha: true` centers the bounding box of nonzero alpha after color keying and before resizing or
  stabilization. Transparent frames stay blank. Leave this off when the subject should move across the scene.
- `stabilize: true` checks textured corners for common shifts of up to six pixels against the first frame. Corrections
  require strong agreement across three corners. Exposed strips use the starting frame. This is intended for fixed
  cameras, so avoid enabling it on intentional pans. It uses Pillow alone.
- `interpolate` from 2 to 8 requires `fps` and the optional CPU flow dependencies. With source duration preserved,
  this value caps distinct samples per interval. Extra slots hold poses. A one-second, ten-frame loop with uniform
  timing can yield 60 frames at 60 fps using factor six. A single-play clip holds the final pose and never generates a
  transition back to the start. With direct timing a single play produces `(count - 1) * factor + 1` samples.
- Motion is estimated in both directions on premultiplied colors. A small isolated subject on a stationary
  background can be tracked by silhouette, color and alpha. Uncertain shapes fall back to optical flow.
  Occlusions, lettering and sharp transitions may exhibit artifacts. Inspect the result in the intended player.
  No model weights or GPU are needed.
- The receipt separates selected `sourceFrames`, additional `replayedFrames` for ping-pong, and `interpolatedFrames`.
  `motion` lists candidate duplicate, missing and sudden-change frame numbers and a loop seam hint computed from
  downsampled render frames. Intentional pauses can trigger these signals. A positive `preview` up to 256 returns
  a PNG contact sheet, encoded as base64, with up to nine samples.

## Export formats

The output suffix selects GIF, WebP, APNG, MP4 or WebM. For an animated PNG named with a `.png` suffix, specify
`format: "apng"`. `format: "sequence"` takes a directory as `out` and writes `frame-0001.png` onward plus
`timeline.json` with frame dimensions, delays and repeat information. `format: "sheet"` writes a transparent PNG
grid with optional `sheetCols` in 1–16. When omitted, the encoder tries the closest column count to a square grid
that fits the canvas limits. Receipts report the individual frame dimensions and separate grid dimensions.
The grid is a static image. Its receipt preserves the planned timing.

Video exports require a local FFmpeg executable configured by absolute `ffmpegPath` in the plugin options. The
standalone Python command accepts this path in its video request only. The executable is neither bundled nor
downloaded. FFmpeg must support APNG demuxing, `-enc_time_base demux`, and the selected codec. The encoder receives
a temporary local APNG, then verifies the resulting frame count, canvas and presentation timestamps by decoding the
video with the same executable. Only the file and pipe protocols are allowed. Video exports contain one cycle and
no audio. MP4 uses H.264 and flattens transparency onto black. Odd dimensions use 4:4:4 sampling. Transparent VP9
WebM requires a player that decodes alpha. Use `sourceGif` explicitly on a saved native animation for local
conversion. Its original bytes remain intact.

## Resource bounds

- Requests are limited to 1 MiB, each input to 32 MiB and all static inputs together to 256 MiB. Decoded source GIFs
  are limited to 256 MiB of RGBA canvases. Input GIFs and output animations must have 2–240 frames, at most 60
  seconds per cycle and at most 2048 pixels per side. Total output area is limited to 134,217,728 pixels. Motion
  estimation allows up to 1,048,576 pixels per frame. Reduce `width` for larger inputs.
- Optional `maxBytes` sets a strict output limit in 1–67,108,864 bytes (default 64 MiB). Sequence limits include
  the timing file. Over-budget output fails before publication, without changing dimensions or timing.
  Temporary video processing can require up to 540 MiB extra disk space.
- Outputs are staged in the destination directory. Each animation is decoded before publication.
  A name collision selects `-v2` through `-v999`. POSIX single-file destinations must support hard links.
  Errors exit nonzero without echoing the request.
