"""Offline, generated fixtures only. Execute with python -I -B python/test_sprite_gif.py."""

import base64
import io
import json
import os
import random
import runpy
import subprocess
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from PIL import Image, ImageChops, ImageDraw

SCRIPT = Path(__file__).with_name("sprite_gif.py")
module = runpy.run_path(str(SCRIPT))
animate = module["animate"]
Invalid = module["Invalid"]


def read_frames(name):
    with Image.open(name) as image:
        result = []
        for i in range(image.n_frames):
            image.seek(i)
            rgba = image.convert("RGBA")
            result.append((rgba, image.info["duration"]))
        return result, image.info.get("loop")


def run_cli(data):
    return subprocess.run(
        [sys.executable, "-I", "-B", str(SCRIPT)], input=data, capture_output=True, timeout=30, check=False
    )


class AnimationTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.sheet = self.dir / "纸片.png"
        rgb = Image.new("RGB", (100, 60), "#00b140")
        draw = ImageDraw.Draw(rgb)
        for n in range(60):
            x, y = n % 10 * 10, n // 10 * 10
            draw.rectangle((x + 1, y + 1, x + 8, y + 8), fill=(150, n, 230))
        rgb.save(self.sheet)
        self.req = {
            "sheet": str(self.sheet),
            "cols": 10,
            "rows": 6,
            "fps": 60,
            "out": str(self.dir / "结果.gif"),
            "key": "#00b140",
        }

    def native_sample(self, loop=None):
        file = self.dir / "sample.gif"
        colors = [(200, 20, 40), (15, 40, 180), (70, 190, 50), (185, 100, 60)]
        source = []
        for i, color in enumerate(colors):
            frame = Image.new("RGBA", (64, 40))
            ImageDraw.Draw(frame).rectangle((i * 12 + 2, 12, i * 12 + 11, 24), fill=color)
            source.append(frame)
        settings = {} if loop is None else {"loop": loop}
        source[0].save(
            file,
            save_all=True,
            append_images=source[1:],
            duration=[40, 220, 100, 40],
            disposal=2,
            optimize=False,
            **settings,
        )
        return {"sourceGif": str(file), "out": str(self.dir / "result.webp")}

    def test_single_play_and_loop_override_roundtrip(self):
        req = self.native_sample()
        for fmt, expected in (("gif", None), ("webp", 1), ("apng", 1)):
            out = self.dir / f"single.{fmt}"
            report = animate(dict(req, out=str(out)))
            self.assertTrue(report["once"])
            self.assertEqual(report["delaysMs"], [40, 220, 100, 40])
            with Image.open(report["path"]) as im:
                self.assertEqual(im.info.get("loop"), expected)
                self.assertEqual(im.n_frames, 4)
            with Image.open(animate(dict(req, out=str(out), loop=0))["path"]) as im:
                self.assertEqual(im.info.get("loop"), 0)
        repeated = self.native_sample(4)
        self.assertEqual(animate(repeated)["loop"], 4)
        self.assertTrue(animate(dict(repeated, once=True))["once"])

    def test_target_fps_preserves_variable_source_timing_and_last_pose(self):
        req = self.native_sample()
        native, _ = read_frames(req["sourceGif"])
        report = animate(dict(req, fps=25))
        self.assertEqual((report["frames"], report["durationMs"], report["fps"]), (10, 400, 25))
        self.assertEqual((report["interpolatedFrames"], report["heldFrames"]), (0, 6))
        frames, _ = read_frames(report["path"])
        expected = [0, 1, 1, 1, 1, 1, 1, 2, 2, 3]
        for (frame, delay), i in zip(frames, expected, strict=True):
            self.assertEqual(delay, 40)
            self.assertEqual(frame.tobytes(), native[i][0].tobytes())
        direct = animate(dict(req, fps=25, preserveDuration=False))
        self.assertEqual((direct["frames"], direct["durationMs"]), (4, 160))
        slow = animate(dict(req, fps=25, speed=0.5))
        self.assertEqual((slow["frames"], slow["durationMs"]), (20, 800))
        skipped = animate(dict(req, fps=5))
        self.assertEqual(skipped["droppedFrames"], 2)
        ends, _ = read_frames(skipped["path"])
        self.assertEqual(ends[0][0].tobytes(), native[0][0].tobytes())
        self.assertEqual(ends[-1][0].tobytes(), native[-1][0].tobytes())

    def test_timing_follows_reversed_frames_and_pingpong_endpoints(self):
        req = self.native_sample()
        original, _ = read_frames(req["sourceGif"])
        for args, order, times in [
            ({"playback": "reverse", "speed": 2}, [3, 2, 1, 0], [20, 50, 110, 20]),
            ({"playback": "pingpong"}, [0, 1, 2, 3, 2, 1, 0], [40, 220, 100, 40, 100, 220, 40]),
            ({"playback": "pingpong", "loop": 0}, [0, 1, 2, 3, 2, 1], [40, 220, 100, 40, 100, 220]),
            ({"playback": "reverse", "frames": "1-3", "frame_ms": "35,55,70"}, [2, 1, 0], [70, 55, 35]),
        ]:
            with self.subTest(args=args):
                out = animate({**req, **args})
                frames, _ = read_frames(out["path"])
                self.assertEqual([t for _, t in frames], times)
                self.assertEqual([f.tobytes() for f, _ in frames], [original[n][0].tobytes() for n in order])

    @unittest.skipUnless(find_spec("cv2") and find_spec("numpy"), "optional optical flow dependencies")
    def test_once_does_not_interpolate_the_end_back_to_the_start(self):
        req = self.native_sample()
        result = animate(dict(req, interpolate=4, fps=25, preserveDuration=False))
        self.assertEqual(result["frames"], 13)
        self.assertEqual(result["interpolatedFrames"], 9)
        orig, _ = read_frames(req["sourceGif"])
        frames, _ = read_frames(result["path"])
        for n in range(4):
            self.assertEqual(frames[n * 4][0].tobytes(), orig[n][0].tobytes())
        self.assertEqual(frames[-1][0].tobytes(), orig[-1][0].tobytes())
        timed = animate(dict(req, interpolate=4, fps=50))
        output, _ = read_frames(timed["path"])
        self.assertEqual((len(output), timed["durationMs"]), (20, 400))
        for idx in (18, 19):
            self.assertEqual(output[idx][0].tobytes(), orig[-1][0].tobytes())
        self.assertEqual(timed["sourceFrames"] + timed["heldFrames"] + timed["interpolatedFrames"], 20)

    def test_byte_budget_blocks_publication(self):
        req = self.native_sample()
        for fmt, ext in [
            ("gif", "gif"),
            ("webp", "webp"),
            ("sequence", "dir"),
            ("sheet", "png"),
            ("apng", "apng"),
        ]:
            out = self.dir / f"limited-{fmt}.{ext}"
            with self.assertRaisesRegex(Invalid, "maxBytes"):
                animate(dict(req, format=fmt, out=str(out), maxBytes=24))
            self.assertFalse(out.exists())
            self.assertFalse(list(self.dir.glob(".gpt-image-*")))
        good = animate(req)
        exact = animate(dict(req, maxBytes=good["bytes"]))
        self.assertEqual(exact["bytes"], good["bytes"])

    def test_file_outputs_reject_directories_before_encoding(self):
        folder = self.dir / "existing.GIF"
        folder.mkdir()
        missing = self.dir / "missing.gif"
        for out in (str(folder), str(missing) + "/", str(missing) + "/."):
            with self.subTest(out=out), self.assertRaisesRegex(Invalid, "output must be a file"):
                animate(dict(self.req, out=out))
        self.assertTrue(folder.is_dir())
        self.assertFalse((self.dir / "existing-v2.GIF").exists())
        self.assertFalse(missing.exists())

    def test_png_exports_are_lossless_and_versioned(self):
        req = self.native_sample()
        native, _ = read_frames(req["sourceGif"])
        sequence = self.dir / "sequence"
        sequence.mkdir()
        sentinel = sequence / "untouched"
        sentinel.write_text("mine", encoding="utf-8")
        report = animate(dict(req, format="sequence", out=str(sequence)))
        root = Path(report["path"])
        self.assertEqual(root.name, "sequence-v2")
        self.assertTrue(report["versioned"])
        self.assertEqual(sentinel.read_text(encoding="utf-8"), "mine")
        self.assertEqual(sum(p.stat().st_size for p in root.iterdir()), report["bytes"])
        manifest = json.loads((root / "timeline.json").read_bytes())
        self.assertEqual(manifest["delaysMs"], [40, 220, 100, 40])
        self.assertTrue(manifest["once"])
        for i, (image, _) in enumerate(native, 1):
            with Image.open(root / f"frame-{i:04d}.png") as frame:
                self.assertEqual(frame.tobytes(), image.tobytes())
        board = animate(dict(req, format="sheet", sheetCols=3, out=str(self.dir / "board.png")))
        self.assertEqual((board["sheetCols"], board["sheetRows"]), (3, 2))
        with Image.open(board["path"]) as im:
            self.assertEqual(im.size, (192, 80))
            self.assertEqual(im.crop((0, 40, 64, 80)).tobytes(), native[-1][0].tobytes())
            self.assertEqual(im.getpixel((170, 63))[3], 0)
        apng = animate(dict(req, format="apng", out=str(self.dir / "a.png"), frames="1,1,3,4"))
        frames, _ = read_frames(apng["path"])
        self.assertEqual(len(frames), 4)
        self.assertEqual(frames[1][0].tobytes(), native[0][0].tobytes())

    def test_motion_and_contact_preview(self):
        files = []
        for i, color in enumerate(["red", "red", "red", "blue", None, "blue", "blue"]):
            name = self.dir / f"motion-{i}.png"
            Image.new("RGBA", (40, 20), color).save(name)
            files.append(str(name))
        report = animate({"out": self.req["out"], "inputs": files, "preview": 192})
        self.assertEqual(report["motion"]["duplicates"], [2, 3, 7])
        self.assertEqual(report["motion"]["missing"], [5])
        self.assertIn(4, report["motion"]["jumps"])
        self.assertTrue(report["motion"]["loopSeam"])
        with Image.open(io.BytesIO(base64.b64decode(report["preview"]))) as image:
            self.assertEqual(image.size, (192, 192))

    def test_stabilize_only_when_multiple_textured_margins_agree(self):
        canvas = Image.frombytes("L", (128, 128), random.Random(1).randbytes(128 * 128)).convert("RGBA")
        files = []
        for i, (dx, dy) in enumerate(((0, 0), (2, -1), (-4, 3))):
            file = self.dir / f"shift-{i}.png"
            ImageChops.offset(canvas, dx, dy).save(file)
            files.append(str(file))
        result = animate({"inputs": files, "out": str(self.dir / "aligned.webp"), "stabilize": True})
        self.assertEqual(result["stabilizedFrames"], 2)
        frames, _ = read_frames(result["path"])
        self.assertTrue(all(f.tobytes() == canvas.tobytes() for f, _ in frames))
        still = animate(dict(self.native_sample(), stabilize=True))
        self.assertEqual(still["stabilizedFrames"], 0)

    def test_invalid_retime_and_no_implicit_ffmpeg(self):
        req = self.native_sample()
        for opts in [
            {"loop": 0, "once": True},
            {"playback": "bad"},
            {"speed": False},
            {"speed": 0.01},
            {"speed": 11},
            {"preserveDuration": "true"},
            {"maxBytes": 0},
            {"format": "mp4"},
            {"stabilize": "true"},
            {"centerAlpha": "true"},
            {"out": str(self.dir / "movie.webm")},
            {"out": str(self.dir / "movie.mp4"), "ffmpegPath": "ffmpeg"},
        ]:
            with self.subTest(opts=opts), self.assertRaises(Invalid):
                animate(dict(req, **opts))

    @unittest.skipUnless(os.environ.get("GPT_IMAGE_TEST_FFMPEG"), "optional configured FFmpeg")
    def test_local_video_echoes_variable_timing_and_webm_alpha(self):
        exe = os.environ["GPT_IMAGE_TEST_FFMPEG"]
        req = self.native_sample()
        for fmt in ("mp4", "webm"):
            out = self.dir / f"output.{fmt}"
            request = dict(req, out=str(out), ffmpegPath=exe)
            result = animate(request)
            self.assertEqual((result["durationMs"], result["frames"]), (400, 4))
            self.assertTrue(result["once"])
            self.assertEqual(result["bytes"], out.stat().st_size)
            if fmt == "webm":
                alpha = subprocess.run(
                    [
                        exe,
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-nostdin",
                        "-protocol_whitelist",
                        "file,pipe",
                        "-c:v",
                        "libvpx-vp9",
                        "-i",
                        str(out),
                        "-vf",
                        "alphaextract",
                        "-frames:v",
                        "1",
                        "-pix_fmt",
                        "gray",
                        "-f",
                        "rawvideo",
                        "pipe:1",
                    ],
                    capture_output=True,
                    check=True,
                    timeout=20,
                ).stdout
                self.assertLess(min(alpha), 16)
                self.assertGreater(max(alpha), 235)

    def test_sixty_distinct_frames_and_exact_clock(self):
        for fmt, pattern in [("gif", [20, 10, 20]), ("webp", [17, 16, 17])]:
            out = self.dir / f"动画.{fmt}"
            receipt = animate(dict(self.req, out=str(out), loop=2))
            frames, loop = read_frames(out)
            self.assertEqual(loop, 2 if fmt == "gif" else 3)
            self.assertEqual([ms for _, ms in frames], pattern * 20)
            self.assertEqual([im.getpixel((5, 5))[1] for im, _ in frames], list(range(60)))
            self.assertTrue(all(im.getpixel((0, 0))[3] == 0 for im, _ in frames))
            self.assertEqual(receipt["frames"], 60)
            self.assertEqual(receipt["sourceFrames"], 60)
            self.assertEqual(receipt["interpolatedFrames"], 0)
            self.assertEqual(receipt["durationMs"], 1000)
            self.assertEqual(receipt["bytes"], out.stat().st_size)
            self.assertEqual(receipt["fps"], 60)
            self.assertEqual(bool(receipt["warnings"]), fmt == "gif")

    def test_cli_utf8_and_sanitized_failure(self):
        result = run_cli(json.dumps(self.req, ensure_ascii=False).encode())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["path"], self.req["out"])
        for invalid in (b'{"unknown":"private-value"}', b"{" * 1024, b" " * 1048577):
            failed = run_cli(invalid)
            self.assertNotEqual(failed.returncode, 0)
            self.assertEqual(failed.stdout, b"")
            self.assertNotIn(b"private-value", failed.stderr)
            self.assertNotIn(b"Traceback", failed.stderr)

    def test_order_collision_and_duration_preserve_duplicate_frames(self):
        for fmt in ("webp", "gif"):
            req = dict(
                self.req,
                frames="3,3,1 - 2,1",
                frame_ms="33,33,34,90,120",
                fps=None,
                out=str(self.dir / f"loop.{fmt}"),
            )
            first = animate(req)
            orig = Path(first["path"]).read_bytes()
            second = animate(req)
            self.assertEqual(Path(second["path"]).name, f"loop-v2.{fmt}")
            self.assertTrue(second["versioned"])
            self.assertEqual(orig, Path(first["path"]).read_bytes())
            frames, _ = read_frames(first["path"])
            self.assertEqual([im.getpixel((5, 5))[1] for im, _ in frames], [2, 2, 0, 1, 0])
            expected = [30, 40, 30, 90, 120] if fmt == "gif" else [33, 33, 34, 90, 120]
            self.assertEqual([ms for _, ms in frames], expected)

    def test_fractional_grid_rounding_inset_and_scale(self):
        Image.new("RGB", (23, 11), "blue").save(self.sheet)
        receipt = animate(dict(self.req, cols=2, rows=1, inset=2, width=28))
        self.assertEqual((receipt["width"], receipt["height"]), (28, 28))

    def test_static_sequence_compares_oriented_sources_before_scaling_and_inset(self):
        first = self.dir / "first.png"
        second = self.dir / "rotated.png"
        Image.new("RGBA", (128, 96), "red").save(first)
        orientation = Image.Exif()
        orientation[274] = 6
        Image.new("RGBA", (96, 128), "blue").save(second, exif=orientation)
        req = {"inputs": [str(first), str(second)], "out": str(self.dir / "scaled.webp")}
        for opts, expected in [
            ({"width": 64}, (64, 48)),
            ({"inset": 2}, (124, 92)),
            ({"width": 180, "inset": 4}, (180, 132)),
        ]:
            with self.subTest(opts=opts):
                result = animate(dict(req, **opts))
                frames, _ = read_frames(result["path"])
                self.assertEqual([im.size for im, _ in frames], [expected] * 2)
                self.assertEqual([im.getpixel((1, 1))[:3] for im, _ in frames], [(255, 0, 0), (0, 0, 255)])
        # A mismatched file cannot pass just because its size matches the target.
        Image.new("RGBA", (64, 48), "blue").save(second)
        with self.assertRaisesRegex(Invalid, "matching dimensions"):
            animate(dict(req, width=64))

    @unittest.skipUnless(find_spec("cv2") and find_spec("numpy"), "optional optical flow dependencies")
    def test_resize_static_sequence_before_interpolation(self):
        first = self.dir / "a.png"
        second = self.dir / "b.png"
        for file, left in ((first, 16), (second, 56)):
            src = Image.new("RGBA", (128, 96))
            ImageDraw.Draw(src).rectangle((left, 20, left + 21, 45), fill="red")
            src.save(file)
        req = {
            "inputs": [str(first), str(second)],
            "width": 64,
            "fps": 60,
            "interpolate": 6,
            "out": str(self.dir / "flow.webp"),
        }
        receipt = animate(req)
        self.assertEqual((receipt["frames"], receipt["interpolatedFrames"]), (12, 10))
        frames, _ = read_frames(receipt["path"])
        self.assertTrue(all(im.size == (64, 48) for im, _ in frames))
        self.assertEqual(sum(dt for _, dt in frames), 200)
        self.assertGreater(frames[0][0].getpixel((11, 15))[3], 230)
        self.assertGreater(frames[6][0].getpixel((31, 15))[3], 230)

    def test_export_full_sheet_and_read_back_padded_grid(self):
        strip = Image.new("RGB", (480, 2))
        for i in range(240):
            strip.paste((i, 100, 20), (2 * i, 0, 2 * i + 2, 2))
        strip.save(self.sheet)
        request = {
            "sheet": str(self.sheet),
            "cols": 240,
            "rows": 1,
            "out": str(self.dir / "sprites.png"),
            "format": "sheet",
        }
        for opts, cols, rows in [({}, 16, 15), ({"sheetCols": 13}, 13, 19)]:
            with self.subTest(cols=cols):
                grid = animate(dict(request, **opts))
                self.assertEqual((grid["sheetCols"], grid["sheetRows"]), (cols, rows))
                req = {"sheet": grid["path"], "cols": cols, "rows": rows, "out": str(self.dir / "read.apng")}
                if rows * cols > 240:
                    with self.assertRaisesRegex(Invalid, "select 2..240 frames"):
                        animate(req)
                    req["frames"] = "001 - 239, 240"
                frames, _ = read_frames(animate(req)["path"])
                self.assertEqual([im.getpixel((0, 0))[0] for im, _ in frames], list(range(240)))

    def test_default_sheet_columns_adapt_to_edge_limits_but_explicit_columns_are_strict(self):
        for dimensions, expected in [((2048, 2), (7, 15)), ((2, 2048), (15, 7))]:
            with self.subTest(size=dimensions):
                Image.new("RGB", dimensions, "red").save(self.sheet)
                req = {
                    "inputs": [str(self.sheet)] * 100,
                    "out": str(self.dir / "wide.png"),
                    "format": "sheet",
                }
                with self.assertRaisesRegex(Invalid, "sheet dimensions exceed limits"):
                    animate(dict(req, sheetCols=10))
                report = animate(req)
                self.assertEqual((report["sheetCols"], report["sheetRows"]), expected)
                self.assertLessEqual(max(report["sheetWidth"], report["sheetHeight"]), 16383)

    def test_padded_sheet_cell_and_delay_selectors(self):
        im = Image.new("RGB", (32, 32), "red")
        im.putpixel((31, 31), (0, 255, 0))
        im.save(self.sheet)
        req = {
            "sheet": str(self.sheet),
            "cols": 16,
            "rows": 16,
            "frames": "0001 - 0002， 0256",
            "frame_ms": "000100， 000050, 000030",
            "out": str(self.dir / "padding.apng"),
        }
        frames, _ = read_frames(animate(req)["path"])
        self.assertEqual([delay for _, delay in frames], [100, 50, 30])
        self.assertEqual(frames[-1][0].getpixel((1, 1))[:3], (0, 255, 0))

    def test_center_alpha_includes_faint_edges_and_keeps_blank_frames(self):
        inputs = []
        for i, pos in enumerate([(0, 1), (18, 10), None]):
            image = Image.new("RGBA", (24, 16))
            if pos:
                x, y = pos
                image.paste((15, 75, 180, 245), (x, y, x + 5, y + 4))
                image.putpixel((x + 5, y + 4), (180, 50, 90, 1))
            file = self.dir / f"pose-{i}.png"
            image.save(file)
            inputs.append(str(file))
        req = {
            "inputs": inputs,
            "out": str(self.dir / "align.apng"),
            "centerAlpha": True,
            "stabilize": True,
        }
        receipt = animate(req)
        frames, _ = read_frames(receipt["path"])
        self.assertEqual(receipt["stabilizedFrames"], 0)
        self.assertEqual(frames[0][0].tobytes(), frames[1][0].tobytes())
        self.assertEqual(frames[0][0].getbbox(), (9, 5, 15, 10))
        self.assertEqual(frames[0][0].getpixel((14, 9)), (180, 50, 90, 1))
        self.assertIsNone(frames[-1][0].getbbox())

    def test_center_alpha_after_keying_and_for_native_gif_sources(self):
        key_frame = Image.new("RGB", (64, 32), "#00b140")
        key_frame.paste("yellow", (0, 1, 8, 9))
        key_frame.paste("yellow", (43, 5, 51, 13))
        key_frame.save(self.sheet)
        keyed = animate(dict(self.req, cols=2, rows=1, centerAlpha=True, width=16))
        frames, _ = read_frames(keyed["path"])
        self.assertEqual([frame.getbbox() for frame, _ in frames], [(6, 6, 10, 10)] * 2)
        native = animate(dict(self.native_sample(), centerAlpha=True))
        frames, _ = read_frames(native["path"])
        self.assertEqual([frame.getbbox() for frame, _ in frames], [(27, 13, 37, 26)] * 4)

    def test_input_files_alpha_threshold_and_manhattan_distance(self):
        names = []
        for n in range(2):
            src = Image.new("RGBA", (5, 2), (255, 255, 255, 255))
            for i, color in enumerate(
                [
                    (0, 0, 255, 255),
                    (0, 1, 255, 255),
                    (255, 255, 255, 127),
                    (255, 255, 255, 128),
                    (255, 255, 255, 0),
                ]
            ):
                src.putpixel((i, n), color)
            file = self.dir / f"sample-{n}.png"
            src.save(file)
            names.append(str(file))
        for fmt, expected in [("gif", [0, 255, 0, 255, 0]), ("webp", [0, 255, 127, 128, 0])]:
            out = str(self.dir / f"alpha.{fmt}")
            result = animate({"inputs": names, "out": out, "key": "#000000", "tolerance": 255})
            self.assertEqual(result["durationMs"], 200)
            frames, _ = read_frames(out)
            for n, (image, _) in enumerate(frames):
                self.assertEqual([image.getpixel((i, n))[3] for i in range(5)], expected)
                self.assertEqual(image.getpixel((0, 1 - n))[3], 255)

    def test_gif_source_uses_composited_frames_timing_loop_and_no_overwrite(self):
        target = self.dir / "original.gif"
        sequence = []
        for j in range(3):
            image = Image.new("RGBA", (12, 12))
            ImageDraw.Draw(image).rectangle((4 * j, 2, 4 * j + 2, 5), fill="white")
            sequence.append(image)
        sequence[0].save(
            target,
            save_all=True,
            append_images=sequence[1:],
            loop=3,
            disposal=[1, 3, 2],
            duration=[180, 240, 320],
            optimize=False,
        )
        original = target.read_bytes()
        original_frames, _ = read_frames(target)
        out = animate({"sourceGif": str(target), "out": str(target), "frames": "3,1,2"})
        self.assertTrue(out["versioned"])
        self.assertEqual(target.read_bytes(), original)
        new_frames, loop = read_frames(out["path"])
        self.assertEqual(loop, 3)
        self.assertEqual([d for _, d in new_frames], [320, 180, 240])
        for new, old_index in zip(new_frames, [2, 0, 1]):
            self.assertEqual(
                new[0].getchannel("A").tobytes(), original_frames[old_index][0].getchannel("A").tobytes()
            )

    def test_parallel_publication_preserves_all_files(self):
        req = dict(self.req, frames="1,2")
        with ThreadPoolExecutor(max_workers=4) as pool:
            outputs = list(pool.map(animate, [req] * 12))
        self.assertEqual(len({out["path"] for out in outputs}), 12)
        self.assertTrue(all(len(read_frames(out["path"])[0]) == 2 for out in outputs))
        self.assertFalse(list(self.dir.glob(".gpt-image-*")))

    def test_reject_invalid_options_without_partial_output(self):
        for invalid in [
            {"sheet": None},
            {"inputs": [str(self.sheet)] * 2},
            {"cols": True},
            {"rows": 241},
            {"cols": 17, "rows": 16, "frames": "1,2"},
            {"inset": 6},
            {"frames": "1"},
            {"frames": "1,3-2"},
            {"frames": "1-240"},
            {"frames": "1-60,1-60,1-60,1-60,1"},
            {"frames": "0-1"},
            {"key": "red"},
            {"key": "#ffffff", "tolerance": 256},
            {"fps": 0},
            {"fps": 61},
            {"frame_ms": "110"},
            {"fps": None, "frame_ms": "10,20"},
            {"fps": None, "frame_ms": "1001"},
            {"width": 2048},
            {"loop": 65535},
            {"unknown": 3},
            {"sheet": "relative.png"},
            {"out": "bad.gif"},
            {"interpolate": 2, "fps": None},
            {"interpolate": 8},
            {"interpolate": 1},
            {"frames": "1-2", "width": 1500, "interpolate": 3},
        ]:
            with self.subTest(invalid=invalid), self.assertRaises(Invalid):
                animate(dict(self.req, **invalid))
        self.assertFalse(Path(self.req["out"]).exists())
        self.assertFalse(list(self.dir.glob(".gpt-image-*")))

    def test_reject_malformed_static_and_mismatched_inputs(self):
        other = self.dir / "other.png"
        Image.new("RGB", (8, 9), "red").save(other)
        args = {"inputs": [str(self.sheet), str(other)], "out": self.req["out"]}
        with self.assertRaises(Invalid):
            animate(args)
        other.write_bytes(self.sheet.read_bytes()[:30])
        with self.assertRaises((ValueError, OSError, SyntaxError)):
            animate(args)
        self.assertFalse(list(self.dir.glob(".gpt-image-*")))
        self.assertFalse(Path(args["out"]).exists())

    def test_invalid_gif_source(self):
        file = self.dir / "bad.gif"
        Image.new("RGB", (4, 4)).save(file, duration=100)
        req = {"sourceGif": str(file), "out": self.req["out"]}
        with self.assertRaises(Invalid):
            animate(req)
        file.write_bytes(file.read_bytes()[:-1])
        with self.assertRaises(Invalid):
            animate(req)

    def test_no_flow_imports_for_normal_use(self):
        with patch.dict(sys.modules, {"cv2": None, "numpy": None}):
            receipt = animate(dict(self.req, frames="1,2"))
            self.assertEqual(receipt["interpolatedFrames"], 0)
            with self.assertRaisesRegex(Invalid, "requirements-flow"):
                animate(dict(self.req, frames="1,2", interpolate=2))

    @unittest.skipUnless(find_spec("cv2") and find_spec("numpy"), "optional optical flow dependencies")
    def test_motion_estimation_on_a_native_gif_preserves_original_positions_and_alpha(self):
        sheet = Image.new("RGBA", (10 * 64, 64))
        draw = ImageDraw.Draw(sheet)
        for i in range(10):
            x = i * 64 + 8 + 3 * i
            draw.ellipse((x, 20, x + 12, 32), fill=(220, 0, 0, 255))
        sheet.save(self.sheet)
        source = animate(dict(self.req, rows=1, fps=10, key=None))
        native, _ = read_frames(source["path"])
        for fmt in ("webp", "gif"):
            out = str(self.dir / f"flow.{fmt}")
            report = animate({"sourceGif": source["path"], "out": out, "fps": 60, "interpolate": 6})
            frames, _ = read_frames(out)
            self.assertEqual((report["sourceFrames"], report["interpolatedFrames"]), (10, 50))
            self.assertEqual((len(frames), report["durationMs"]), (60, 1000))
            self.assertEqual(len(report["warnings"]), 1 if fmt == "webp" else 2)
            for index, (im, _) in enumerate(native):
                self.assertEqual(im.getchannel("A").tobytes(), frames[index * 6][0].getchannel("A").tobytes())
            self.assertNotEqual(frames[0][0].tobytes(), frames[3][0].tobytes())
            self.assertTrue(all(im.getpixel((0, 0))[3] == 0 for im, _ in frames))

    @unittest.skipUnless(find_spec("cv2") and find_spec("numpy"), "optional optical flow dependencies")
    def test_large_translation_preserves_silhouette_without_ghosts(self):
        import numpy as np

        # A notched disk covers about 4.8% of the canvas. Endpoints are
        # disjoint, so a blend or a small-displacement flow leaves two ghosts.
        cases = [
            ("solid", (30, 40, 55, 255), (225, 160, 25, 255)),
            ("translucent", (0, 0, 0, 0), (192, 67, 91, 128)),
            # Both colors have a rounded BT.601 luma of 128.
            ("same-luma", (128, 128, 128, 255), (230, 90, 58, 255)),
        ]
        for label, background, subject in cases:
            with self.subTest(case=label):

                def pose(step, bg=background, fg=subject):
                    x, y = 20 + 16 * step, 28 + 5 * step
                    frame = Image.new("RGBA", (160, 120), bg)
                    draw = ImageDraw.Draw(frame)
                    draw.ellipse((x, y, x + 34, y + 34), fill=fg)
                    draw.rectangle((x + 24, y + 12, x + 34, y + 16), fill=bg)
                    return frame

                paths = []
                for index in (0, 4):
                    file = self.dir / f"{label}-{index}.png"
                    pose(index).save(file)
                    paths.append(str(file))
                report = animate(
                    {
                        "inputs": paths,
                        "out": str(self.dir / f"{label}.webp"),
                        "interpolate": 4,
                        "fps": 24,
                    }
                )
                frames, _ = read_frames(report["path"])
                self.assertEqual(len(frames), 8)
                for index, step in enumerate((0, 1, 2, 3, 4, 3, 2, 1)):
                    with self.subTest(frame=index):
                        actual = np.asarray(frames[index][0]).astype(np.int16)
                        target = np.asarray(pose(step)).astype(np.int16)
                        if index in (0, 4):
                            np.testing.assert_array_equal(actual, target)
                            continue
                        channel = 3 if label == "translucent" else 0
                        expected = target[..., channel] != background[channel]
                        delta = np.abs(actual[..., channel] - background[channel])
                        visible = delta > 20
                        # Area alone misses double exposures and deformed
                        # objects. Verify shape, centroid and flat interior.
                        overlap = np.count_nonzero(visible & expected) / np.count_nonzero(visible | expected)
                        self.assertGreater(overlap, 0.94, "missing, ghosted or deformed silhouette")
                        center = np.argwhere(visible).mean(axis=0)
                        np.testing.assert_allclose(center, np.argwhere(expected).mean(axis=0), atol=0.8)
                        self.assertLess(np.abs(actual[expected] - target[expected]).mean(), 5)
                        # No visible fragments outside a two-pixel allowance.
                        yy, xx = np.indices(expected.shape)
                        x, y = 20 + 16 * step, 28 + 5 * step
                        outside = (xx < x - 2) | (xx > x + 36) | (yy < y - 2) | (yy > y + 36)
                        self.assertLessEqual(delta[outside].max(), 5)

    @unittest.skipUnless(find_spec("cv2") and find_spec("numpy"), "optional optical flow dependencies")
    def test_single_subject_against_textured_stationary_background(self):
        import numpy as np

        # Vary the background right to the border to exercise temporal estimation.
        bg = Image.new("RGBA", (160, 128), (70, 114, 199, 255))
        ImageDraw.Draw(bg).rectangle((70, 0, 89, 127), fill=(66, 122, 190, 255))
        poses = [(30, 40), (70, 28), (117, 37), (132, 80), (88, 96), (31, 83)]
        sources = []
        for i, (x, y) in enumerate(poses):
            layer = bg.copy()
            ImageDraw.Draw(layer).polygon(
                [(x - 14, y - 6), (x + 14, y), (x - 12, y + 7)], fill=(240, 118, 24, 255)
            )
            name = self.dir / f"sample-{i}.png"
            layer.save(name)
            sources.append(str(name))
        report = animate({"inputs": sources, "out": str(self.dir / "move.webp"), "fps": 60, "interpolate": 4})
        frames, _ = read_frames(report["path"])
        self.assertEqual(len(frames), 24)
        for i, (im, _) in enumerate(frames):
            mask = np.asarray(im)[..., 0] > 150
            y, x = np.nonzero(mask)
            self.assertGreater(len(x), 140)
            a, b = poses[i // 4], poses[(i // 4 + 1) % len(poses)]
            t = (i % 4) / 4
            self.assertAlmostEqual(x.mean(), a[0] * (1 - t) + b[0] * t - 4, delta=1.5)
            self.assertAlmostEqual(y.mean(), a[1] * (1 - t) + b[1] * t, delta=1.5)
            self.assertLessEqual(int(np.ptp(x)), 31)

    @unittest.skipUnless(find_spec("cv2") and find_spec("numpy"), "optional optical flow dependencies")
    def test_motion_estimation_on_flat_identical_frames_is_stable(self):
        # A constant field has no edges or usable correspondences.
        frame = Image.new("RGBA", (96, 64), (67, 92, 128, 160))
        frame.save(self.sheet)
        report = animate(
            {
                "inputs": [str(self.sheet)] * 2,
                "out": str(self.dir / "still.webp"),
                "fps": 60,
                "interpolate": 3,
            }
        )
        frames, _ = read_frames(report["path"])
        self.assertEqual(len(frames), 6)
        for actual, _ in frames:
            self.assertEqual(actual.tobytes(), frame.tobytes())


if __name__ == "__main__":
    unittest.main()
