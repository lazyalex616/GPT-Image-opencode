"""Local animation encoder. One bounded JSON request on stdin, one receipt on stdout."""

import base64
import io
import json
import math
import os
import re
import struct
import subprocess
import sys
import tempfile
import zlib
from fractions import Fraction
from itertools import accumulate, pairwise, repeat
from pathlib import Path
from statistics import median_low

from PIL import GifImagePlugin, Image, ImageChops, ImageMath, ImageOps

MIB = 1 << 20
MAX_FRAMES = 240
MAX_PIXELS = 134_217_728
MAX_EDGE = 2048
MAX_SECONDS_MS = 60_000
Image.MAX_IMAGE_PIXELS = 16_777_216


class Invalid(ValueError):
    """Controlled, non-sensitive diagnostic."""


def require(condition, message):
    if not condition:
        raise Invalid(message)


def integer(n, low, high, field):
    require(type(n) is int and low <= n <= high, f"{field} must be an integer in {low}..{high}")
    return n


def nearest(n, d):
    return (n + d // 2) // d


def path(value):
    require(isinstance(value, str) and 0 < len(value) <= 4096, "expected a local path")
    p = Path(value)
    require(
        p.is_absolute() and not value.startswith(("//", "\\\\")) and not re.search(r"[\x00-\x1f]", value),
        "expected an absolute local path",
    )
    if os.name == "nt":
        reserved = (
            any(os.path.isreserved(piece) for piece in p.parts[1:])
            if hasattr(os.path, "isreserved")
            else p.is_reserved()
        )
        require(":" not in value[len(p.drive) :] and not reserved, "invalid Windows path")
    return p


def parse_order(value, count):
    if value is None:
        order = list(range(count))
    else:
        require(isinstance(value, str) and len(value) <= 4096, "invalid frame selector")
        order = []
        for token in value.replace("，", ",").split(","):
            match = re.fullmatch(r"([0-9]+)(?:\s*-\s*([0-9]+))?", token.strip())
            require(match, "frames must be one-based numbers or ascending ranges")
            start = int(match[1])
            end = int(match[2] or start)
            require(1 <= start <= end <= count, "frame index out of range")
            order.extend(range(start - 1, end))
            require(len(order) <= MAX_FRAMES, "too many selected frames")
    require(2 <= len(order) <= MAX_FRAMES, "select 2..240 frames")
    return order


def requested_intervals(req, order, native):
    """Pair each source frame with its duration before changing playback order."""
    fps = req.get("fps")
    if fps is not None:
        integer(fps, 1, 60, "fps")
        require("frame_ms" not in req, "choose fps or frame_ms")
    if "frame_ms" in req:
        text = req["frame_ms"]
        require(isinstance(text, str) and len(text) <= 4096, "invalid frame_ms")
        parts = [part.strip() for part in text.replace("，", ",").split(",")]
        require(all(re.fullmatch(r"[0-9]+", p) for p in parts), "frame_ms must list integers")
        values = [integer(int(p), 10, 60000, "frame_ms") for p in parts]
        if len(values) == 1:
            values *= len(order)
        require(len(values) == len(order), "frame_ms must match the playback order")
    elif native is not None:
        values = [native[i] for i in order]
    else:
        values = [100] * len(order)
    return values


def playback(req, order, native, repeats):
    ms = requested_intervals(req, order, native)
    mode = req.get("playback", "forward")
    require(mode in ("forward", "reverse", "pingpong"), "invalid playback mode")
    if mode == "reverse":
        order.reverse()
        ms.reverse()
    elif mode == "pingpong":
        # Looping playback already reaches the start on the following cycle.
        # A one-shot animation needs the starting pose as the final frame.
        stop = None if repeats == -1 else 0
        order.extend(order[-2:stop:-1])
        ms.extend(ms[-2:stop:-1])
    require(len(order) <= MAX_FRAMES, "playback exceeds 240 frames")
    return order, ms


def distribute(slots, intervals):
    """Round cumulative positions so variable delays don't acquire a steady drift."""
    total = sum(intervals)
    boundaries = [nearest(elapsed * slots, total) for elapsed in accumulate(intervals, initial=0)]
    # Keep both original endpoints, even for very short first or last exposures.
    return [b - a for a, b in pairwise([0, *(min(slots - 1, max(1, n)) for n in boundaries[1:-1]), slots])]


def timeline(req, intervals, fmt, repeats, warnings):
    fps = req.get("fps")
    factor = integer(req["interpolate"], 2, 8, "interpolate") if "interpolate" in req else 1
    require(factor == 1 or fps is not None, "interpolate requires a target fps")
    preserve = req.get("preserveDuration", "sourceGif" in req)
    require(type(preserve) is bool, "preserveDuration must be a boolean")
    speed = req.get("speed", 1)
    require(type(speed) in (float, int) and 0.1 <= speed <= 10, "speed must be 0.1..10")
    rate = Fraction(str(speed))
    tick = 10 if fmt == "gif" else 1
    if fps and preserve:
        duration = Fraction(sum(intervals), 1) / rate
        n = nearest(duration.numerator * fps, 1000 * duration.denominator)
        require(2 <= n <= MAX_FRAMES, "preserving duration at this fps requires 2..240 output frames")
        slots = distribute(n, intervals)
        ends = [nearest(i * duration.numerator, n * tick * duration.denominator) * tick for i in range(n + 1)]
    elif fps:
        slots = [factor] * len(intervals)
        if repeats == -1:
            slots[-1] = 1
        n = sum(slots)
        require(n <= MAX_FRAMES, "animation exceeds 240 frames")
        require(fps * rate <= 60, "local timing exceeds 60 fps")
        duration = Fraction(n * 1000, fps) / rate
        ends = [
            nearest(i * 1000 * rate.denominator, fps * tick * rate.numerator) * tick for i in range(n + 1)
        ]
    else:
        slots = [1] * len(intervals)
        duration = Fraction(sum(intervals), 1) / rate
        require(duration * 60 >= len(intervals) * 1000, "local timing exceeds 60 fps")
        ends = [
            nearest(t * rate.denominator, tick * rate.numerator) * tick
            for t in accumulate(intervals, initial=0)
        ]
    require(duration <= MAX_SECONDS_MS and ends[-1] <= MAX_SECONDS_MS, "animation exceeds 60 seconds")
    delays = [b - a for a, b in pairwise(ends)]
    require(min(delays) >= tick, "speed gives a frame shorter than one output tick")
    if min(delays) <= 10:
        warnings.append(
            "Some players stretch 10ms GIF frames to 100ms. For 60 fps use animated WebP."
            if fmt == "gif"
            else "Some players extend delays of 10ms or less."
        )

    # Each entry represents copies of one distinct sample, starting with the
    # original frame and continuing towards its successor. Repeating the last
    # pose in one-shot mode preserves the final dwell without inventing a wrap.
    schedule = []
    for i, length in enumerate(slots):
        available = 1 if repeats == -1 and i == len(slots) - 1 else factor
        samples = min(length, available)
        schedule.append([((j + 1) * length) // samples - (j * length) // samples for j in range(samples)])
    return delays, schedule


def hold_frames(frames, schedule):
    for frame, copies in zip(frames, schedule, strict=True):
        yield from repeat(frame, sum(copies))


def stabilize(frames, stats):
    """Align small global translations only when three textured margins agree."""
    first = next(frames)
    yield first
    w, h = first.size
    limit = min(6, min(w, h) // 12)
    if not limit:
        yield from frames
        return

    def grayscale(frame):
        gray = Image.new("L", frame.size, 127)
        gray.paste(frame.convert("L"), mask=frame.getchannel("A"))
        return gray

    anchor = grayscale(first)
    edge = min(32, min(w, h) // 4)
    patches = []
    for x in (limit, w - edge - limit):
        for y in (limit, h - edge - limit):
            patch = anchor.crop((x, y, x + edge, y + edge))
            lo, hi = patch.getextrema()
            if hi - lo >= 25:
                patches.append((x, y, patch))
    if len(patches) < 3:
        yield from frames
        return

    def estimate(candidate):
        def error(dx, dy):
            distances = []
            for x, y, patch in patches:
                sample = candidate.crop((x + dx, y + dy, x + edge + dx, y + edge + dy))
                distances.append(sum(ImageChops.difference(sample, patch).tobytes()))
            return distances

        baseline = error(0, 0)
        if sum(baseline) < 3 * edge * edge:
            return 0, 0
        offsets = ((x, y) for y in range(-limit, limit + 1) for x in range(-limit, limit + 1))
        # Prefer the smallest displacement when a repeated texture creates ties.
        _, _, dx, dy, errors = min(
            (sum(d), x * x + y * y, x, y, d) for x, y in offsets for d in [error(x, y)]
        )
        if sum(new < old * 0.5 for old, new in zip(baseline, errors, strict=True)) < 3:
            return 0, 0
        return dx, dy

    for frame in frames:
        x, y = estimate(grayscale(frame))
        if not (x or y):
            yield frame
            continue
        aligned = first.copy()
        aligned.paste(frame, (-x, -y))
        stats["stabilizedFrames"] += 1
        yield aligned


def bounded_bytes(p):
    require(p.is_file() and p.stat().st_size <= 32 * MIB, "expected a regular input up to 32 MiB")
    with p.open("rb") as file:
        data = file.read(32 * MIB + 1)
    require(0 < len(data) <= 32 * MIB, "input outside byte limits")
    return data


def load_static(p, remaining):
    data = bounded_bytes(p)
    remaining[0] -= len(data)
    require(remaining[0] >= 0, "total input exceeds 256 MiB")
    with Image.open(io.BytesIO(data), formats=("PNG", "JPEG", "WEBP")) as im:
        require(im.width * im.height <= 16_777_216 and max(im.size) <= 16_383, "static image too large")
        require(not getattr(im, "is_animated", False), "expected a static input")
        if im.format == "PNG":
            im.verify()
        elif im.format == "JPEG":
            require(data.endswith(b"\xff\xd9"), "incomplete JPEG")
        else:
            require(len(data) == 8 + int.from_bytes(data[4:8], "little"), "incomplete WebP")
    with Image.open(io.BytesIO(data), formats=("PNG", "JPEG", "WEBP")) as im:
        return ImageOps.exif_transpose(im).convert("RGBA")


def load_gif(p):
    data = bounded_bytes(p)
    require(data.endswith(b";"), "incomplete GIF")
    pictures, delays = [], []
    with Image.open(io.BytesIO(data), formats=("GIF",)) as im:
        canvas = im.size
        require(max(canvas) <= MAX_EDGE, "source GIF canvas exceeds 2048")
        for index in range(MAX_FRAMES + 1):
            try:
                im.seek(index)
            except EOFError:
                break
            # Pillow composites all previous disposal operations on seek/load.
            # Freeze the full canvas, not the current sub-rectangle.
            require(index < MAX_FRAMES and im.size == canvas, "invalid source GIF frame count or canvas")
            require(im.width * im.height * (index + 1) <= 64 * MIB, "source GIF exceeds 256 MiB decoded")
            pictures.append(im.convert("RGBA"))
            delays.append(integer(im.info.get("duration"), 10, 60000, "source GIF duration"))
        require(
            len(pictures) >= 2 and sum(delays) <= MAX_SECONDS_MS, "expected a 2..240 frame GIF up to 60 s"
        )
        return pictures, delays, im.info.get("loop", -1)


def source(req, inset):
    has = [req.get(name) is not None for name in ("sheet", "inputs", "sourceGif")]
    require(sum(has) == 1, "choose sheet, inputs or sourceGif")
    remaining = [256 * MIB]
    native, loop = None, 0
    if has[0]:
        cols = integer(req.get("cols"), 1, MAX_FRAMES, "cols")
        rows = integer(req.get("rows"), 1, MAX_FRAMES, "rows")
        count = cols * rows
        # A partially filled final row can have padding beyond the 240 selected frames.
        require(count <= 256, "sheet exceeds 256 cells")
        sheet = load_static(path(req["sheet"]), remaining)
        w, h = sheet.width // cols, sheet.height // rows

        def cell(i):
            y, x = divmod(i, cols)
            return sheet.crop(
                (
                    nearest(x * sheet.width, cols),
                    nearest(y * sheet.height, rows),
                    nearest((x + 1) * sheet.width, cols),
                    nearest((y + 1) * sheet.height, rows),
                )
            )
    else:
        require(req.get("cols") is None and req.get("rows") is None, "grid options require sheet")
        if has[2]:
            pics, native, loop = load_gif(path(req["sourceGif"]))
            count = len(pics)
            w, h = pics[0].size

            def cell(i):
                return pics[i]
        else:
            files = req["inputs"]
            require(
                isinstance(files, list) and 2 <= len(files) <= MAX_FRAMES, "inputs must contain 2..240 paths"
            )
            paths = [path(value) for value in files]
            require(
                all(p.is_file() and 0 < p.stat().st_size <= 32 * MIB for p in paths),
                "invalid input file or size",
            )
            require(sum(p.stat().st_size for p in paths) <= 256 * MIB, "total input exceeds 256 MiB")
            count = len(paths)
            first = load_static(paths[0], remaining)
            w, h = first.size

            def cell(i):
                image = first if i == 0 else load_static(paths[i], remaining)
                # w and h become the output canvas after cropping and scaling.
                require(image.size == first.size, "input frames must have matching dimensions")
                return image

    w -= 2 * inset
    h -= 2 * inset
    require(min(w, h) > 0, "inset leaves an empty frame")
    if req.get("width") is not None:
        width = integer(req["width"], 16, MAX_EDGE, "width")
        w, h = width, max(1, nearest(h * width, w))
    require(max(w, h) <= MAX_EDGE, "output canvas exceeds 2048")
    order = parse_order(req.get("frames"), count)
    return (w, h), cell, order, native, loop


def transform(req, cells, size, inset):
    tolerance = integer(req.get("tolerance", 60), 0, 255, "tolerance")
    key = req.get("key")
    if key is not None:
        require(isinstance(key, str) and re.fullmatch("#[0-9a-fA-F]{6}", key), "key must be #RRGGBB")
        key = tuple(bytes.fromhex(key[1:]))
    for frame in cells:
        if inset:
            frame = frame.crop((inset, inset, frame.width - inset, frame.height - inset))
        if key is not None:
            rgb = frame.convert("RGB")
            r, g, b = ImageChops.difference(rgb, Image.new("RGB", frame.size, key)).split()
            # ImageMath's integer intermediate prevents saturating the distance at 255.
            mask = ImageMath.lambda_eval(
                lambda v: (v["r"] + v["g"] + v["b"] <= tolerance) * 255, r=r, g=g, b=b
            ).convert("L")
            frame = frame.copy()
            frame.paste((0, 0, 0, 0), mask=mask)
        if req.get("centerAlpha"):
            # Match the Rust encoder: center the nonzero-alpha box before resizing.
            box = frame.getbbox(alpha_only=True)
            if box and box != (0, 0, *frame.size):
                content = frame.crop(box)
                frame = Image.new("RGBA", frame.size)
                frame.paste(
                    content, ((frame.width - content.width) // 2, (frame.height - content.height) // 2)
                )
        frame = frame.resize(size, Image.Resampling.LANCZOS) if frame.size != size else frame
        yield frame


def interpolate(frames, schedule):
    count = len(schedule)
    try:
        import cv2 as cv
        import numpy as np
    except ImportError as exc:
        raise Invalid("interpolate requires requirements-flow.txt") from exc
    cv.setNumThreads(1)
    first = next(frames)
    height, width = first.height, first.width
    yy, xx = np.indices((height, width), dtype=np.float32)
    grid = np.dstack((xx, yy))

    # Dense flow can lose an isolated subject that has travelled farther than
    # the local search window. Measure position and orientation in color + alpha
    # when the background is stable. Keep memory bounded even with long sheets.
    def premultiplied(frame):
        pixels = np.array(frame, dtype=np.float32)
        pixels[..., :3] *= pixels[..., 3:] / 255
        return pixels

    def background(first, remainder):
        # Two frames alone do not identify which patch is static. A uniform
        # border allows inference on icons, including transparent backgrounds.
        corners = premultiplied(first)
        rim = np.concatenate((corners[0], corners[-1], corners[:, 0], corners[:, -1]))
        color = np.median(rim, axis=0)
        if np.max(np.abs(rim - color)) < 2:
            return np.broadcast_to(color, corners.shape)
        if count < 5 or count * width * height > 12 * MIB:
            return None
        sequence = [first, *remainder]
        frames_buffer.extend(sequence[1:])
        indices = np.linspace(0, count - 1, min(9, count), dtype=int)
        samples = np.stack([np.rint(premultiplied(sequence[i])).astype(np.uint8) for i in indices])
        return np.median(samples, axis=0, overwrite_input=True).astype(np.float32)

    frames_buffer = []
    backdrop = background(first, frames)
    if frames_buffer:
        frames = iter(frames_buffer)

    def subject(pixels):
        if backdrop is None:
            return None
        mask = (np.max(np.abs(pixels - backdrop), axis=2) > 36).astype(np.uint8)
        area = int(mask.sum())
        if not 25 <= area <= 0.22 * width * height:
            return None
        n, labels, stats, points = cv.connectedComponentsWithStats(mask)
        if n < 2:
            return None
        index = 1 + np.argmax(stats[1:, cv.CC_STAT_AREA])
        if stats[index, cv.CC_STAT_AREA] < 0.92 * area:
            return None
        x, y, w, h = stats[index, :4]
        if not x or not y or x + w >= width or y + h >= height:
            return None
        region = (labels == index).astype(np.uint8)
        m = cv.moments(region)
        angle = np.degrees(0.5 * np.arctan2(2 * m["mu11"], m["mu20"] - m["mu02"]))
        return region, points[index], angle, pixels[region > 0].mean(axis=0)

    def track(a, b):
        if a is None or b is None:
            return None
        ma, ca, angle_a, color_a = a
        mb, cb, angle_b, color_b = b
        if np.max(np.abs(color_a - color_b)) > 35 or np.linalg.norm(cb - ca) < 2:
            return None
        delta = (angle_a - angle_b + 90) % 180 - 90
        # Never infer an arbitrary rotation of a round object. A rotation
        # must materially improve the aligned silhouettes.
        best, chosen = 0, 0
        for angle in (0, delta):
            if abs(angle) > 60:
                continue
            op = cv.getRotationMatrix2D(tuple(ca), angle, 1)
            op[:, 2] += cb - ca
            aligned = cv.warpAffine(ma, op, (width, height), flags=cv.INTER_NEAREST)
            score = np.count_nonzero(aligned & mb) / np.count_nonzero(aligned | mb)
            if score > best + 0.035:
                best, chosen = score, angle
        if best < 0.68:
            return None
        return chosen

    def tracked(pixels, info, center, angle):
        mask, source, _, _ = info
        op = cv.getRotationMatrix2D(tuple(source), angle, 1)
        op[:, 2] += center - source
        # Keep anti-aliased edge coverage separate from source alpha.
        mask = cv.dilate(mask, np.ones((3, 3), np.uint8)).astype(np.float32)
        foreground = cv.warpAffine(pixels * mask[..., None], op, (width, height))
        coverage = cv.warpAffine(mask, op, (width, height))
        return foreground + backdrop * (1 - coverage[..., None])

    def prepare(frame):
        pixels = np.array(frame, dtype=np.float32)
        alpha = pixels[..., 3:] / 255
        pixels[..., :3] *= alpha
        # Estimate motion over neutral gray. Hidden RGB must never leak into
        # the color or motion estimate along a transparent silhouette.
        gray = cv.cvtColor(pixels[..., :3] + 127 * (1 - alpha), cv.COLOR_RGB2GRAY)
        return pixels, gray.astype(np.uint8), subject(pixels)

    def sample(data, coordinates):
        return cv.remap(data, coordinates, None, cv.INTER_LINEAR, borderMode=cv.BORDER_REPLICATE)

    def estimate(a, b):
        return cv.calcOpticalFlowFarneback(a, b, None, 0.5, 4, 19, 4, 7, 1.5, 0)

    def confidence(forward, back):
        dest = grid + forward
        residual = forward + sample(back, dest)
        error = np.sum(residual * residual, axis=2)
        scale = 1 + 0.02 * np.sum(forward * forward, axis=2)
        visible = (
            (dest[..., 0] >= 0)
            & (dest[..., 0] <= width - 1)
            & (dest[..., 1] >= 0)
            & (dest[..., 1] <= height - 1)
        )
        # Downweight inconsistent or occluded matches but retain a finite
        # fallback if both directions are unreliable.
        return (0.01 + visible * (scale / (scale + error))).astype(np.float32)

    def warp(image, flow, quality, t):
        coords = grid - t * flow
        coords = grid - t * sample(flow, coords)
        return sample(image, coords), sample(quality, coords)[..., None] * (1 - t)

    def between(a, b, copies):
        if len(copies) < 2:
            return
        factor = len(copies)
        angle = track(a[2], b[2])
        if angle is None:
            fwd, back = estimate(a[1], b[1]), estimate(b[1], a[1])
            qa, qb = confidence(fwd, back), confidence(back, fwd)
        for k in range(1, factor):
            t = k / factor
            if angle is not None:
                center = a[2][1] * (1 - t) + b[2][1] * t
                one = tracked(a[0], a[2], center, angle * t)
                two = tracked(b[0], b[2], center, angle * (t - 1))
                rgba = one * (1 - t) + two * t
            else:
                one, wa = warp(a[0], fwd, qa, t)
                two, wb = warp(b[0], back, qb, 1 - t)
                rgba = (one * wa + two * wb) / (wa + wb)
            alpha = rgba[..., 3:]
            rgba[..., :3] *= 255 / np.maximum(alpha, 0.5)
            rgba[alpha[..., 0] < 0.5] = 0
            yield from repeat(Image.fromarray(np.clip(np.rint(rgba), 0, 255).astype(np.uint8)), copies[k])

    initial = previous = prepare(first)
    if schedule[0]:
        yield from repeat(first, schedule[0][0])
    for i, frame in enumerate(frames, 1):
        current = prepare(frame)
        yield from between(previous, current, schedule[i - 1])
        if schedule[i]:
            yield from repeat(frame, schedule[i][0])
        previous = current
    yield from between(previous, initial, schedule[-1])


def gif_frame(file, im, duration, repeats, index):
    # Encode every frame separately. Pillow save_all can coalesce adjacent
    # duplicates and destroy exact frame indexing, even with optimize=False.
    palette = im.convert("RGB").quantize(colors=255, method=Image.Quantize.MEDIANCUT)
    palette.putpalette(bytes(palette.getpalette()).ljust(768, b"\0"))
    palette.paste(255, mask=im.getchannel("A").point([255] * 128 + [0] * 128))
    if not index:
        options = {"background": 255, "transparency": 255}
        if repeats >= 0:
            options["loop"] = repeats
        header, _ = GifImagePlugin.getheader(palette, info=options)
        file.writelines(header)
    file.writelines(
        GifImagePlugin.getdata(
            palette, duration=duration, disposal=2, transparency=255, include_color_table=bool(index)
        )
    )


def u24(n):
    return n.to_bytes(3, "little")


def chunk(tag, data):
    return tag + struct.pack("<I", len(data)) + data + (b"\0" if len(data) % 2 else b"")


def webp_frame(file, frame, duration, repeats, index):
    # Use full-canvas, non-blended ANMF records. libwebp's normal animation
    # encoder may merge duplicate frames and alter the user's exact timeline.
    dims = u24(frame.width - 1) + u24(frame.height - 1)
    if not index:
        file.write(b"RIFF\0\0\0\0WEBP")
        file.write(chunk(b"VP8X", b"\x12\0\0\0" + dims))
        file.write(chunk(b"ANIM", struct.pack("<IH", 0, plays(repeats))))
    buf = io.BytesIO()
    frame.save(buf, format="WEBP", lossless=True, exact=True, method=3)
    body = buf.getvalue()[12:]
    require(body.startswith(b"VP8L"), "expected a lossless WebP frame")
    header = b"\0" * 6 + dims + u24(duration) + b"\x02"
    file.write(chunk(b"ANMF", header + body))


def plays(repeats):
    # WebP and APNG store total plays, GIF stores extra plays.
    return 1 if repeats == -1 else repeats + 1 if repeats else 0


def png_chunk(tag, payload):
    crc = zlib.crc32(payload, zlib.crc32(tag))
    return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)


def apng_frame(file, frame, duration, repeats, index, count):
    # Full RGBA canvas, source blend. Emit each IDAT stream separately to
    # retain even visually identical frames and bound decoded working memory.
    w, h = frame.size
    if not index:
        file.write(b"\x89PNG\r\n\x1a\n")
        file.write(png_chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)))
        file.write(png_chunk(b"acTL", struct.pack(">II", count, plays(repeats))))
    seq = 2 * index - 1 if index else 0
    file.write(png_chunk(b"fcTL", struct.pack(">IIIIIHHBB", seq, w, h, 0, 0, duration, 1000, 0, 0)))
    rgba = frame.tobytes()
    row = 4 * w
    pixels = b"".join(b"\0" + rgba[i : i + row] for i in range(0, len(rgba), row))
    data = zlib.compress(pixels, 3)
    if not index:
        file.write(png_chunk(b"IDAT", data))
    else:
        file.write(png_chunk(b"fdAT", struct.pack(">I", seq + 1) + data))


def encode(file, frames, delays, fmt, repeats, limit):
    has_alpha = False
    for i, (frame, delay) in enumerate(zip(frames, delays, strict=True)):
        if fmt == "apng":
            apng_frame(file, frame, delay, repeats, i, len(delays))
        elif fmt == "gif":
            gif_frame(file, frame, delay, repeats, i)
        else:
            has_alpha |= frame.getchannel("A").getextrema()[0] < 255
            webp_frame(file, frame, delay, repeats, i)
        require(file.tell() <= limit, "output exceeds maxBytes")
    if fmt == "gif":
        file.write(b";")
    elif fmt == "apng":
        file.write(png_chunk(b"IEND", b""))
    else:
        size = file.tell()
        file.seek(4)
        file.write(struct.pack("<I", size - 8))
        if not has_alpha:
            file.seek(20)  # VP8X feature byte. Leave only the animation flag.
            file.write(b"\x02")
        file.seek(size)
    require(file.tell() <= limit, "output exceeds maxBytes")
    file.flush()
    os.fsync(file.fileno())


def verify(staged, size, delays, fmt, repeats):
    actual = []
    expected_loop = plays(repeats) if fmt != "gif" else repeats
    with Image.open(staged, formats=("PNG" if fmt == "apng" else fmt.upper(),)) as im:
        require(
            im.size == size and im.info.get("loop", -1) == expected_loop, "encoded canvas or loop mismatch"
        )
        require(im.n_frames == len(delays), "encoded frame count mismatch")
        for i in range(im.n_frames):
            im.seek(i)
            im.load()
            actual.append(round(im.info["duration"]))
    require(delays == actual, "encoded frame delays mismatch")
    return sum(actual)


def png_file(image, filename):
    with filename.open("xb") as stream:
        image.save(stream, format="PNG")
        stream.flush()
        os.fsync(stream.fileno())
    with Image.open(filename, formats=("PNG",)) as saved:
        saved.load()
        require(saved.size == image.size and saved.mode == "RGBA", "PNG export verification failed")
    return filename.stat().st_size


def export_frames(req, dest, fmt, size, sequence, delays, repeats, limit, extra):
    w, h = size
    if fmt == "sequence":
        dest.mkdir()
        metadata = {
            "width": w,
            "height": h,
            "loop": max(0, repeats),
            "once": repeats == -1,
            "delaysMs": delays,
        }
        json_file = dest / "timeline.json"
        with json_file.open("x", encoding="utf-8") as stream:
            json.dump(metadata, stream, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
        total = json_file.stat().st_size
        for i, frame in enumerate(sequence, 1):
            total += png_file(frame, dest / f"frame-{i:04d}.png")
            require(total <= limit, "sequence exceeds maxBytes")
        return total
    if "sheetCols" in req:
        candidates = [integer(req["sheetCols"], 1, 16, "sheetCols")]
    else:
        preferred = math.ceil(math.sqrt(len(delays)))
        candidates = sorted(range(1, 17), key=lambda c: (abs(c - preferred), c))
    for cols in candidates:
        rows = math.ceil(len(delays) / cols)
        if w * h * cols * rows <= 16_777_216 and max(w * cols, h * rows) <= 16383:
            break
    else:
        raise Invalid("sheet dimensions exceed limits")
    sheet = Image.new("RGBA", (w * cols, h * rows))
    for i, frame in enumerate(sequence):
        sheet.paste(frame, (i % cols * w, i // cols * h))
    extra.update(sheetCols=cols, sheetRows=rows, sheetWidth=w * cols, sheetHeight=h * rows)
    return png_file(sheet, dest)


def ffmpeg(executable, args):
    env = {
        name: os.environ[name]
        for name in ("SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR")
        if name in os.environ
    }
    # No shell, reports, user environment, media URLs or input filenames from
    # the request. FFmpeg receives only our own freshly encoded files.
    cmd = [
        str(executable),
        "-hide_banner",
        "-v",
        "error",
        "-nostdin",
        "-xerror",
        "-threads",
        "2",
        "-filter_threads",
        "1",
        "-protocol_whitelist",
        "file,pipe",
        *args,
    ]
    try:
        result = subprocess.run(
            cmd,
            check=True,
            timeout=90,
            env=env,
            stdin=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return result.stdout.decode("ascii", errors="replace")
    except (OSError, subprocess.SubprocessError) as exc:
        raise Invalid("FFmpeg failed. Check APNG, libx264 and libvpx-vp9 support.") from exc


def video(executable, dest, fmt, size, frames, delays, limit, warnings):
    # APNG preserves variable display times exactly without an unsafe concat
    # script. Only explicitly requested exports are transcoded.
    data = dest.with_suffix(".apng")
    transparent = False

    def prepared():
        nonlocal transparent
        for frame in frames:
            if frame.getchannel("A").getextrema()[0] < 255:
                transparent = True
                if fmt == "mp4":
                    frame = Image.alpha_composite(Image.new("RGBA", size, "black"), frame)
            yield frame

    with data.open("xb") as stream:
        encode(stream, prepared(), delays, "apng", -1, 540 * MIB)
    if fmt == "webm":
        codec = [
            "-c:v",
            "libvpx-vp9",
            "-pix_fmt",
            "yuva420p" if transparent else "yuv420p",
            "-b:v",
            "0",
            "-crf",
            "22",
            "-cpu-used",
            "5",
            "-auto-alt-ref",
            "0",
        ]
        if transparent:
            warnings.append("WebM alpha requires a compatible VP9 player.")
    else:
        odd = any(side % 2 for side in size)
        codec = [
            "-c:v",
            "libx264",
            "-bf",
            "0",
            "-preset",
            "veryfast",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv444p" if odd else "yuv420p",
        ]
        if transparent:
            warnings.append("MP4 has no alpha. Transparent areas were composited on black.")
        if odd:
            warnings.append("Odd MP4 dimensions require a player supporting H.264 4:4:4.")
    timebase = ["-fps_mode", "passthrough", "-enc_time_base", "demux", "-threads", "2"]
    ffmpeg(
        executable,
        [
            "-ignore_loop",
            "1",
            "-f",
            "apng",
            "-i",
            str(data),
            *timebase,
            *codec,
            "-an",
            "-map_metadata",
            "-1",
            "-fs",
            str(limit + 1),
            "-f",
            fmt,
            "-n",
            str(dest),
        ],
    )
    require(dest.stat().st_size <= limit, "video exceeds maxBytes")
    decoder = ["-c:v", "libvpx-vp9"] if fmt == "webm" else []
    verify_alpha = ["-vf", "alphaextract"] if transparent and fmt == "webm" else []
    crc = ffmpeg(
        executable, [*decoder, "-i", str(dest), *verify_alpha, *timebase, "-f", "framecrc", "pipe:1"]
    )
    clock = re.search(r"#tb 0:\s*(\d+)/(\d+)", crc)
    require(clock and f"#dimensions 0: {size[0]}x{size[1]}" in crc, "video canvas verification failed")
    scale = int(clock[1]) * 1000 / int(clock[2])
    rows = [line.split(",") for line in crc.splitlines() if line.startswith("0,")]
    require(len(rows) == len(delays), "video frame count mismatch. Check maxBytes.")
    elapsed = 0
    for row, delay in zip(rows, delays, strict=True):
        require(abs(int(row[2]) * scale - elapsed) <= 1, "video timestamps do not match")
        elapsed += delay
    last = rows[-1]
    require(abs((int(last[2]) + int(last[3])) * scale - elapsed) <= 2, "video duration mismatch")
    return elapsed


def publish(staged, out):
    folder = staged.is_dir()
    for version in range(1, 1000):
        if version == 1:
            dest = out
        elif folder:
            dest = out.with_name(f"{out.name}-v{version}")
        else:
            dest = out.with_name(f"{out.stem}-v{version}{out.suffix}")
        try:
            if os.name == "nt":
                os.rename(staged, dest)
            elif folder:
                # POSIX rename can replace an existing empty directory. Reserve
                # the name first, then atomically replace only our empty folder.
                dest.mkdir(mode=0o700)
                try:
                    os.rename(staged, dest)
                except OSError:
                    dest.rmdir()
                    raise
            else:
                os.link(staged, dest)
            return dest
        except FileExistsError:
            continue
    raise Invalid("no unused output name through -v999")


def review(frames, count, edge, once, extra):
    """Bounded thumbnail-based anomaly hints. Never reject or auto-regenerate."""

    def distance(a, b):
        return sum(ImageChops.difference(a, b).tobytes()) / (24 * 24 * 4 * 255)

    samples = min(9, count)
    chosen = {i * (count - 1) // (samples - 1) for i in range(samples)}
    duplicates, missing, deltas = [], [], []
    if edge:
        cols = math.ceil(math.sqrt(samples))
        cell = max(16, math.ceil(edge / cols))
        board = Image.new("RGB", (cols * cell, math.ceil(samples / cols) * cell))
        board.putdata(
            [
                (223,) * 3 if (x // 8 + y // 8) % 2 == 0 else (246,) * 3
                for y in range(board.height)
                for x in range(board.width)
            ]
        )
        index = 0
    first = previous = None
    for i, frame in enumerate(frames):
        if edge and i in chosen:
            dimensions = tuple(max(1, nearest(side * (cell - 4), max(frame.size))) for side in frame.size)
            tile = frame.resize(dimensions, Image.Resampling.LANCZOS)
            x = index % cols * cell + (cell - tile.width) // 2
            y = index // cols * cell + (cell - tile.height) // 2
            board.paste(tile, (x, y), tile.getchannel("A"))
            index += 1
        sample = frame.resize((24, 24), Image.Resampling.LANCZOS)
        alpha = sample.getchannel("A")
        seen = Image.new("RGB", sample.size, "white")
        seen.paste(sample, mask=alpha)
        lo, hi = min(seen.tobytes()), max(seen.tobytes())
        if alpha.getextrema()[1] < 12 or (hi - lo < 6 and (hi <= 8 or lo >= 247)):
            missing.append(i + 1)
        seen.putalpha(alpha)
        if first is None:
            first = seen
        else:
            change = distance(previous, seen)
            if not change:
                duplicates.append(i + 1)
            deltas.append(change)
        previous = seen
        yield frame
    threshold = min(0.36, max(0.12, median_low(deltas) * 3 + 0.04))
    extra["motion"] = {
        "duplicates": duplicates,
        "jumps": [i + 2 for i, d in enumerate(deltas) if d > threshold],
        "missing": missing if len(missing) < count else [],
        "loopSeam": not once and distance(first, previous) > threshold,
    }
    if edge:
        board.thumbnail((edge, edge), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        board.save(buf, format="PNG")
        extra["preview"] = base64.b64encode(buf.getvalue()).decode("ascii")


def animate(req):
    allowed = {
        "sheet",
        "inputs",
        "sourceGif",
        "out",
        "cols",
        "rows",
        "fps",
        "frame_ms",
        "frames",
        "inset",
        "width",
        "key",
        "tolerance",
        "loop",
        "interpolate",
        "once",
        "preserveDuration",
        "speed",
        "playback",
        "stabilize",
        "maxBytes",
        "format",
        "sheetCols",
        "ffmpegPath",
        "preview",
        "autoGrid",
        "centerAlpha",
    }
    require(type(req) is dict and set(req) <= allowed, "invalid animation options")
    req = {k: v for k, v in req.items() if v is not None}
    require(req.get("autoGrid", False) is False, "Python requires explicit grid dimensions")
    out = path(req.get("out"))
    suffix = out.suffix.lower()
    fmt = req.get("format", suffix[1:])
    require(fmt in ("gif", "webp", "apng", "sequence", "sheet", "mp4", "webm"), "unknown animation format")
    if fmt != "sequence":
        # Path() already stripped any trailing separator or "." component.
        require(os.path.basename(req["out"]) not in ("", ".", "..") and not out.is_dir(), "output must be a file")
        valid = {"apng": (".apng", ".png"), "sheet": (".png",)}.get(fmt, ("." + fmt,))
        require(suffix in valid, "animation format and output extension differ")
    require(out.name not in ("", ".", ".."), "output needs a local name")
    require(fmt == "sheet" or "sheetCols" not in req, "sheetCols requires sheet export")
    limit = integer(req.get("maxBytes", 64 * MIB), 1, 64 * MIB, "maxBytes")
    edge = integer(req.get("preview", 0), 0, 256, "preview")
    for key in ("once", "stabilize", "centerAlpha"):
        require(type(req.get(key, False)) is bool, f"{key} must be a boolean")
    require(not (req.get("once") and "loop" in req), "choose once or loop")
    is_video = fmt in ("mp4", "webm")
    if is_video:
        require("ffmpegPath" in req, "video export requires ffmpegPath")
        exe = path(req["ffmpegPath"])
        require(
            exe.name.lower() in ("ffmpeg", "ffmpeg.exe") and exe.is_file() and os.access(exe, os.X_OK),
            "ffmpegPath must name an installed local FFmpeg executable",
        )
        require(req.get("loop", -1) == -1, "video exports contain one cycle")
    else:
        require("ffmpegPath" not in req, "ffmpegPath is only valid for MP4 or WebM")

    inset = integer(req.get("inset", 0), 0, 40, "inset")
    size, cell, order, native, source_loop = source(req, inset)
    repeats = integer(req.get("loop", source_loop), -1, 65534, "loop")
    if is_video or req.get("once"):
        repeats = -1
    selected = len(order)
    order, intervals = playback(req, order, native, repeats)
    warnings = []
    delays, schedule = timeline(req, intervals, fmt, repeats, warnings)
    total = len(delays)
    area = size[0] * size[1]
    require(
        2 <= total <= MAX_FRAMES and area * max(total, len(order)) <= MAX_PIXELS,
        "animation exceeds frame or pixel limits",
    )
    estimates = sum(max(0, len(copies) - 1) for copies in schedule)
    held = total - sum(len(copies) for copies in schedule)
    dropped = schedule.count([])
    extra = {
        "sourceFrames": selected,
        "replayedFrames": len(order) - selected,
        "interpolatedFrames": estimates,
        "heldFrames": held,
        "droppedFrames": dropped,
        "stabilizedFrames": 0,
        "once": repeats == -1,
        "loop": max(0, repeats),
        "delaysMs": delays,
    }
    frames = transform(req, (cell(i) for i in order), size, inset)
    if req.get("stabilize"):
        frames = stabilize(frames, extra)
    if estimates:
        require(area <= MIB, "interpolation limit is 1048576 pixels per frame")
        frames = interpolate(frames, schedule)
        warnings.append("Motion-estimated frames may contain occlusion, motion or transparency artifacts.")
    else:
        frames = hold_frames(frames, schedule)
    if held or dropped:
        warnings.append(f"Timing held {held} extra samples and skipped {dropped} source frames.")
    frames = review(frames, total, edge, repeats == -1, extra)
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".gpt-image-", dir=out.parent) as folder:
        staged = Path(folder) / "output"
        if fmt in ("sequence", "sheet"):
            length = export_frames(req, staged, fmt, size, frames, delays, repeats, limit, extra)
            elapsed = sum(delays)
        elif is_video:
            elapsed = video(exe, staged, fmt, size, frames, delays, limit, warnings)
            length = staged.stat().st_size
        else:
            with staged.open("xb") as file:
                encode(file, frames, delays, fmt, repeats, limit)
            elapsed = verify(staged, size, delays, fmt, repeats)
            length = staged.stat().st_size
        require(0 < length <= limit, "output exceeds maxBytes")
        dest = publish(staged, out)
    return {
        "path": str(dest),
        "width": size[0],
        "height": size[1],
        "frames": total,
        "durationMs": elapsed,
        "bytes": length,
        "format": fmt,
        "versioned": dest != out,
        "warnings": warnings,
        "fps": total * 1000 / elapsed,
        **extra,
    }


def main():
    try:
        request = sys.stdin.buffer.read(MIB + 1)
        require(len(request) <= MIB, "request exceeds 1 MiB")
        print(json.dumps(animate(json.loads(request.decode("utf-8"))), separators=(",", ":")))
    except Invalid as exc:
        sys.exit(str(exc))
    except Exception:  # noqa: BLE001 - never echo untrusted decoder diagnostics across the CLI boundary.
        sys.exit(
            "Invalid request, unreadable frames or unsupported local encoder. Check paths and dependencies."
        )


if __name__ == "__main__":
    main()
