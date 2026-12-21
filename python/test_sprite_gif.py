"""Offline, generated fixtures only. Execute with python -I -B python/test_sprite_gif.py."""

import json
import runpy
import subprocess
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from PIL import Image, ImageDraw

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
        return result, image.info["loop"]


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
            {"rows": 13},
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
