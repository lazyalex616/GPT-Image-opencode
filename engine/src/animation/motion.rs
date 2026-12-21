use crate::{contact, review, transform};
use anyhow::{Result, ensure};
use image::RgbaImage;
use serde::Serialize;

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Motion {
    duplicates: Vec<usize>,
    jumps: Vec<usize>,
    missing: Vec<usize>,
    loop_seam: bool,
}

#[derive(Default)]
pub(super) struct Review {
    edge: u32,
    thumbs: Vec<RgbaImage>,
    expected: Option<usize>,
    first: Option<Sample>,
    previous: Option<Sample>,
    deltas: Vec<f64>,
    signals: Motion,
}

#[derive(Clone)]
struct Sample {
    rgba: Vec<u8>,
    center: Option<(f64, f64)>,
    blank: bool,
}

impl Sample {
    fn new(frame: &RgbaImage) -> Result<Self> {
        const SIDE: u32 = 24;
        let tiny = transform::resize(frame, (SIDE, SIDE), false)?;
        let mut rgba = Vec::with_capacity(tiny.len());
        let mut lo = [255; 4];
        let mut hi = [0; 4];
        let corner = tiny[(0, 0)];
        let (mut count, mut sx, mut sy) = (0, 0, 0);
        for (x, y, p) in tiny.enumerate_pixels() {
            let [r, g, b] = review::composite(p.0);
            let pixel = [r, g, b, p[3]];
            for c in 0..4 {
                lo[c] = lo[c].min(pixel[c]);
                hi[c] = hi[c].max(pixel[c]);
            }
            rgba.extend_from_slice(&pixel);
            // A center shift catches even a small subject jumping across
            // a large, mostly static background. Ignore full-bleed frames.
            let foreground = if corner[3] < 32 {
                p[3] > 80
            } else {
                p[3] > 80
                    && p.0[..3]
                        .iter()
                        .zip(corner.0)
                        .any(|(&c, b)| c.abs_diff(b) > 42)
            };
            if foreground {
                count += 1;
                sx += x;
                sy += y
            }
        }
        let center = if (2..SIDE * SIDE * 3 / 4).contains(&count) {
            let scale = f64::from(count * SIDE);
            Some((f64::from(sx) / scale, f64::from(sy) / scale))
        } else {
            None
        };
        let blank = hi[3] < 12 || hi.iter().zip(lo).all(|(&max, min)| max - min <= 4);
        Ok(Self {
            rgba,
            center,
            blank,
        })
    }

    fn distance(&self, other: &Self) -> f64 {
        let difference = self
            .rgba
            .iter()
            .zip(&other.rgba)
            .map(|(x, y)| u32::from(x.abs_diff(*y)))
            .sum::<u32>();
        let delta = difference as f64 / (self.rgba.len() as f64 * 255.0);
        match (self.center, other.center) {
            (Some((x, y)), Some((a, b))) => delta.max((x - a).hypot(y - b)),
            _ => delta,
        }
    }
}

impl Review {
    pub(super) fn new(edge: u32) -> Result<Self> {
        ensure!(edge <= 256, "animation preview must be 0..256");
        Ok(Self {
            edge,
            ..Self::default()
        })
    }

    pub(super) fn expect_frames(&mut self, frames: usize) {
        self.expected = Some(frames);
    }

    pub(super) fn observe(&mut self, frame: &RgbaImage) -> Result<()> {
        // Keep diagnostics identical whether the caller requests a preview or not.
        let thumb = transform::thumbnail(frame, 88)?;
        let sample = Sample::new(&thumb)?;
        let index = if self.first.is_none() {
            1
        } else {
            self.deltas.len() + 2
        };
        if sample.blank {
            self.signals.missing.push(index)
        }
        if let Some(previous) = &self.previous {
            let d = previous.distance(&sample);
            if d == 0.0 {
                self.signals.duplicates.push(index)
            }
            self.deltas.push(d);
        } else {
            self.first = Some(sample.clone());
        }
        self.previous = Some(sample);
        // A known-length animation only needs the nine uniformly spaced
        // thumbnails used by finish(). A provider GIF has no frame count.
        let selected = self.expected.is_none_or(|n| {
            n <= 9 || (self.thumbs.len() < 9 && index - 1 == self.thumbs.len() * (n - 1) / 8)
        });
        if self.edge > 0 && selected {
            self.thumbs.push(thumb.into_owned())
        }
        Ok(())
    }

    pub(super) fn finish(mut self, once: bool) -> Result<(Motion, Option<String>)> {
        ensure!(!self.deltas.is_empty(), "at least two frames required");
        let mut sorted = self.deltas.clone();
        sorted.sort_by(f64::total_cmp);
        let median = sorted[(sorted.len() - 1) / 2];
        let threshold = (median * 3.0 + 0.04).clamp(0.12, 0.36);
        for (i, &d) in self.deltas.iter().enumerate() {
            if d > threshold {
                self.signals.jumps.push(i + 2)
            }
        }
        self.signals.loop_seam = !once
            && self
                .first
                .zip(self.previous)
                .is_some_and(|(a, b)| a.distance(&b) > threshold);
        if self.signals.missing.len() == self.deltas.len() + 1 {
            self.signals.missing.clear();
        }
        let preview = if self.edge > 0 {
            let n = self.thumbs.len().min(9) as u32;
            ensure!(n >= 2, "missing animation preview frames");
            let cols = contact::columns(n);
            let mut board = contact::Board::new(n, Some(cols), self.edge.div_ceil(cols).max(16))?;
            for i in 0..n {
                let at = i as usize * (self.thumbs.len() - 1) / (n - 1) as usize;
                board.add(i, &self.thumbs[at])?;
            }
            board.preview(self.edge)?
        } else {
            None
        };
        Ok((self.signals, preview))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_known_frame_count_keeps_only_visible_tiles_and_preserves_motion() {
        for count in [2, 9, 10, 29, 240] {
            let mut original = Review::new(128).unwrap();
            let mut bounded = Review::new(128).unwrap();
            bounded.expect_frames(count);
            for i in 0..count {
                let frame = RgbaImage::from_pixel(7, 5, image::Rgba([i as u8, 60, 120, 255]));
                bounded.observe(&frame).unwrap();
                original.observe(&frame).unwrap();
            }
            assert_eq!(bounded.thumbs.len(), count.min(9));
            assert_eq!(
                serde_json::to_vec(&bounded.finish(false).unwrap()).unwrap(),
                serde_json::to_vec(&original.finish(false).unwrap()).unwrap()
            );
        }
    }
}
