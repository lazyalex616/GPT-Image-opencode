use super::{failure, fixture, run, solid, success};
use gif::{ColorOutput, DecodeOptions, Encoder, Frame, Repeat};
use serde_json::{Value, json};
use std::{fs, io::Cursor, path::Path};
use tempfile::tempdir;

fn animate(dir: &Path, request: Value) -> Value {
    success(run(
        dir,
        &["animate"],
        &serde_json::to_vec(&request).unwrap(),
    ))
}

fn encoded_gif(colors: &[u8], delay: u16) -> Vec<u8> {
    let mut enc = Encoder::new(Vec::new(), 2, 1, &[255, 0, 0, 0, 0, 255]).unwrap();
    for &color in colors {
        let mut frame = Frame::from_indexed_pixels(2, 1, vec![color; 2], None);
        frame.delay = delay;
        enc.write_frame(&frame).unwrap();
    }
    enc.into_inner().unwrap()
}

#[test]
fn sixty_different_frames_preserve_order_alpha_and_one_second() {
    let tmp = tempdir().unwrap();
    let mut paths = Vec::new();
    for index in 0..60 {
        let file = tmp.path().join(format!("frame-{index}.png"));
        fs::write(&file, fixture(2, 1, &[index, 80, 200, 255, 0, 0, 0, 0])).unwrap();
        paths.push(file);
    }
    for ext in ["gif", "webp"] {
        let output = tmp.path().join(format!("out.{ext}"));
        let report = animate(
            tmp.path(),
            json!({"out":output,"inputs":paths,"fps":60,"loop":2}),
        );
        assert_eq!(report["width"], 2);
        assert_eq!(report["height"], 1);
        assert_eq!(report["frames"], 60);
        assert_eq!(report["durationMs"], 1000);
        assert_eq!(report["fps"], 60.0);
        assert_eq!(report["format"], ext);
        assert_eq!(report["versioned"], false);
        let bytes = fs::read(output).unwrap();
        assert_eq!(report["bytes"], bytes.len());
        if ext == "gif" {
            assert!(report["warnings"][0].as_str().unwrap().contains("100ms"));
            let mut opts = DecodeOptions::new();
            opts.set_color_output(ColorOutput::RGBA);
            let mut reader = opts.read_info(Cursor::new(bytes)).unwrap();
            for i in 0..60 {
                let frame = reader.read_next_frame().unwrap().unwrap();
                assert_eq!(frame.delay, [2, 1, 2][i % 3]);
                assert_eq!(frame.buffer.as_ref(), [i as u8, 80, 200, 255, 0, 0, 0, 0]);
            }
            assert!(reader.read_next_frame().unwrap().is_none());
            assert_eq!(reader.repeat(), Repeat::Finite(2));
        } else {
            assert_eq!(report["warnings"], json!([]));
            let mut reader = image_webp::WebPDecoder::new(Cursor::new(bytes)).unwrap();
            assert_eq!(reader.num_frames(), 60);
            assert_eq!(reader.loop_duration(), 1000);
            assert!(matches!(reader.loop_count(),image_webp::LoopCount::Times(n) if n.get()==3));
            for i in 0..60 {
                let mut pixels = [0; 8];
                assert_eq!(reader.read_frame(&mut pixels).unwrap(), [17, 16, 17][i % 3]);
                assert_eq!(pixels, [i as u8, 80, 200, 255, 0, 0, 0, 0]);
            }
        }
    }
}

#[test]
fn sheet_selects_cells_in_order_and_preserves_explicit_delays() {
    let tmp = tempdir().unwrap();
    let sheet = tmp.path().join("grid.png");
    let out = tmp.path().join("keyed.webp");
    let mut samples = Vec::new();
    for i in 0..4 {
        samples.extend([0, 171, 99, 255, i, 1, 2, 200]);
    }
    fs::write(&sheet, fixture(4, 2, &samples)).unwrap();
    let report = animate(
        tmp.path(),
        json!({"sheet":sheet,"out":out,"cols":2,"rows":2,
        "frames":"4, 1-2,1,1", "key":"#00AB64","tolerance":1,"frame_ms":"40,60,80,100,120"}),
    );
    assert_eq!(report["frames"], 5);
    assert_eq!(report["durationMs"], 400);
    assert_eq!(report["fps"], 12.5);
    let data = fs::read(out).unwrap();
    let mut reader = image_webp::WebPDecoder::new(Cursor::new(data)).unwrap();
    assert!(matches!(
        reader.loop_count(),
        image_webp::LoopCount::Forever
    ));
    assert_eq!(reader.num_frames(), 5);
    let mut pixels = [0; 8];
    for (i, expected) in [3, 0, 1, 0, 0].into_iter().enumerate() {
        assert_eq!(reader.read_frame(&mut pixels).unwrap(), 40 + i as u32 * 20);
        assert_eq!(pixels, [0, 0, 0, 0, expected, 1, 2, 200]);
    }
}

#[test]
fn odd_grid_inset_aspect_ratio_and_versioning() {
    let tmp = tempdir().unwrap();
    let sheet = tmp.path().join("sheet.png");
    let out = tmp.path().join("odd.grid.gif");
    fs::write(&sheet, solid(13, 5, [32, 127, 255, 255])).unwrap();
    fs::write(&out, b"reserved").unwrap();
    let report = animate(
        tmp.path(),
        json!({"sheet":sheet,"cols":2,"rows":1,"width":20,"inset":1,"out":out}),
    );
    assert_eq!(report["width"], 20);
    assert_eq!(report["height"], 15);
    assert_eq!(report["durationMs"], 200);
    assert_eq!(report["versioned"], true);
    assert!(tmp.path().join("odd.grid-v2.gif").is_file());
    assert_eq!(fs::read(out).unwrap(), b"reserved");
}

#[test]
fn local_gif_keeps_transparency_while_quantizing() {
    let tmp = tempdir().unwrap();
    let src = tmp.path().join("pixels.png");
    let out = tmp.path().join("alpha.gif");
    fs::write(
        &src,
        fixture(
            4,
            1,
            &[0, 0, 0, 127, 0, 0, 0, 128, 1, 2, 3, 255, 4, 5, 6, 255],
        ),
    )
    .unwrap();
    let report = animate(
        tmp.path(),
        json!({"out":out,"sheet":src,"cols":2,"rows":1,"frame_ms":"25,25"}),
    );
    assert_eq!(report["durationMs"], 50);
    let mut opts = DecodeOptions::new();
    opts.set_color_output(ColorOutput::RGBA);
    let mut reader = opts.read_info(Cursor::new(fs::read(out).unwrap())).unwrap();
    let frame = reader.read_next_frame().unwrap().unwrap();
    assert_eq!(frame.buffer[3], 0);
    assert_eq!(frame.buffer[7], 255);
    assert_eq!(frame.delay, 3);
    assert_eq!(reader.read_next_frame().unwrap().unwrap().delay, 2);
}

#[test]
fn malformed_requests_fail_without_writing() {
    let tmp = tempdir().unwrap();
    let sheet = tmp.path().join("sheet.png");
    let other = tmp.path().join("mismatch.png");
    fs::write(&sheet, solid(16, 8, [255; 4])).unwrap();
    fs::write(&other, solid(3, 3, [255; 4])).unwrap();
    let out = tmp.path().join("invalid.gif");
    let base = json!({"sheet":sheet,"cols":2,"rows":1,"out":out});
    for extra in [
        json!({"frame_ms":"8"}),
        json!({"fps":61}),
        json!({"fps":10,"frame_ms":"10"}),
        json!({"frame_ms":"10,10,10"}),
        json!({"frame_ms":"40000,30000"}),
        json!({"inputs":[sheet,other]}),
        json!({"frames":"0,1"}),
        json!({"frames":"2-1"}),
        json!({"frames":"1"}),
        json!({"cols":0}),
        json!({"rows":241}),
        json!({"width":2049}),
        json!({"width":12}),
        json!({"inset":4}),
        json!({"tolerance":256}),
        json!({"loop":65535}),
        json!({"key":"#12345x"}),
        json!({"key":"#中1a"}),
        json!({"badOption":true}),
        json!({"out":"relative.gif"}),
        json!({"sheet":"relative.png"}),
        json!({"out":tmp.path().join("result.jpg")}),
    ] {
        let mut req = base.clone();
        req.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        failure(run(
            tmp.path(),
            &["animate"],
            &serde_json::to_vec(&req).unwrap(),
        ));
    }
    let mismatch = json!({"out":out,"inputs":[sheet,other]});
    failure(run(
        tmp.path(),
        &["animate"],
        &serde_json::to_vec(&mismatch).unwrap(),
    ));
    assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 2);
}

#[test]
fn save_gif_preserves_original_bytes_and_warns_for_short_frames() {
    let tmp = tempdir().unwrap();
    let gif = encoded_gif(&[0, 1, 0], 1);
    for (path, versioned) in [("from-service.gif", false), ("from-service-v2.gif", true)] {
        let report = success(run(
            tmp.path(),
            &["save-gif", "--out", "from-service.gif"],
            &gif,
        ));
        assert_eq!(report["durationMs"], 30);
        assert_eq!(report["versioned"], versioned);
        assert_eq!(report["frames"], 3);
        assert_eq!(report["bytes"], gif.len());
        assert_eq!(report["warnings"].as_array().unwrap().len(), 1);
        assert_eq!(fs::read(tmp.path().join(path)).unwrap(), gif);
    }
}

#[test]
fn rejects_missing_or_damaged_frames_end_markers_and_limits() {
    let tmp = tempdir().unwrap();
    let valid = encoded_gif(&[0, 1], 10);
    let mut too_wide = valid.clone();
    too_wide[6..8].copy_from_slice(&2049u16.to_le_bytes());
    let mut trailing = valid.clone();
    trailing.push(0x3b);
    let mut truncated = valid[..valid.len() - 5].to_vec();
    truncated.push(0x3b);
    for bytes in [
        valid[..valid.len() - 1].to_vec(),
        trailing,
        truncated,
        too_wide,
        vec![0x3b],
        encoded_gif(&[0], 1),
        encoded_gif(&[0, 0], 10),
        encoded_gif(&[0, 1], 0),
        encoded_gif(&[0, 1], 3001),
        encoded_gif(&[0, 1, 2], 1),
        encoded_gif(&[0, 1].repeat(121), 1),
        solid(1, 1, [255; 4]),
    ] {
        failure(run(
            tmp.path(),
            &["save-gif", "--out", "provider.gif"],
            &bytes,
        ));
    }
    failure(run(
        tmp.path(),
        &["save-gif", "--out", "provider.png"],
        &valid,
    ));
    assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 0);
}

#[test]
fn native_gif_honors_partial_frame_disposal() {
    let dir = tempdir().unwrap();
    let mut encoder = Encoder::new(Vec::new(), 2, 2, &[255, 0, 0, 0, 0, 255]).unwrap();
    for (left, color) in [(0, 0), (0, 0), (1, 1)] {
        let mut frame = Frame::from_indexed_pixels(1, 1, vec![color], None);
        frame.left = left;
        frame.delay = 5;
        frame.dispose = gif::DisposalMethod::Previous;
        encoder.write_frame(&frame).unwrap();
    }
    let gif = encoder.into_inner().unwrap();
    let report = success(run(dir.path(), &["save-gif", "--out", "partial.gif"], &gif));
    assert_eq!(report["durationMs"], 150);
    assert_eq!(report["width"], 2);
    assert_eq!(report["height"], 2);
}

#[test]
fn consumes_lzw_end_code_in_the_following_data_subblock() {
    // Some encoded streams put the final LZW code after the last pixel
    // would fill the output buffer. Verify this with a dense color gradient.
    let dir = tempdir().unwrap();
    let sheet = dir.path().join("palette.png");
    let out = dir.path().join("palette.gif");
    let mut pixels = Vec::new();
    for y in 0..=255u8 {
        for side in 0..2 {
            for x in 0..=255u8 {
                pixels.extend([x, y, side * 255, if x == 0 && y == 0 { 0 } else { 255 }]);
            }
        }
    }
    fs::write(&sheet, fixture(512, 256, &pixels)).unwrap();
    animate(
        dir.path(),
        json!({"sheet":sheet,"cols":2,"rows":1,"out":out}),
    );
    let data = fs::read(out).unwrap();
    let check = success(run(
        dir.path(),
        &["save-gif", "--out", "verified.gif"],
        &data,
    ));
    assert_eq!(check["frames"], 2);
    assert_eq!(fs::read(dir.path().join("verified.gif")).unwrap(), data);
}

#[test]
fn full_budget_atlas_round_trips_padded_frame_numbers() {
    let tmp = tempdir().unwrap();
    let strip = tmp.path().join("strip.png");
    let sheet = tmp.path().join("sheet.png");
    let out = tmp.path().join("ordered.png");
    let px: Vec<u8> = (0..240).flat_map(|i| [i, 32, 96, 255]).collect();
    fs::write(&strip, fixture(240, 1, &px)).unwrap();
    let first = animate(
        tmp.path(),
        json!({"sheet":strip,"rows":1,"cols":240,"format":"sheet","out":sheet}),
    );
    assert_eq!(first["sheetCols"], 16);
    assert_eq!(first["sheetRows"], 15);
    let result = animate(
        tmp.path(),
        json!({"sheet":sheet,"rows":15,"cols":16,"format":"sheet","out":out,
        "frames":" 0240 ， 0001 - 0002 ", "frame_ms":"000025 , 000120，000075"}),
    );
    assert_eq!(result["frames"], 3);
    assert_eq!(result["durationMs"], 220);
    let atlas = image::open(out).unwrap().into_rgba8();
    assert_eq!(atlas[(0, 0)][0], 239);
    assert_eq!(atlas[(1, 0)][0], 0);
    assert_eq!(atlas[(0, 1)][0], 1);
}

#[test]
fn source_padding_is_independent_of_render_budget() {
    let dir = tempdir().unwrap();
    let input = dir.path().join("grid.png");
    let output = dir.path().join("out.png");
    fs::write(&input, solid(32, 32, [255; 4])).unwrap();
    let request = json!({"sheet":input,"out":output,"format":"sheet","cols":16,"rows":16,
        "frames":"0001, 0256"});
    for bad in [
        json!({"frames":"1-241"}),
        json!({"frames":"1-257"}),
        json!({"frames":"00,1"}),
        json!({"frames":"1, 2 5"}),
        json!({"frames":"1,2","frame_ms":"000000,20"}),
        json!({"frames":"1,2","frame_ms":"000080,100000"}),
        json!({"frames":"0001,2","rows":17}),
        json!({"frames":"1,2","rows":u32::MAX,"cols":u32::MAX}),
    ] {
        let mut req = request.clone();
        req.as_object_mut()
            .unwrap()
            .extend(bad.as_object().unwrap().clone());
        failure(run(
            dir.path(),
            &["animate"],
            &serde_json::to_vec(&req).unwrap(),
        ));
        assert!(!output.exists());
    }
    let result = animate(dir.path(), request);
    assert_eq!(result["frames"], 2);
    assert_eq!(result["width"], 2);
}

#[test]
fn auto_layout_retries_legal_columns_but_never_overrides_an_explicit_choice() {
    let dir = tempdir().unwrap();
    let input = dir.path().join("tall.png");
    let output = dir.path().join("out.png");
    fs::write(&input, solid(2048, 200, [120; 4])).unwrap();
    let mut request =
        json!({"sheet":input,"out":output,"format":"sheet","cols":1,"rows":100,"sheetCols":10});
    failure(run(
        dir.path(),
        &["animate"],
        &serde_json::to_vec(&request).unwrap(),
    ));
    assert!(!output.exists());
    request.as_object_mut().unwrap().remove("sheetCols");
    let result = animate(dir.path(), request);
    assert_eq!(result["sheetCols"], 7);
    assert_eq!(result["sheetWidth"], 14336);
    assert_eq!(result["height"], 2);
}

fn reference_frames(report: Value) -> Vec<image::RgbaImage> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    assert_eq!(report.as_object().unwrap().len(), 1);
    report["images"]
        .as_array()
        .unwrap()
        .iter()
        .map(|encoded| {
            let bytes = STANDARD.decode(encoded.as_str().unwrap()).unwrap();
            image::load_from_memory_with_format(&bytes, image::ImageFormat::Png)
                .unwrap()
                .into_rgba8()
        })
        .collect()
}

#[test]
fn reference_samples_follow_disposal_and_emit_only_png_data() {
    use gif::DisposalMethod::{Background, Keep, Previous};
    let dir = tempdir().unwrap();
    let mut encoder = Encoder::new(Vec::new(), 3, 1, &[255, 0, 0, 0, 0, 255]).unwrap();
    for (left, indices, disposal, transparent) in [
        (0, vec![0, 0, 0], Keep, None),
        (1, vec![1], Previous, None),
        (1, vec![0, 1], Background, Some(0)),
        (2, vec![1], Keep, None),
    ] {
        let mut frame = Frame::from_indexed_pixels(indices.len() as u16, 1, indices, transparent);
        frame.left = left;
        frame.delay = 8;
        frame.dispose = disposal;
        encoder.write_frame(&frame).unwrap();
    }
    let bytes = encoder.into_inner().unwrap();
    let saved = success(run(
        dir.path(),
        &["save-gif", "--out", "partial.gif"],
        &bytes,
    ));
    assert_eq!(saved["transparent"], true);
    let checked = success(run(
        dir.path(),
        &["inspect-gif", "--input", "partial.gif"],
        &[],
    ));
    assert_eq!(checked["transparent"], true);
    let frames = reference_frames(success(run(
        dir.path(),
        &["gif-references", "--input", "partial.gif"],
        &[],
    )));
    assert_eq!(frames.len(), 3);
    let red = [255, 0, 0, 255];
    let blue = [0, 0, 255, 255];
    for (frame, expected) in
        frames
            .iter()
            .zip([[red, red, red], [red, red, blue], [red, [0; 4], blue]])
    {
        assert_eq!(frame.dimensions(), (3, 1));
        assert_eq!(frame.as_raw(), &expected.concat());
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn indexed_transparency_is_not_visible_over_opaque_pixels() {
    let dir = tempdir().unwrap();
    let mut encoder = Encoder::new(Vec::new(), 2, 1, &[255, 0, 0, 0, 0, 255]).unwrap();
    for (indices, transparency) in [(vec![0, 0], None), (vec![0, 1], Some(0))] {
        let mut frame = Frame::from_indexed_pixels(2, 1, indices, transparency);
        frame.delay = 5;
        frame.dispose = gif::DisposalMethod::Keep;
        encoder.write_frame(&frame).unwrap();
    }
    let gif = encoder.into_inner().unwrap();
    let saved = success(run(dir.path(), &["save-gif", "--out", "opaque.gif"], &gif));
    let inspected = success(run(dir.path(), &["inspect-gif", "--input", "-"], &gif));
    assert_eq!(saved["transparent"], false);
    assert_eq!(inspected["transparent"], false);
    let frames = reference_frames(success(run(
        dir.path(),
        &["gif-references", "--input", "-"],
        &gif,
    )));
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[1].as_raw(), &[255, 0, 0, 255, 0, 0, 255, 255]);
}

#[test]
fn gif_transparency_checks_even_unsampled_frames() {
    let dir = tempdir().unwrap();
    let mut encoder = Encoder::new(Vec::new(), 2, 1, &[255, 0, 0, 0, 0, 255]).unwrap();
    for indices in [vec![0, 0], vec![1], vec![1, 1], vec![0, 0]] {
        let mut frame = Frame::from_indexed_pixels(indices.len() as u16, 1, indices, None);
        frame.delay = 5;
        frame.dispose = gif::DisposalMethod::Background;
        encoder.write_frame(&frame).unwrap();
    }
    let gif = encoder.into_inner().unwrap();
    let saved = success(run(dir.path(), &["save-gif", "--out", "gap.gif"], &gif));
    assert_eq!(saved["transparent"], true);
    let frames = reference_frames(success(run(
        dir.path(),
        &["gif-references", "--input", "-"],
        &gif,
    )));
    assert_eq!(frames.len(), 3);
    assert!(
        frames
            .iter()
            .all(|frame| frame.pixels().all(|pixel| pixel[3] == 255))
    );
}

#[test]
fn gif_reference_validation_finishes_before_writing_even_one_image() {
    let dir = tempdir().unwrap();
    let mut trailing = encoded_gif(&[0, 1, 0], 10);
    trailing.push(0x3b);
    for bytes in [
        trailing,
        encoded_gif(&[0, 1, 2], 10),
        encoded_gif(&[0], 10),
        encoded_gif(&[0, 1].repeat(121), 1),
        encoded_gif(&[0, 1], 3001),
        encoded_gif(&[0, 1], 0),
        solid(1, 1, [0; 4]),
    ] {
        failure(run(dir.path(), &["gif-references", "--input", "-"], &bytes));
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
}
