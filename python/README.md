# Optional Python animation engine

This local encoder takes one UTF-8 JSON object on standard input. It makes no network requests. The plugin normally uses
the bundled Rust executable for sheets and image sequences. Configure `pythonPath` with an absolute path to an isolated
Python interpreter to enable this implementation, GIF re-timing or motion interpolation.

## Setup

Use Python 3.12 or later with binary wheels for your platform. In a dedicated virtual environment, from the repository
root, install one of the following sets.

```sh
python -m pip install --only-binary=:all: -r python/requirements.txt
# For optical flow, install the complete set instead
python -m pip install --only-binary=:all: -r python/requirements-flow.txt
```

Run the offline tests with `python -I -B python/test_sprite_gif.py -v`. The optical flow test is skipped when its optional
dependencies are absent. Use `python -I -B python/sprite_gif.py` with a single request on stdin. These example paths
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

## Playback and limits

- Choose exactly one source. Use `sheet` with `cols` and `rows` in 1–12, `inputs` with 2–240 static PNG, JPEG or WebP
  paths of the same oriented dimensions, or `sourceGif` with a complete animated GIF. Sheets are read row by row.
  GIF frames are composited with their disposal rules and retain their timing unless overridden.
- Optional `frames` selects one-based frame numbers or inclusive ascending ranges. Repetition is preserved.
  `inset` trims 0–40 pixels from every edge. Optional `width` scales the trimmed frame to 16–2048 pixels.
  `key` removes colors within the sum of RGB channel distances specified by `tolerance` (0–255, default 60).
  In GIF, alpha below 128 is transparent. WebP preserves partial alpha.
- Choose integer `fps` from 1–60 or `frame_ms` as a string with one duration or a comma-separated list for the selected
  frames. Each duration is 10–60000 ms. Still sources default to 100 ms per frame. Set `loop` to 0 for infinite playback
  or 1–65534 for that many repeats after the first play. A source GIF's loop value is reused when present.
- `interpolate` in 2–8 requires `fps` and the optional flow dependencies. A factor of six turns ten source frames into
  sixty frames, with fifty motion estimates including the transition back to the first image. At 60 fps that is a
  one-second loop. Set the target frame rate according to the intended playback time. Motion is estimated in both
  directions on premultiplied colors. Occlusions, sharp transitions, lettering and transparent edges may exhibit
  artifacts. Inspect the animation in the intended player.
- From 0.4.2, a small isolated subject on a stationary background can be tracked by its silhouette, color and alpha.
  The encoder estimates its position and orientation when adjacent silhouettes agree. It falls back to bidirectional
  optical flow on ambiguous shapes, overlapping objects and changing backgrounds.
- Frame delays are rounded from cumulative timestamps. At 60 fps GIF repeats 20/10/20 ms. Some players extend 10 ms
  delays to 100 ms. Animated WebP instead repeats 17/16/17 ms. Reported `fps` is the average encoded frame rate.
- Requests are limited to 1 MiB. Each source file is limited to 32 MiB and aggregate static input to 256 MiB.
  Decoded source GIFs are limited to 256 MiB of RGBA canvases. Input GIFs and output animations must have 2–240
  frames, at most 60 seconds per cycle and at most 2048 pixels per side. Total output canvas area is limited to
  134,217,728 pixels. Motion estimation allows up to 1,048,576 pixels per frame. Reduce `width` for larger inputs.
- Each output is staged in the destination directory, limited to 64 MiB and decoded again to verify the canvas,
  frame count, loop and frame delays. A name collision selects `-v2` through `-v999`. POSIX destinations must support
  hard links. Each success emits one JSON receipt with path, dimensions, file size, timing, warnings,
  `sourceFrames` and `interpolatedFrames`. Errors exit nonzero without echoing the request.
