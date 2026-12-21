use super::{failure, fixture, run, solid, success};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{Rgba, RgbaImage};
use serde_json::{Value, json};
use std::{
    fs,
    io::Cursor,
    path::{Path, PathBuf},
};
use tempfile::tempdir;

fn request(dir: &Path, command: &str, req: Value) -> Value {
    success(run(dir, &[command], &serde_json::to_vec(&req).unwrap()))
}

fn decode_thumb(result: &Value) -> RgbaImage {
    let bytes = STANDARD
        .decode(result["preview"].as_str().unwrap())
        .unwrap();
    image::load_from_memory_with_format(&bytes, image::ImageFormat::Png)
        .unwrap()
        .into_rgba8()
}

fn sample_files(dir: &Path) -> Vec<PathBuf> {
    [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255]]
        .into_iter()
        .enumerate()
        .map(|(i, rgb)| {
            let p = dir.join(format!("{i}.png"));
            fs::write(&p, solid(16, 8, rgb)).unwrap();
            p
        })
        .collect()
}

#[test]
fn reports_real_alpha_detects_edge_and_can_trim_or_center() {
    let temp = tempdir().unwrap();
    let mut px = RgbaImage::new(12, 10);
    for y in 1..5 {
        px[(0, y)] = Rgba([5, 25, 80, 255]);
        px[(1, y)] = Rgba([0, 255, 0, 130]);
    }
    px[(1, 1)][3] = 1;
    let png = fixture(12, 10, &px);
    let src = success(run(temp.path(), &["inspect", "--input", "-"], &png));
    let info = &src["diagnostics"];
    assert_eq!(info["blank"], false);
    assert_eq!(info["fringe"], true);
    assert_eq!(info["clippedEdges"], json!(["left"]));
    assert_eq!(info["fingerprint"].as_str().unwrap().len(), 16);
    let result = success(run(
        temp.path(),
        &["convert", "--input", "-", "--out", "trimmed.png", "--trim"],
        &png,
    ));
    assert_eq!(result["width"], 2);
    assert_eq!(result["height"], 4);
    let trimmed = image::open(temp.path().join("trimmed.png"))
        .unwrap()
        .into_rgba8();
    assert_eq!(trimmed[(1, 0)][3], 1);
    let center = success(run(
        temp.path(),
        &[
            "convert",
            "--input",
            "-",
            "--out",
            "center.png",
            "--center-alpha",
        ],
        &png,
    ));
    assert_eq!(center["width"], 12);
    assert_eq!(center["diagnostics"]["clippedEdges"], json!([]));
    let centered = image::open(temp.path().join("center.png"))
        .unwrap()
        .into_rgba8();
    assert_eq!(centered[(5, 3)].0, [5, 25, 80, 255]);
    assert_eq!(centered[(6, 3)][3], 1);
    failure(run(
        temp.path(),
        &[
            "convert",
            "--input",
            "-",
            "--out",
            "both.png",
            "--trim",
            "--center-alpha",
        ],
        &[],
    ));
    let blank = success(run(
        temp.path(),
        &["convert", "--input", "-", "--out", "blank.png", "--trim"],
        &solid(12, 10, [0; 4]),
    ));
    assert_eq!(blank["diagnostics"]["blank"], true);
    assert_eq!(blank["width"], 12);
}

#[test]
fn contact_respects_order_bounds_and_optional_output() {
    let temp = tempdir().unwrap();
    let files = sample_files(temp.path());
    let mut req = json!({"inputs":files,"cols":2,"cell":32,"preview":48});
    let sample = request(temp.path(), "contact", req.clone());
    assert_eq!(sample["path"], "-");
    assert_eq!(decode_thumb(&sample).dimensions(), (48, 48));
    assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 3);
    req["out"] = json!(temp.path().join("contact.png"));
    req["preview"] = json!(0);
    let result = request(temp.path(), "contact", req.clone());
    assert!(result.get("preview").is_none());
    let contact = image::open(temp.path().join("contact.png"))
        .unwrap()
        .into_rgba8();
    assert_eq!(contact.dimensions(), (64, 64));
    assert_eq!(contact[(16, 16)].0, [255, 0, 0, 255]);
    assert_eq!(contact[(48, 16)].0, [0, 255, 0, 255]);
    assert_eq!(contact[(16, 48)].0, [0, 0, 255, 255]);
    assert_eq!(
        request(temp.path(), "contact", req.clone())["versioned"],
        true
    );
    for invalid in [
        json!({"inputs":[]}),
        json!({"inputs":files,"preview":257}),
        json!({"inputs":files,"cols":0}),
        json!({"inputs":["relative.png"]}),
        json!({"inputs":files,"out":temp.path().join("bad.jpg")}),
        json!({"inputs":vec![&files[0];240],"cell":512,"cols":16}),
    ] {
        failure(run(
            temp.path(),
            &["contact"],
            &serde_json::to_vec(&invalid).unwrap(),
        ));
    }
}

#[test]
fn grid_handles_uneven_strips_and_excludes_divider_pixels() {
    let temp = tempdir().unwrap();
    let grid = temp.path().join("grid.png");
    let out = temp.path().join("atlas.png");
    let pixels = RgbaImage::from_fn(27, 12, |x, y| {
        if !(2..25).contains(&x) || !(2..10).contains(&y) {
            Rgba([255; 4])
        } else if x < 12 {
            Rgba([255, 0, 0, 255])
        } else if x < 14 {
            Rgba([0, 0, 0, 255])
        } else {
            Rgba([0, 0, 255, 255])
        }
    });
    fs::write(&grid, fixture(27, 12, &pixels)).unwrap();
    let detected = success(run(
        temp.path(),
        &["inspect-grid", "--input", "grid.png"],
        &[],
    ));
    assert_eq!(detected["columnSpans"], json!([[2, 10], [14, 11]]));
    assert_eq!(detected["marginTop"], 2);
    assert_eq!(detected["removedLines"], true);
    let report = request(
        temp.path(),
        "animate",
        json!({"sheet":grid,"out":out,"format":"sheet",
        "sheetCols":2,"autoGrid":true,"frames":"2,1,1"}),
    );
    assert_eq!(report["grid"], detected);
    assert_eq!(report["width"], 10);
    assert_eq!(report["sheetWidth"], 20);
    assert_eq!(report["sheetHeight"], 16);
    let atlas = image::open(out).unwrap().into_rgba8();
    assert!(
        atlas
            .pixels()
            .all(|p| matches!(p.0, [255, 0, 0, 255] | [0, 0, 255, 255] | [0, 0, 0, 0]))
    );
    assert_eq!(atlas[(0, 0)].0, [0, 0, 255, 255]);
    assert_eq!(atlas[(19, 15)].0, [0; 4]);
    let empty = solid(9, 9, [50; 4]);
    let error = run(temp.path(), &["inspect-grid", "--input", "-"], &empty);
    assert!(String::from_utf8_lossy(&error.stderr).contains("low grid confidence"));
    failure(error);
}

#[test]
fn motion_detects_holds_disappearance_jumps_and_loop_but_not_once() {
    let temp = tempdir().unwrap();
    let mut paths = vec![];
    for (i, left) in [1, 1, 17, 99, 17, 17].into_iter().enumerate() {
        let px = RgbaImage::from_fn(24, 24, |x, y| {
            if (left..left + 4).contains(&x) && (8..14).contains(&y) {
                Rgba([240, 20, 150, 255])
            } else {
                Rgba([0; 4])
            }
        });
        let p = temp.path().join(format!("item-{i}.png"));
        fs::write(&p, fixture(24, 24, &px)).unwrap();
        paths.push(p);
    }
    let out = temp.path().join("motion.gif");
    let req = json!({"inputs":paths,"out":out,"preview":112});
    let report = request(temp.path(), "animate", req.clone());
    assert_eq!(report["motion"]["duplicates"], json!([2, 6]));
    assert_eq!(report["motion"]["missing"], json!([4]));
    assert!(
        report["motion"]["jumps"]
            .as_array()
            .unwrap()
            .contains(&json!(3))
    );
    assert_eq!(report["motion"]["loopSeam"], true);
    assert!(decode_thumb(&report).width() <= 112);
    let inspect = success(run(
        temp.path(),
        &["inspect-gif", "--input", "motion.gif"],
        &[],
    ));
    assert_eq!(inspect["motion"], report["motion"]);
    assert!(inspect.get("preview").is_none());
    let mut once = req.clone();
    once["once"] = json!(true);
    let report = request(temp.path(), "animate", once);
    assert_eq!(report["once"], true);
    assert_eq!(report["motion"]["loopSeam"], false);
    let data = fs::read(temp.path().join("motion-v2.gif")).unwrap();
    assert!(!data.windows(11).any(|s| s == b"NETSCAPE2.0"));
    let saved = success(run(
        temp.path(),
        &["save-gif", "--out", "saved.gif", "--preview", "128"],
        &data,
    ));
    assert_eq!(saved["motion"], report["motion"]);
    assert_eq!(fs::read(temp.path().join("saved.gif")).unwrap(), data);
    let mut aligned = req;
    aligned["centerAlpha"] = json!(true);
    let report = request(temp.path(), "animate", aligned);
    assert_eq!(report["motion"]["loopSeam"], false);
    assert_eq!(report["motion"]["duplicates"], json!([2, 3, 6]));
}

#[test]
fn sequence_timeline_matches_order_and_directories_are_never_replaced() {
    let temp = tempdir().unwrap();
    let files = sample_files(temp.path());
    let out = temp.path().join("frames");
    fs::create_dir(&out).unwrap();
    fs::write(out.join("keep"), b"original").unwrap();
    let req = json!({"inputs":files,"out":out,"format":"sequence","frames":"3,1,1,2","loop":2,"frame_ms":"23,40,87,76"});
    let report = request(temp.path(), "animate", req);
    let dir = temp.path().join("frames-v2");
    assert_eq!(report["versioned"], true);
    assert_eq!(report["durationMs"], 226);
    assert_eq!(fs::read(out.join("keep")).unwrap(), b"original");
    let meta: Value =
        serde_json::from_slice(&fs::read(dir.join("timeline.json")).unwrap()).unwrap();
    assert_eq!(meta["delaysMs"], json!([23, 40, 87, 76]));
    assert_eq!(meta["loop"], 2);
    for (i, c) in [2, 0, 0, 1].into_iter().enumerate() {
        let frame = image::open(dir.join(format!("frame-{:04}.png", i + 1)))
            .unwrap()
            .into_rgba8();
        assert_eq!(frame[(0, 0)][c], 255);
    }
}

#[test]
fn apng_preserves_frame_count_alpha_timing_and_loop_modes() {
    let tmp = tempdir().unwrap();
    let files = sample_files(tmp.path());
    fs::write(&files[1], solid(16, 8, [30, 20, 10, 80])).unwrap();
    for (idx, plays) in [0, 1, 4].into_iter().enumerate() {
        let out = tmp.path().join(format!("loop-{idx}.apng"));
        let mut req = json!({"inputs":files,"out":out,"frames":"1-3,3","frame_ms":"100,50,30,20"});
        if plays == 1 {
            req["once"] = json!(true)
        }
        if plays > 1 {
            req["loop"] = json!(plays - 1)
        }
        let report = request(tmp.path(), "animate", req);
        assert_eq!(report["durationMs"], 200);
        assert_eq!(report["motion"]["duplicates"], json!([4]));
        let bytes = fs::read(out).unwrap();
        let mut reader = png::Decoder::new(Cursor::new(bytes)).read_info().unwrap();
        let ctrl = reader.info().animation_control.unwrap();
        assert_eq!(ctrl.num_plays, plays);
        assert_eq!(ctrl.num_frames, 4);
        let mut frame = vec![0; 16 * 8 * 4];
        for (i, ms) in [100, 50, 30, 20].into_iter().enumerate() {
            reader.next_frame(&mut frame).unwrap();
            let control = reader.info().frame_control.unwrap();
            assert_eq!((control.delay_num, control.delay_den), (ms, 1000));
            assert_eq!(frame[3], if i == 1 { 80 } else { 255 });
        }
        reader.finish().unwrap();
    }
}

#[test]
fn no_frame_or_partial_directory_survives_a_late_decode_error() {
    let temp = tempdir().unwrap();
    let files = sample_files(temp.path());
    fs::write(&files[2], b"corrupt PNG").unwrap();
    let out = temp.path().join("late");
    let req = json!({"inputs":files,"out":out,"format":"sequence"});
    failure(run(
        temp.path(),
        &["animate"],
        &serde_json::to_vec(&req).unwrap(),
    ));
    assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 3);
}

#[test]
fn new_options_cannot_be_silently_ignored_or_misrouted() {
    let tmp = tempdir().unwrap();
    let files = sample_files(tmp.path());
    let out = tmp.path().join("invalid.gif");
    for invalid in [
        json!({"inputs":files,"out":out,"once":true,"loop":0}),
        json!({"inputs":files,"out":out,"autoGrid":true}),
        json!({"sheet":files[0],"out":out,"autoGrid":true,"rows":1,"cols":2}),
        json!({"inputs":files,"out":out,"sheetCols":2}),
        json!({"inputs":files,"out":out,"preview":257}),
        json!({"inputs":files,"out":out,"format":"apng"}),
        json!({"inputs":files,"out":tmp.path().join("out.png"),"format":"sheet","sheetCols":0}),
    ] {
        failure(run(
            tmp.path(),
            &["animate"],
            &serde_json::to_vec(&invalid).unwrap(),
        ));
    }
    assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 3);
}

#[test]
fn trim_preserves_low_nonzero_sixteen_bit_alpha() {
    let tmp = tempdir().unwrap();
    let mut data = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut data, 3, 1);
        enc.set_color(png::ColorType::GrayscaleAlpha);
        enc.set_depth(png::BitDepth::Sixteen);
        enc.write_header()
            .unwrap()
            .write_image_data(&[0, 0, 0, 0, 128, 0, 0, 1, 255, 255, 255, 255])
            .unwrap();
    }
    let report = success(run(
        tmp.path(),
        &["convert", "--input", "-", "--out", "low.png", "--trim"],
        &data,
    ));
    assert_eq!(report["width"], 2);
    let rgba = image::open(tmp.path().join("low.png"))
        .unwrap()
        .into_rgba8();
    assert_eq!(rgba[(0, 0)][3], 1);
}
