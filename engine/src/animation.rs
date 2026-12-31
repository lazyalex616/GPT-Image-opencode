mod export;
mod frames;
mod gif_codec;
pub mod grid;
mod motion;
mod webp;

use std::{
    io,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};

use crate::input;
use export::Payload;
use motion::Review;

const MAX_FRAMES: usize = 240;
// A 240-frame atlas can have empty padding in its final row (e.g. 16x16).
// Source cells are cheap coordinates. The selected frame budget stays separate.
const MAX_CELLS: u32 = 256;
const MAX_MS: u32 = 60_000;
const MAX_EDGE: u32 = 2048;
const MAX_PIXELS: u64 = 128 * 1024 * 1024;

fn check_grid(cols: u32, rows: u32) -> Result<()> {
    ensure!(
        (1..=MAX_FRAMES as u32).contains(&cols)
            && (1..=MAX_FRAMES as u32).contains(&rows)
            && cols * rows <= MAX_CELLS,
        "expected 1..240 rows and columns and at most {MAX_CELLS} source cells"
    );
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    sheet: Option<PathBuf>,
    inputs: Option<Vec<PathBuf>>,
    out: PathBuf,
    format: Option<Format>,
    #[serde(rename = "sheetCols")]
    sheet_cols: Option<u32>,
    #[serde(rename = "autoGrid")]
    auto_grid: Option<bool>,
    #[serde(rename = "centerAlpha")]
    center_alpha: Option<bool>,
    once: Option<bool>,
    preview: Option<u32>,
    cols: Option<u32>,
    rows: Option<u32>,
    frame_ms: Option<String>,
    frames: Option<String>,
    width: Option<u32>,
    inset: Option<u32>,
    key: Option<String>,
    tolerance: Option<u8>,
    fps: Option<u32>,
    #[serde(rename = "loop")]
    repeats: Option<u16>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    path: PathBuf,
    versioned: bool,
    format: Format,
    once: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    loop_plays: Option<u32>,
    motion: motion::Motion,
    #[serde(skip_serializing_if = "Option::is_none")]
    transparent: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    grid: Option<grid::Grid>,
    #[serde(flatten)]
    sheet: Option<export::Layout>,
    width: u32,
    height: u32,
    frames: usize,
    source_frames: usize,
    interpolated_frames: usize,
    duration_ms: u32,
    frame_delays_ms: Vec<u32>,
    fps: f64,
    bytes: usize,
    warnings: Vec<&'static str>,
}

fn check_canvas((w, h): (u32, u32), count: usize) -> Result<()> {
    ensure!(
        (1..=MAX_EDGE).contains(&w) && (1..=MAX_EDGE).contains(&h),
        "animation edges must be 1..2048 pixels"
    );
    ensure!(
        (2..=MAX_FRAMES).contains(&count),
        "expected 2..240 animation frames"
    );
    ensure!(
        u64::from(w * h) * count as u64 <= MAX_PIXELS,
        "animation exceeds {MAX_PIXELS} canvas pixels"
    );
    Ok(())
}

fn order(spec: Option<&str>, count: usize) -> Result<Vec<usize>> {
    let Some(spec) = spec else {
        return Ok((0..count).collect());
    };
    ensure!(spec.chars().count() <= 4096, "frame order too long");
    let mut sequence = Vec::new();
    for part in spec.split([',', '，']) {
        let (start, end) = part.split_once('-').unwrap_or((part, part));
        ensure!(
            [start, end]
                .iter()
                .all(|s| !s.trim().is_empty() && s.trim().bytes().all(|b| b.is_ascii_digit())),
            "expected a frame number or range"
        );
        let first = start.trim().parse::<usize>()?;
        let last = end.trim().parse::<usize>()?;
        ensure!(
            first > 0 && first <= last && last <= count,
            "invalid frame range, expected ascending indices 1..{count}"
        );
        ensure!(
            sequence.len() + last - first < MAX_FRAMES,
            "frame sequence exceeds {MAX_FRAMES}"
        );
        sequence.extend(first - 1..last);
    }
    Ok(sequence)
}

// Round absolute timestamps before subtracting adjacent entries. This keeps
// the error per loop below one tick even at rates such as 30 or 60 fps.
fn delays(count: usize, fps: Option<u32>, ms: Option<&str>, tick: u32) -> Result<Vec<u32>> {
    let (intervals, divisor) = if let Some(rate) = fps {
        ensure!(
            ms.is_none() && (1..=60).contains(&rate),
            "choose fps 1..60 or frame_ms"
        );
        (vec![1000; count], rate)
    } else {
        ensure!(
            ms.is_none_or(|s| s.chars().count() <= 4096),
            "frame_ms list too long"
        );
        let mut intervals = ms
            .unwrap_or("100")
            .split([',', '，'])
            .map(|part| {
                ensure!(
                    !part.trim().is_empty() && part.trim().bytes().all(|b| b.is_ascii_digit()),
                    "expected a frame delay"
                );
                let value = part.trim().parse::<u32>()?;
                ensure!((10..=MAX_MS).contains(&value), "frame_ms must be 10..60000");
                Ok(value)
            })
            .take(count + 1)
            .collect::<Result<Vec<_>>>()?;
        if intervals.len() == 1 {
            intervals.resize(count, intervals[0]);
        }
        ensure!(
            intervals.len() == count,
            "provide one duration or one per selected frame"
        );
        ensure!(
            intervals.iter().sum::<u32>() * 60 >= count as u32 * 1000,
            "local timing exceeds 60 fps"
        );
        (intervals, 1)
    };
    let mut elapsed = 0;
    let mut prev = 0;
    intervals
        .into_iter()
        .map(|ms| {
            elapsed += ms;
            ensure!(elapsed <= MAX_MS * divisor, "animation exceeds 60 seconds");
            let unit = divisor * tick;
            let next = ((elapsed + unit / 2) / unit) * tick;
            let delay = next - prev;
            prev = next;
            Ok(delay)
        })
        .collect()
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Format {
    Gif,
    Webp,
    Apng,
    Sequence,
    Sheet,
}

impl Format {
    fn choose(out: &Path, format: Option<Self>) -> Result<Self> {
        if format != Some(Self::Sequence) {
            crate::cli::check_file_output(out)?;
        }
        let ext = out
            .extension()
            .and_then(|v| v.to_str())
            .map(str::to_ascii_lowercase);
        Ok(match (format, ext.as_deref()) {
            (None | Some(Self::Gif), Some("gif")) => Self::Gif,
            (None | Some(Self::Webp), Some("webp")) => Self::Webp,
            (None | Some(Self::Apng), Some("apng")) | (Some(Self::Apng), Some("png")) => Self::Apng,
            (Some(Self::Sheet), Some("png")) => Self::Sheet,
            (Some(Self::Sequence), _) => Self::Sequence,
            _ => bail!("animation output does not match the selected format"),
        })
    }
}

impl Report {
    fn new(
        format: Format,
        (width, height): (u32, u32),
        times: &[u32],
        once: bool,
        review: Review,
    ) -> Result<Self> {
        let mut warnings = Vec::new();
        if times.iter().any(|&t| t <= 10) {
            match format {
                Format::Gif => warnings.push(
                    "Some players stretch 10ms GIF frames to 100ms. For 60 fps use animated WebP.",
                ),
                Format::Webp => warnings.push("Some players extend WebP delays of 10ms or less."),
                _ => {}
            }
        }
        let (motion, preview) = review.finish(once)?;
        let duration_ms = times.iter().sum::<u32>();
        let frames = times.len();
        Ok(Self {
            format,
            width,
            height,
            frames,
            once,
            loop_plays: None,
            motion,
            transparent: None,
            preview,
            warnings,
            duration_ms,
            frame_delays_ms: times.to_vec(),
            path: PathBuf::new(),
            versioned: false,
            bytes: 0,
            grid: None,
            sheet: None,
            source_frames: frames,
            interpolated_frames: 0,
            fps: frames as f64 * 1000.0 / f64::from(duration_ms),
        })
    }

    fn publish(mut self, out: &Path, payload: Payload) -> Result<Self> {
        let (path, bytes) = payload.publish(out)?;
        self.versioned = path != out;
        self.path = path;
        self.bytes = bytes;
        Ok(self)
    }
}

pub fn animate() -> Result<Report> {
    let json = input::read_bounded(io::stdin().lock(), 1024 * 1024)?;
    let req: Request = serde_json::from_slice(&json).context("invalid animation request")?;
    ensure!(req.out.is_absolute(), "expected an absolute output path");
    let format = Format::choose(&req.out, req.format)?;
    ensure!(
        format == Format::Sheet || req.sheet_cols.is_none(),
        "sheetCols requires sheet output"
    );
    let once = req.once.unwrap_or(false);
    ensure!(!once || req.repeats.is_none(), "choose once or loop");
    let repeats = req.repeats.unwrap_or(0);
    ensure!(repeats < u16::MAX, "loop must be 0..65534");
    let plays = if once {
        1
    } else if repeats == 0 {
        0
    } else {
        repeats + 1
    };
    let mut review = Review::new(req.preview.unwrap_or(0))?;
    let mut source = frames::Source::open(&req)?;
    let sequence = order(req.frames.as_deref(), source.count())?;
    let size = source.size();
    check_canvas(size, sequence.len())?;
    review.expect_frames(sequence.len());
    let tick = if format == Format::Gif { 10 } else { 1 };
    let times = delays(sequence.len(), req.fps, req.frame_ms.as_deref(), tick)?;
    let mut sheet = None;
    let mut transparent = None;
    let detected;
    let frames = sequence.into_iter().map(|idx| source.render(idx));
    let payload = if format == Format::Gif {
        let data = gif_codec::encode(size, frames, &times, plays)?;
        detected = source.detected.take();
        drop(source);
        let verified = gif_codec::validate(&data, false, |_, frame| review.observe(frame))?;
        transparent = Some(verified.transparent);
        ensure!(
            verified.size == size && times == verified.times && verified.once == once,
            "GIF encode verification failed"
        );
        Payload::File(data)
    } else {
        // All remaining formats use lossless frames. Review the normalized
        // source pixels while streaming them to the chosen encoder.
        let frames = frames.map(|frame| {
            let pixels = frame?;
            review.observe(&pixels)?;
            Ok(pixels)
        });
        let payload = match format {
            Format::Webp => Payload::File(webp::encode(size, frames, &times, plays)?),
            Format::Apng => export::apng(size, frames, &times, plays)?,
            Format::Sequence => export::sequence(&req.out, size, frames, &times, plays)?,
            Format::Sheet => {
                let (data, layout) =
                    export::sheet(size, frames, times.len() as u32, req.sheet_cols)?;
                sheet = Some(layout);
                data
            }
            Format::Gif => unreachable!(),
        };
        detected = source.detected;
        payload
    };
    let mut report = Report::new(format, size, &times, once, review)?;
    report.sheet = sheet;
    report.transparent = transparent;
    if format == Format::Gif {
        report.loop_plays = Some(u32::from(plays));
    }
    report.grid = detected;
    if report.grid.is_some() {
        report
            .warnings
            .push("Grid inferred from separators. Check the frame boundaries.")
    }
    report.publish(&req.out, payload)
}

pub fn gif(
    input_path: &Path,
    out: Option<&Path>,
    preview: u32,
    require_motion: bool,
) -> Result<Report> {
    let mut review = Review::new(preview)?;
    let bytes = input::read(input_path)?;
    let verified = gif_codec::validate(&bytes, out.is_some() || require_motion, |_, frame| {
        review.observe(frame)
    })
    .context("invalid animated GIF")?;
    let mut report = Report::new(
        Format::Gif,
        verified.size,
        &verified.times,
        verified.once,
        review,
    )?;
    report.loop_plays = Some(verified.plays);
    report.transparent = Some(verified.transparent);
    if let Some(out) = out {
        Format::choose(out, Some(Format::Gif))?;
        let out = std::path::absolute(out)?;
        ensure!(out.to_str().is_some(), "path must be Unicode");
        report.publish(&out, Payload::File(bytes))
    } else {
        report.bytes = bytes.len();
        report.path = if input_path == Path::new("-") {
            input_path.to_owned()
        } else {
            std::path::absolute(input_path)?
        };
        Ok(report)
    }
}

pub fn gif_references(path: &Path) -> Result<impl Serialize> {
    gif_codec::references(&input::read(path)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_outputs_reject_directory_paths_but_sequences_allow_them() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("existing.GIF");
        std::fs::create_dir(&folder).unwrap();
        for path in [
            folder.clone(),
            dir.path().join("missing.gif/"),
            dir.path().join("missing.gif/."),
        ] {
            assert!(Format::choose(&path, None).is_err());
        }
        assert!(Format::choose(&folder, Some(Format::Sequence)).is_ok());
        assert!(Format::choose(&dir.path().join("image.GIF"), None).is_ok());
    }

    #[test]
    fn rates_are_quantized_without_long_term_drift() {
        for (fps, tick, expected) in [
            (30, 10, [30, 40, 30]),
            (60, 10, [20, 10, 20]),
            (60, 1, [17, 16, 17]),
        ] {
            let times = delays(60, Some(fps), None, tick).unwrap();
            assert_eq!(times, expected.repeat(20));
            assert_eq!(times.iter().sum::<u32>(), 60000 / fps);
        }
        assert_eq!(delays(3, None, Some("33,33,34"), 10).unwrap(), [30, 40, 30]);
        assert!(delays(60, Some(61), None, 1).is_err());
        assert!(delays(2, None, Some("10"), 10).is_err());
        assert!(delays(60, Some(30), Some("20"), 10).is_err());
        assert!(delays(2, None, Some("10,60000"), 10).is_err());
    }

    #[test]
    fn range_expansion_is_checked_before_allocation() {
        assert_eq!(order(Some("1-3,2,1"), 3).unwrap(), [0, 1, 2, 1, 0]);
        for bad in ["1-3,", "0,2", "4-2", "1-99999999", "1-240,1"] {
            assert!(order(Some(bad), 240).is_err());
        }
        assert!(check_canvas((2048, 2048), 33).is_err());
        assert!(check_canvas((1920, 1080), 60).is_ok());
    }
}
