use crate::{cli, encode, input, output, transform};
use anyhow::{Result, ensure};
use image::{Rgba, RgbaImage, imageops};
use serde::Deserialize;
use std::{
    io,
    path::{Path, PathBuf},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    inputs: Vec<PathBuf>,
    out: Option<PathBuf>,
    cols: Option<u32>,
    cell: Option<u32>,
    preview: Option<u32>,
}

pub fn columns(count: u32) -> u32 {
    (1..=16).find(|i| i * i >= count).unwrap_or(16)
}

// Prefer the original square layout. A long narrow strip or a padded
// last row may exceed the static image limits in only one arrangement.
// Choose the nearest legal column count without rescaling any cell.
pub fn fitted_columns(count: u32, (w, h): (u32, u32)) -> u32 {
    let preferred = columns(count);
    (1..=16)
        .filter(|&n| cli::check_dimensions((n * w, count.div_ceil(n) * h)).is_ok())
        .min_by_key(|&n| n.abs_diff(preferred))
        .unwrap_or(preferred)
}

pub struct Board {
    image: RgbaImage,
    cell: u32,
    cols: u32,
}

impl Board {
    pub fn new(n: u32, cols: Option<u32>, cell: u32) -> Result<Self> {
        ensure!((16..=512).contains(&cell), "contact cell must be 16..512");
        let cols = cols.unwrap_or_else(|| fitted_columns(n, (cell, cell)));
        ensure!((1..=16).contains(&cols), "contact columns must be 1..16");
        let (w, h) = (cell * cols, cell * n.div_ceil(cols));
        cli::check_dimensions((w, h))?;
        let image = RgbaImage::from_fn(w, h, |x, y| {
            let l = if (x / 8 + y / 8) % 2 == 0 { 223 } else { 246 };
            Rgba([l, l, l, 255])
        });
        Ok(Self { image, cell, cols })
    }

    pub fn add(&mut self, index: u32, pixels: &RgbaImage) -> Result<()> {
        let (w, h) = pixels.dimensions();
        let edge = self.cell - 4;
        let scale = |v: u32| ((v * edge + w.max(h) / 2) / w.max(h)).max(1);
        let size = (scale(w), scale(h));
        let thumb = transform::resize(pixels, size, false)?;
        let x = index % self.cols * self.cell + (self.cell - size.0) / 2;
        let y = index / self.cols * self.cell + (self.cell - size.1) / 2;
        imageops::overlay(&mut self.image, &thumb, x.into(), y.into());
        Ok(())
    }

    pub fn preview(&self, edge: u32) -> Result<Option<String>> {
        encode::preview(&self.image, edge)
    }
}

pub fn create() -> Result<output::Report> {
    let req: Request =
        serde_json::from_slice(&input::read_bounded(io::stdin().lock(), 1024 * 1024)?)?;
    let n = req.inputs.len() as u32;
    ensure!((1..=240).contains(&n), "expected 1..240 inputs");
    let preview = req.preview.unwrap_or(256);
    ensure!(preview <= 256, "contact preview must be 0..256");
    if let Some(out) = &req.out {
        ensure!(
            out.is_absolute() && cli::Format::from_path(out)? == cli::Format::Png,
            "expected absolute .png destination"
        );
    }
    let mut board = Board::new(n, req.cols, req.cell.unwrap_or(128))?;
    let mut remaining = 256 * 1024 * 1024;
    for (i, file) in req.inputs.iter().enumerate() {
        ensure!(
            file.is_absolute() && file.is_file(),
            "expected absolute file input"
        );
        let bytes = input::read(file)?;
        ensure!(bytes.len() <= remaining, "contact inputs exceed 256 MiB");
        remaining -= bytes.len();
        let image = input::decode(&bytes)?.oriented();
        board.add(i as u32, &image)?;
    }
    let bytes = encode::png(&board.image, image::codecs::png::CompressionType::Fast)?;
    ensure!(
        bytes.len() as u64 <= cli::MAX_OUTPUT,
        "contact sheet exceeds 64 MiB"
    );
    let frame = if req.out.is_some() {
        // Re-validate every exported file before publication.
        drop(board);
        input::decode_png(&bytes)?
    } else {
        // A preview-only board is already in lossless RGBA form.
        input::Frame {
            pixels: board.image,
            alpha: true,
            orientation: image::metadata::Orientation::NoTransforms,
            format: cli::Format::Png,
        }
    };
    let report = output::Report::new(
        req.out.as_deref().unwrap_or(Path::new("-")),
        &bytes,
        frame,
        preview,
    )?;
    if req.out.is_some() {
        report.save(&bytes)
    } else {
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn column_fallback_only_changes_unusable_defaults() {
        // 9x8 cells at 500x500 exceed the canvas limit. 11x6 fits.
        assert_eq!(fitted_columns(66, (500, 500)), 11);
        assert_eq!(fitted_columns(66, (128, 128)), 9);
        assert_eq!(fitted_columns(240, (8, 8)), 16);
        assert_eq!(fitted_columns(100, (2048, 2)), 7);
        assert!(Board::new(66, Some(9), 500).is_err());
    }
}
