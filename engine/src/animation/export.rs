use std::{
    fs,
    io::{self, Cursor, Write},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, bail, ensure};
use image::{RgbaImage, codecs::png::CompressionType, imageops};
use serde::Serialize;
use tempfile::{TempDir, TempPath};

use crate::{cli, contact, encode, input, output};

pub(super) enum Payload {
    File(Vec<u8>),
    Directory(TempDir, usize),
}

impl Payload {
    pub(super) fn publish(self, out: &Path) -> Result<(PathBuf, usize)> {
        match self {
            Self::File(data) => Ok((output::publish(out, &data, 999)?, data.len())),
            Self::Directory(dir, bytes) => {
                let name = out.file_name().context("sequence needs a directory name")?;
                // Keep cleanup ownership on TempDir until the no-replace
                // move succeeds. The complete sequence appears in one step.
                let mut staged = TempPath::try_from_path(dir.path())?;
                staged.disable_cleanup(true);
                for i in 1..=999 {
                    let mut candidate = out.to_owned();
                    if i > 1 {
                        let mut target = name.to_owned();
                        target.push(format!("-v{i}"));
                        candidate.set_file_name(target);
                    }
                    match staged.persist_noclobber(&candidate) {
                        Ok(()) => {
                            let _ = dir.keep();
                            return Ok((candidate, bytes));
                        }
                        Err(e)
                            if e.error.kind() == io::ErrorKind::AlreadyExists
                                || candidate.symlink_metadata().is_ok() =>
                        {
                            staged = e.path
                        }
                        Err(e) => return Err(e.error.into()),
                    }
                }
                bail!("sequence names exhausted through -v999")
            }
        }
    }
}

pub(super) fn sequence(
    out: &Path,
    (w, h): (u32, u32),
    images: impl Iterator<Item = Result<RgbaImage>>,
    times: &[u32],
    plays: u16,
) -> Result<Payload> {
    let parent = out
        .parent()
        .context("sequence requires a parent directory")?;
    fs::create_dir_all(parent)?;
    let stage = tempfile::Builder::new()
        .prefix(".gpt-image-")
        .tempdir_in(parent)?;
    let metadata = serde_json::to_vec(&serde_json::json!({
        "width":w,"height":h,"once":plays==1,"loop":plays.saturating_sub(1),"delaysMs":times
    }))?;
    let mut total = metadata.len();
    let write = |name: &str, data: &[u8]| -> Result<()> {
        let mut file = fs::File::create_new(stage.path().join(name))?;
        file.write_all(data)?;
        file.sync_all()?;
        Ok(())
    };
    for (i, frame) in images.enumerate() {
        let bytes = encode::png(&frame?, CompressionType::Fast)?;
        total += bytes.len();
        ensure!(
            total as u64 <= cli::MAX_OUTPUT,
            "PNG sequence exceeds 64 MiB"
        );
        ensure!(
            input::decode_png(&bytes)?.pixels.dimensions() == (w, h),
            "PNG sequence verification failed"
        );
        write(&format!("frame-{:04}.png", i + 1), &bytes)?;
    }
    write("timeline.json", &metadata)?;
    Ok(Payload::Directory(stage, total))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Layout {
    sheet_cols: u32,
    sheet_rows: u32,
    sheet_width: u32,
    sheet_height: u32,
}

pub(super) fn sheet(
    (w, h): (u32, u32),
    images: impl Iterator<Item = Result<RgbaImage>>,
    count: u32,
    cols: Option<u32>,
) -> Result<(Payload, Layout)> {
    let cols = cols.unwrap_or_else(|| contact::fitted_columns(count, (w, h)));
    ensure!((1..=16).contains(&cols), "sheetCols must be 1..16");
    let rows = count.div_ceil(cols);
    let (width, height) = (cols * w, rows * h);
    cli::check_dimensions((width, height))?;
    let mut pixels = RgbaImage::new(width, height);
    for (i, frame) in images.enumerate() {
        let (x, y) = ((i as u32 % cols) * w, (i as u32 / cols) * h);
        imageops::replace(&mut pixels, &frame?, x.into(), y.into());
    }
    let bytes = encode::png(&pixels, CompressionType::Fast)?;
    ensure!(
        bytes.len() as u64 <= cli::MAX_OUTPUT,
        "sprite sheet exceeds 64 MiB"
    );
    drop(pixels);
    ensure!(
        input::decode_png(&bytes)?.pixels.dimensions() == (width, height),
        "sheet verification failed"
    );
    Ok((
        Payload::File(bytes),
        Layout {
            sheet_cols: cols,
            sheet_rows: rows,
            sheet_width: width,
            sheet_height: height,
        },
    ))
}

#[derive(Default)]
struct Capped(Vec<u8>);
impl Write for Capped {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.0.len() + bytes.len() > cli::MAX_OUTPUT as usize {
            return Err(io::Error::other("APNG exceeds 64 MiB"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) fn apng(
    (w, h): (u32, u32),
    images: impl Iterator<Item = Result<RgbaImage>>,
    times: &[u32],
    plays: u16,
) -> Result<Payload> {
    let mut encoded = Capped::default();
    let mut enc = png::Encoder::new(&mut encoded, w, h);
    enc.set_color(png::ColorType::Rgba);
    enc.set_animated(times.len() as u32, plays.into())?;
    enc.set_compression(png::Compression::Fast);
    enc.set_blend_op(png::BlendOp::Source)?;
    let mut writer = enc.write_header()?;
    for (frame, ms) in images.zip(times) {
        writer.set_frame_delay(*ms as u16, 1000)?;
        writer.write_image_data(&frame?)?;
    }
    writer.finish()?;
    let mut decoder = png::Decoder::new(Cursor::new(&encoded.0));
    decoder.ignore_checksums(false);
    let mut reader = decoder.read_info()?;
    let control = reader
        .info()
        .animation_control
        .context("missing APNG animation control")?;
    ensure!(
        control.num_frames as usize == times.len() && control.num_plays == u32::from(plays),
        "APNG loop verification failed"
    );
    let mut pixels = vec![0; (w * h * 4) as usize];
    for &ms in times {
        let frame = reader.next_frame(&mut pixels)?;
        let f = reader
            .info()
            .frame_control
            .context("missing APNG frame control")?;
        ensure!(
            (frame.width, frame.height) == (w, h)
                && f.delay_den == 1000
                && u32::from(f.delay_num) == ms
                && f.blend_op == png::BlendOp::Source,
            "APNG verification failed"
        );
    }
    reader.finish()?;
    Ok(Payload::File(encoded.0))
}
