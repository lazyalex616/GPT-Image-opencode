use std::path::Path;

use super::grid::{self, Grid};
use anyhow::{Result, bail, ensure};
use image::{RgbaImage, imageops};

use super::{MAX_EDGE, MAX_FRAMES, Request};
use crate::{input, transform};

const MAX_TOTAL_BYTES: u64 = 256 * 1024 * 1024;

fn load(path: &Path, remaining: &mut u64) -> Result<RgbaImage> {
    let bytes = input::read(path)?;
    ensure!(
        bytes.len() as u64 <= *remaining,
        "animation read budget exceeded"
    );
    *remaining -= bytes.len() as u64;
    Ok(input::decode(&bytes)?.oriented())
}

pub(super) struct Source<'a> {
    req: &'a Request,
    first: RgbaImage,
    remaining: u64,
    grid: (u32, u32),
    pub(super) detected: Option<Grid>,
    inset: u32,
    size: (u32, u32),
    key: Option<[u8; 3]>,
}

impl<'a> Source<'a> {
    pub(super) fn open(req: &'a Request) -> Result<Self> {
        let auto = req.auto_grid.unwrap_or(false);
        ensure!(
            !auto || (req.sheet.is_some() && req.cols.is_none() && req.rows.is_none()),
            "autoGrid requires a sheet without explicit rows or columns"
        );
        let (files, grid) = match (&req.sheet, &req.inputs) {
            (Some(sheet), None) if auto => (std::slice::from_ref(sheet), (1, 1)),
            (Some(sheet), None) => {
                let (Some(c), Some(r)) = (req.cols, req.rows) else {
                    bail!("sheet requires cols and rows")
                };
                super::check_grid(c, r)?;
                (std::slice::from_ref(sheet), (c, r))
            }
            (None, Some(files)) => {
                ensure!(
                    req.cols.is_none() && req.rows.is_none(),
                    "grid arguments apply only to sheets"
                );
                ensure!(
                    (2..=MAX_FRAMES).contains(&files.len()),
                    "expected 2..240 input paths"
                );
                (files.as_slice(), (1, 1))
            }
            _ => bail!("choose a sheet or input files"),
        };
        let mut budget = MAX_TOTAL_BYTES;
        for file in files {
            ensure!(file.is_absolute(), "input paths must be absolute");
            let meta = file.metadata()?;
            ensure!(
                meta.is_file() && meta.len() > 0 && meta.len() <= 32 * 1024 * 1024,
                "expected nonempty regular files up to 32 MiB"
            );
            ensure!(meta.len() <= budget, "total input exceeds 256 MiB");
            budget -= meta.len();
        }
        let inset = req.inset.unwrap_or(0);
        ensure!(inset <= 40, "inset must be 0..40");
        let mut remaining = MAX_TOTAL_BYTES;
        let first = load(&files[0], &mut remaining)?;
        let detected = auto.then(|| grid::detect(&first)).transpose()?;
        let grid = detected.as_ref().map_or(grid, |g| (g.cols, g.rows));
        let (w, h) = detected
            .as_ref()
            .map_or((first.width() / grid.0, first.height() / grid.1), |g| {
                (g.cell_width, g.cell_height)
            });
        ensure!(
            w > inset * 2 && h > inset * 2,
            "grid or inset leaves an empty cell"
        );
        let (w, h) = (w - inset * 2, h - inset * 2);
        let size = if let Some(width) = req.width {
            ensure!((16..=MAX_EDGE).contains(&width), "width must be 16..2048");
            (width, ((width * h + w / 2) / w).max(1))
        } else {
            (w, h)
        };
        let key = if let Some(key) = &req.key {
            ensure!(
                key.starts_with('#')
                    && key.len() == 7
                    && key.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit),
                "key must be #RRGGBB"
            );
            let [_, r, g, b] = u32::from_str_radix(&key[1..], 16)?.to_be_bytes();
            Some([r, g, b])
        } else {
            None
        };
        Ok(Self {
            req,
            first,
            remaining,
            grid,
            detected,
            inset,
            size,
            key,
        })
    }

    pub(super) fn count(&self) -> usize {
        self.req
            .inputs
            .as_ref()
            .map_or((self.grid.0 * self.grid.1) as usize, Vec::len)
    }

    pub(super) fn size(&self) -> (u32, u32) {
        self.size
    }

    pub(super) fn render(&mut self, index: usize) -> Result<RgbaImage> {
        let image;
        let (x, y, source) = match &self.req.inputs {
            Some(paths) if index > 0 => {
                image = load(&paths[index], &mut self.remaining)?;
                ensure!(
                    image.dimensions() == self.first.dimensions(),
                    "all input images must have the same oriented size"
                );
                if self.inset == 0 {
                    return self.prepare(image);
                }
                (0, 0, &image)
            }
            _ => (
                index as u32 % self.grid.0,
                index as u32 / self.grid.0,
                &self.first,
            ),
        };
        let cut = |pos: u32, n: u32, len: u32| {
            let start = (pos * len + n / 2) / n;
            let end = ((pos + 1) * len + n / 2) / n;
            (start + self.inset, end - start - 2 * self.inset)
        };
        let ((left, w), (top, h)) = if let Some(g) = &self.detected {
            let ((l, width), (t, height)) = g.region(x, y);
            (
                (l + self.inset, width - 2 * self.inset),
                (t + self.inset, height - 2 * self.inset),
            )
        } else {
            (
                cut(x, self.grid.0, source.width()),
                cut(y, self.grid.1, source.height()),
            )
        };
        self.prepare(imageops::crop_imm(source, left, top, w, h).to_image())
    }

    fn prepare(&self, mut cell: RgbaImage) -> Result<RgbaImage> {
        if let Some(rgb) = self.key {
            let tolerance = u16::from(self.req.tolerance.unwrap_or(60));
            for pixel in cell.pixels_mut() {
                let distance = pixel
                    .0
                    .iter()
                    .zip(rgb)
                    .map(|(a, b)| u16::from(a.abs_diff(b)))
                    .sum::<u16>();
                if distance <= tolerance {
                    pixel.0 = [0; 4];
                }
            }
        }
        if self.req.center_alpha.unwrap_or(false) {
            cell = transform::align_alpha(cell, false);
        }
        if cell.dimensions() == self.size {
            Ok(cell)
        } else {
            transform::resize(&cell, self.size, false)
        }
    }
}
