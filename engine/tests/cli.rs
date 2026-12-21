use std::{
    collections::HashSet,
    fs,
    io::Write,
    path::Path,
    process::{Command, Output, Stdio},
    sync::{Arc, Barrier},
    thread,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use image::GenericImageView;
use serde_json::Value;
use tempfile::tempdir;

const CLI: &str = env!("CARGO_BIN_EXE_gpt-image");

fn run(dir: &Path, args: &[&str], data: &[u8]) -> Output {
    let mut child = Command::new(CLI)
        .current_dir(dir)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if !data.is_empty() {
        child.stdin.take().unwrap().write_all(data).unwrap();
    }
    child.wait_with_output().unwrap()
}

fn success(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stderr.is_empty());
    let raw = String::from_utf8(output.stdout).unwrap();
    assert_eq!(raw.lines().count(), 1);
    serde_json::from_str(&raw).unwrap()
}

fn failure(output: Output) {
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    let error = String::from_utf8(output.stderr).unwrap();
    assert!(!error.trim().is_empty());
    assert!(!error.contains("panicked"), "{error}");
}

fn fixture(w: u32, h: u32, rgba: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, w, h);
        encoder.set_color(png::ColorType::Rgba);
        encoder
            .add_text_chunk("Comment".into(), "remove-this-metadata".into())
            .unwrap();
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(rgba).unwrap();
    }
    bytes
}

fn solid(w: u32, h: u32, rgba: [u8; 4]) -> Vec<u8> {
    fixture(w, h, &rgba.repeat((w * h) as usize))
}

#[test]
fn save_reports_true_transparency_and_exact_bytes_with_bounded_preview() {
    let dir = tempdir().unwrap();
    let png = solid(64, 32, [23, 59, 2, 128]);
    let args = ["save", "--out", "中文 子目录/图片.png", "--preview", "16"];
    let report = success(run(dir.path(), &args, &png));
    let path = dir.path().join("中文 子目录").join("图片.png");
    let reported = Path::new(report["path"].as_str().unwrap());
    assert!(reported.is_absolute());
    assert_eq!(
        reported.canonicalize().unwrap(),
        path.canonicalize().unwrap()
    );
    assert_eq!(fs::read(path).unwrap(), png);
    assert_eq!(report["format"], "png");
    assert_eq!(report["width"], 64);
    assert_eq!(report["height"], 32);
    assert_eq!(report["bytes"], png.len());
    assert_eq!(report["versioned"], false);
    assert_eq!(report["alpha"], true);
    assert_eq!(report["transparent"], true);
    let preview = STANDARD
        .decode(report["preview"].as_str().unwrap())
        .unwrap();
    let image = image::load_from_memory_with_format(&preview, image::ImageFormat::Png).unwrap();
    assert_eq!(image.dimensions(), (16, 8));

    let report = success(run(
        dir.path(),
        &["inspect", "--input", "-", "--preview", "0"],
        &solid(1, 1, [0, 0, 0, 255]),
    ));
    assert_eq!(report["path"], "-");
    assert_eq!(report["alpha"], true);
    assert_eq!(report["transparent"], false);
    assert!(report.get("preview").is_none());
}

#[test]
fn fully_decodes_png_before_publishing_or_creating_directories() {
    let dir = tempdir().unwrap();
    let png = solid(4, 3, [8, 7, 6, 5]);
    let mut invalid = vec![
        vec![],
        b"bad".to_vec(),
        vec![42; 25],
        png[..24].to_vec(),
        png[..png.len() - 12].to_vec(),
    ];
    for sig in [b"IHDR", b"tEXt", b"IDAT", b"IEND"] {
        let mut corrupted = png.clone();
        let index = corrupted.windows(4).position(|s| s == sig).unwrap();
        let len = u32::from_be_bytes(corrupted[index - 4..index].try_into().unwrap()) as usize;
        corrupted[index + 4 + len] ^= 1;
        invalid.push(corrupted);
    }
    let mut trailing = png.clone();
    trailing.push(0);
    invalid.push(trailing);
    for bytes in invalid {
        failure(run(
            dir.path(),
            &["save", "--out", "nested/bad.png"],
            &bytes,
        ));
        assert!(!dir.path().join("nested").exists());
    }
}

#[test]
fn refuses_static_conversion_of_animations_and_excessive_input_size() {
    let dir = tempdir().unwrap();
    let mut apng = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut apng, 1, 1);
        enc.set_animated(1, 0).unwrap();
        enc.write_header().unwrap().write_image_data(&[0]).unwrap();
    }
    failure(run(dir.path(), &["inspect", "--input", "-"], &apng));
    for (w, h) in [(16_384, 1), (4097, 4096)] {
        let mut bytes = Vec::new();
        let _ = png::Encoder::new(&mut bytes, w, h).write_header().unwrap();
        let output = run(dir.path(), &["save", "--out", "too-big.png"], &bytes);
        assert!(String::from_utf8_lossy(&output.stderr).contains("total pixels"));
        failure(output);
    }
    fs::File::create(dir.path().join("over.png"))
        .unwrap()
        .set_len(32 * 1024 * 1024 + 1)
        .unwrap();
    failure(run(dir.path(), &["inspect", "--input", "over.png"], &[]));
    assert!(!dir.path().join("too-big.png").exists());
}

#[test]
fn indexed_transparency_and_full_precision_alpha_survive_inspection() {
    let dir = tempdir().unwrap();
    for indexed in [false, true] {
        let mut bytes = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut bytes, 1, 1);
            if indexed {
                enc.set_color(png::ColorType::Indexed);
                enc.set_palette(vec![80, 90, 100]);
                enc.set_trns(vec![0]);
                enc.write_header().unwrap().write_image_data(&[0]).unwrap();
            } else {
                enc.set_color(png::ColorType::GrayscaleAlpha);
                enc.set_depth(png::BitDepth::Sixteen);
                enc.write_header()
                    .unwrap()
                    .write_image_data(&[128, 0, 255, 254])
                    .unwrap();
            }
        }
        let report = success(run(dir.path(), &["save", "--out", "test.png"], &bytes));
        assert_eq!(report["transparent"], true);
        assert_eq!(report["alpha"], true);
        assert_eq!(fs::read(report["path"].as_str().unwrap()).unwrap(), bytes);
    }
}

#[test]
fn concurrent_processes_keep_every_version_intact() {
    const WRITERS: usize = 16;
    let dir = tempdir().unwrap();
    let barrier = Arc::new(Barrier::new(WRITERS));
    let workers: Vec<_> = (0..WRITERS)
        .map(|i| {
            let dir = dir.path().to_owned();
            let gate = Arc::clone(&barrier);
            thread::spawn(move || {
                let bytes = solid(32, 32, [i as u8, 100, 170, 255]);
                gate.wait();
                let report = success(run(
                    &dir,
                    &["save", "--out", "subdir/example.final.png"],
                    &bytes,
                ));
                (report, bytes)
            })
        })
        .collect();
    let mut paths = HashSet::new();
    for worker in workers {
        let (report, bytes) = worker.join().unwrap();
        let path = Path::new(report["path"].as_str().unwrap());
        assert_eq!(fs::read(path).unwrap(), bytes);
        let name = path.file_name().unwrap().to_str().unwrap();
        assert_eq!(report["versioned"], name != "example.final.png");
        assert!(paths.insert(name.to_owned()));
    }
    assert!(paths.contains("example.final.png"));
    for n in 2..=WRITERS {
        assert!(paths.contains(&format!("example.final-v{n}.png")));
    }
    assert_eq!(
        fs::read_dir(dir.path().join("subdir")).unwrap().count(),
        WRITERS
    );
}

#[test]
fn convert_centers_content_and_strips_metadata() {
    let dir = tempdir().unwrap();
    let png = fixture(3, 1, &[255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255]);
    let base = [
        "convert",
        "--input",
        "-",
        "--out",
        "result.png",
        "--size",
        "3x3",
        "--fit",
    ];
    for mode in ["contain", "stretch", "cover"] {
        let mut args = base.to_vec();
        args.push(mode);
        let report = success(run(dir.path(), &args, &png));
        let bytes = fs::read(report["path"].as_str().unwrap()).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("remove-this-metadata"));
        assert_eq!(report["transparent"], mode == "contain");
        let pixels = image::load_from_memory(&bytes).unwrap().into_rgba8();
        assert_eq!(pixels.dimensions(), (3, 3));
        assert_eq!(pixels[(1, 1)].0, [0, 255, 0, 255]);
        match mode {
            "contain" => assert_eq!(pixels[(0, 0)][3], 0),
            "stretch" => assert_eq!(pixels[(0, 0)].0, [255, 0, 0, 255]),
            "cover" => assert!(pixels[(0, 0)][1] > pixels[(0, 0)][2]),
            _ => unreachable!(),
        }
    }
}

#[test]
fn convert_jpeg_webp_png_detects_by_bytes_flattens_and_reads_back() {
    let dir = tempdir().unwrap();
    let src = solid(4, 5, [255, 0, 0, 0]);
    for (filename, format) in [
        ("photo.JPG", "jpeg"),
        ("photo.webp", "webp"),
        ("photo.png", "png"),
    ] {
        let report = success(run(
            dir.path(),
            &[
                "convert",
                "--input",
                "-",
                "--out",
                filename,
                "--format",
                format,
                "--quality",
                "90",
                "--size",
                "20x30",
                "--preview",
                "32",
            ],
            &src,
        ));
        assert_eq!(report["width"], 20);
        assert_eq!(report["height"], 30);
        assert_eq!(report["format"], format);
        assert_eq!(report["alpha"], format != "jpeg");
        assert_eq!(report["transparent"], format != "jpeg");
        let actual = fs::read(dir.path().join(filename)).unwrap();
        let inspected = success(run(dir.path(), &["inspect", "--input", "-"], &actual));
        assert_eq!(inspected["format"], format);
        assert_eq!(inspected["bytes"], actual.len());
        let preview = STANDARD
            .decode(report["preview"].as_str().unwrap())
            .unwrap();
        let pixels = image::load_from_memory(&preview).unwrap().into_rgba8();
        assert_eq!(pixels.dimensions(), (20, 30));
        if format == "jpeg" {
            assert!(pixels[(0, 0)].0.iter().all(|c| *c >= 250));
        }
    }
    let report = success(run(
        dir.path(),
        &[
            "convert",
            "--input",
            "-",
            "--out",
            "bg.png",
            "--background",
            "#011beF",
        ],
        &src,
    ));
    assert_eq!(report["transparent"], false);
    let flat = image::open(dir.path().join("bg.png")).unwrap().into_rgba8();
    assert_eq!(flat[(0, 0)].0, [1, 27, 239, 255]);
}

#[test]
fn enforces_budget_without_dimension_changes_or_unwanted_files() {
    let dir = tempdir().unwrap();
    let rgba: Vec<_> = (0..128 * 128)
        .flat_map(|n| [(n * 79) as u8, (n * 41) as u8, (n / 13) as u8, 255])
        .collect();
    let png = fixture(128, 128, &rgba);
    for ext in ["jpg", "webp"] {
        let output = format!("small.{ext}");
        let args = [
            "convert",
            "--input",
            "-",
            "--out",
            &output,
            "--quality",
            "100",
        ];
        let full = success(run(dir.path(), &args, &png));
        let budget = full["bytes"].as_u64().unwrap() * 7 / 8;
        let budget_text = budget.to_string();
        let mut limited = args.to_vec();
        limited.extend(["--max-bytes", &budget_text]);
        let report = success(run(dir.path(), &limited, &png));
        assert!(report["bytes"].as_u64().unwrap() <= budget);
        assert_eq!(report["width"], 128);
        assert_eq!(report["height"], 128);
    }
    for filename in ["impossible.png", "impossible.jpg", "impossible.webp"] {
        failure(run(
            dir.path(),
            &[
                "convert",
                "--input",
                "-",
                "--out",
                filename,
                "--max-bytes",
                "1",
            ],
            &png,
        ));
        assert!(!dir.path().join(filename).exists());
    }
}

#[test]
fn batch_repeated_names_are_versioned_and_do_not_touch_sources() {
    let dir = tempdir().unwrap();
    let png = solid(2, 2, [1, 2, 3, 4]);
    fs::write(dir.path().join("input.png"), &png).unwrap();
    let output = run(
        dir.path(),
        &[
            "batch",
            "--input",
            "input.png",
            "--input",
            "input.png",
            "--format",
            "webp",
            "--out-dir",
            "nested",
            "--preset",
            "avatar",
        ],
        &[],
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reports: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(reports.len(), 2);
    assert_eq!(reports[0]["width"], 512);
    assert_eq!(reports[1]["height"], 512);
    assert_eq!(reports[1]["versioned"], true);
    assert!(dir.path().join("nested/input-v2.webp").is_file());
    assert_eq!(fs::read(dir.path().join("input.png")).unwrap(), png);
}

#[test]
fn rejects_invalid_options_before_publishing() {
    let dir = tempdir().unwrap();
    let src = solid(1, 1, [0; 4]);
    fs::write(dir.path().join("source.png"), &src).unwrap();
    let base = ["convert", "--input", "source.png", "--out", "image.jpg"];
    for invalid in [
        &["--size", "0x1"][..],
        &["--size", "4097x4096"],
        &["--quality", "101"],
        &["--size", "20x20", "--preset", "phone"],
        &["--max-bytes", "0"],
        &["--format", "webp"],
        &["--background", "transparent"],
        &["--preview", "1025"],
        &["--background", "#zzzzzz"],
    ] {
        let mut args = base.to_vec();
        args.extend(invalid);
        failure(run(dir.path(), &args, &[]));
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn honors_exif_orientation_for_conversion_without_exporting_metadata() {
    let dir = tempdir().unwrap();
    let mut jpg = Vec::new();
    image::codecs::jpeg::JpegEncoder::new(&mut jpg)
        .encode(&[255; 3 * 8 * 4], 8, 4, image::ExtendedColorType::Rgb8)
        .unwrap();
    // Minimal EXIF APP1, TIFF tag 0x0112 = 6 (90 degrees clockwise).
    let app1 = b"\xff\xe1\x00\x22Exif\0\0II\x2a\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";
    jpg.splice(2..2, app1.iter().copied());
    let report = success(run(
        dir.path(),
        &["convert", "--input", "-", "--out", "rotated.png"],
        &jpg,
    ));
    assert_eq!(report["width"], 4);
    assert_eq!(report["height"], 8);
    let bytes = fs::read(dir.path().join("rotated.png")).unwrap();
    assert!(!bytes.windows(4).any(|s| s == b"eXIf"));
}

#[test]
fn batch_failure_does_not_replace_existing_outputs() {
    let dir = tempdir().unwrap();
    let source = solid(4, 4, [255; 4]);
    let file = dir.path().join("photo.png");
    fs::write(&file, &source).unwrap();
    let result = run(
        dir.path(),
        &[
            "batch",
            "--input",
            "photo.png",
            "--input",
            "missing.png",
            "--format",
            "png",
            "--out-dir",
            ".",
        ],
        &[],
    );
    assert!(!result.status.success());
    assert!(String::from_utf8_lossy(&result.stderr).contains("missing.png"));
    let first: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(first["versioned"], true);
    assert!(dir.path().join("photo-v2.png").is_file());
    assert_eq!(fs::read(file).unwrap(), source);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[path = "cases/animation.rs"]
mod animation;

#[path = "cases/review.rs"]
mod review;

#[test]
fn equivalent_dimension_spellings_keep_numeric_limits() {
    let dir = tempdir().unwrap();
    let input = solid(4, 2, [80, 40, 100, 255]);
    for size in ["16x8", "16X8", " 16 × 8 ", "16 x 8"] {
        let result = success(run(
            dir.path(),
            &[
                "convert",
                "--input",
                "-",
                "--size",
                size,
                "--out",
                "photo.png",
            ],
            &input,
        ));
        assert_eq!(result["width"], 16);
        assert_eq!(result["height"], 8);
    }
    for size in [" 16384 × 1 ", "0X10", "16 × 8 x 1", "1 6x8", "1×+8"] {
        failure(run(
            dir.path(),
            &[
                "convert", "--input", "-", "--size", size, "--out", "bad.png",
            ],
            &[],
        ));
    }
    assert!(!dir.path().join("bad.png").exists());
}
