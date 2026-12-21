"""Local animation encoder. One bounded JSON request on stdin, one receipt on stdout."""

import io
import json
import os
import re
import struct
import sys
import tempfile
from itertools import pairwise
from pathlib import Path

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
        for token in value.split(","):
            match = re.fullmatch(r"([0-9]{1,3})(?:\s*-\s*([0-9]{1,3}))?", token.strip())
            require(match, "frames must be one-based numbers or ascending ranges")
            start = int(match[1])
            end = int(match[2] or start)
            require(1 <= start <= end <= count, "frame index out of range")
            order.extend(range(start - 1, end))
            require(len(order) <= MAX_FRAMES, "too many selected frames")
    require(2 <= len(order) <= MAX_FRAMES, "select 2..240 frames")
    return order


def durations(req, count, fmt, native, warnings):
    fps = req.get("fps")
    frame_ms = req.get("frame_ms")
    tick = 10 if fmt == "gif" else 1
    if fps is not None:
        require(frame_ms is None, "choose fps or frame_ms")
        integer(fps, 1, 60, "fps")
        ends = [nearest(i * 1000, fps * tick) * tick for i in range(count + 1)]
    else:
        if frame_ms is None and native:
            values = native
        else:
            text = "100" if frame_ms is None else frame_ms
            require(isinstance(text, str) and len(text) <= 4096, "invalid frame_ms")
            parts = [part.strip() for part in text.split(",")]
            require(all(re.fullmatch(r"[0-9]{1,5}", p) for p in parts), "frame_ms must list integers")
            values = [integer(int(p), 10, 60000, "frame_ms") for p in parts]
            if len(values) == 1:
                values *= count
        require(len(values) == count, "frame_ms must match the playback order")
        total = 0
        ends = [0]
        for value in values:
            total += value
            ends.append(nearest(total, tick) * tick)
        require(total <= MAX_SECONDS_MS, "animation exceeds 60 seconds")
        require(total * 60 >= count * 1000, "local timing exceeds 60 fps")
    require(ends[-1] <= MAX_SECONDS_MS, "animation exceeds 60 seconds")
    delays = [b - a for a, b in pairwise(ends)]
    if min(delays) <= 10:
        warnings.append(
            "Some players stretch 10ms GIF frames to 100ms. For 60 fps use animated WebP."
            if fmt == "gif"
            else "Some players extend WebP delays of 10ms or less."
        )
    return delays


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
        return pictures, delays, im.info.get("loop", 0)


def source(req, inset):
    has = [req.get(name) is not None for name in ("sheet", "inputs", "sourceGif")]
    require(sum(has) == 1, "choose sheet, inputs or sourceGif")
    remaining = [256 * MIB]
    native, loop = None, 0
    if has[0]:
        cols = integer(req.get("cols"), 1, 12, "cols")
        rows = integer(req.get("rows"), 1, 12, "rows")
        sheet = load_static(path(req["sheet"]), remaining)
        count = cols * rows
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
                require(image.size == (w, h), "input frames must have matching dimensions")
                return image

    w -= 2 * inset
    h -= 2 * inset
    require(min(w, h) > 0, "inset leaves an empty frame")
    if req.get("width") is not None:
        width = integer(req["width"], 16, MAX_EDGE, "width")
        w, h = width, max(1, nearest(h * width, w))
    require(max(w, h) <= MAX_EDGE, "output canvas exceeds 2048")
    order = parse_order(req.get("frames"), count)
    if native:
        native = [native[i] for i in order]
    return (w, h), (cell(i) for i in order), len(order), native, loop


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
        frame = frame.resize(size, Image.Resampling.LANCZOS) if frame.size != size else frame
        yield frame


def interpolate(frames, factor, count):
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

    def between(a, b):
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
            yield Image.fromarray(np.clip(np.rint(rgba), 0, 255).astype(np.uint8))

    initial = previous = prepare(first)
    yield first
    for frame in frames:
        current = prepare(frame)
        yield from between(previous, current)
        yield frame
        previous = current
    yield from between(previous, initial)


def gif_frame(file, im, duration, repeats, index):
    # Encode every frame separately. Pillow save_all can coalesce adjacent
    # duplicates and destroy exact frame indexing, even with optimize=False.
    palette = im.convert("RGB").quantize(colors=255, method=Image.Quantize.MEDIANCUT)
    palette.putpalette(bytes(palette.getpalette()).ljust(768, b"\0"))
    palette.paste(255, mask=im.getchannel("A").point([255] * 128 + [0] * 128))
    if not index:
        header, _ = GifImagePlugin.getheader(
            palette, info={"loop": repeats, "background": 255, "transparency": 255}
        )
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
        file.write(chunk(b"ANIM", struct.pack("<IH", 0, repeats + 1 if repeats else 0)))
    buf = io.BytesIO()
    frame.save(buf, format="WEBP", lossless=True, exact=True, method=3)
    body = buf.getvalue()[12:]
    require(body.startswith(b"VP8L"), "expected a lossless WebP frame")
    header = b"\0" * 6 + dims + u24(duration) + b"\x02"
    file.write(chunk(b"ANMF", header + body))


def encode(file, frames, delays, fmt, repeats):
    writer = gif_frame if fmt == "gif" else webp_frame
    for i, (frame, delay) in enumerate(zip(frames, delays, strict=True)):
        writer(file, frame, delay, repeats, i)
        require(file.tell() < 64 * MIB, "animation exceeds 64 MiB")
    if fmt == "gif":
        file.write(b";")
    else:
        size = file.tell()
        file.seek(4)
        file.write(struct.pack("<I", size - 8))
    file.flush()
    os.fsync(file.fileno())


def verify(staged, size, delays, fmt, repeats):
    actual = []
    expected_loop = repeats + 1 if repeats and fmt == "webp" else repeats
    with Image.open(staged, formats=(fmt.upper(),)) as im:
        require(im.size == size and im.info.get("loop") == expected_loop, "encoded canvas or loop mismatch")
        require(im.n_frames == len(delays), "encoded frame count mismatch")
        for i in range(im.n_frames):
            im.seek(i)
            im.load()
            actual.append(im.info.get("duration"))
    require(delays == actual, "encoded frame delays mismatch")
    return sum(actual)


def publish(staged, out):
    # Same-directory publication. Windows rename and POSIX link both fail
    # when a concurrent writer has already reserved the destination name.
    for version in range(1, 1000):
        dest = out if version == 1 else out.with_name(f"{out.stem}-v{version}{out.suffix}")
        try:
            if os.name == "nt":
                os.rename(staged, dest)
            else:
                os.link(staged, dest)
            return dest
        except FileExistsError:
            continue
    raise Invalid("no unused output name through -v999")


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
    }
    require(type(req) is dict and set(req) <= allowed, "invalid animation options")
    req = {k: v for k, v in req.items() if v is not None}
    out = path(req.get("out"))
    fmt = out.suffix[1:].lower()
    require(fmt in ("gif", "webp"), "use .gif or .webp output")
    inset = integer(req.get("inset", 0), 0, 40, "inset")
    size, cells, count, native, loop = source(req, inset)
    repeats = integer(req.get("loop", loop), 0, 65534, "loop")
    factor = integer(req["interpolate"], 2, 8, "interpolate") if "interpolate" in req else 1
    total = count * factor
    area = size[0] * size[1]
    require(total <= MAX_FRAMES and area * total <= MAX_PIXELS, "animation exceeds frame or pixel limits")
    frames = transform(req, cells, size, inset)
    warnings = []
    if factor > 1:
        require("fps" in req, "interpolate requires a target fps")
        require(area <= MIB, "interpolation limit is 1048576 pixels per frame")
        frames = interpolate(frames, factor, count)
        warnings.append("Motion-estimated frames may contain occlusion, motion or transparency artifacts.")
    delays = durations(req, total, fmt, native, warnings)
    out.parent.mkdir(parents=True, exist_ok=True)
    staged = None
    try:
        with tempfile.NamedTemporaryFile(prefix=".gpt-image-", dir=out.parent, delete=False) as file:
            staged = Path(file.name)
            encode(file, frames, delays, fmt, repeats)
        elapsed = verify(staged, size, delays, fmt, repeats)
        length = staged.stat().st_size
        dest = publish(staged, out)
    finally:
        if staged is not None:
            staged.unlink(missing_ok=True)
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
        "sourceFrames": count,
        "interpolatedFrames": total - count,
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
