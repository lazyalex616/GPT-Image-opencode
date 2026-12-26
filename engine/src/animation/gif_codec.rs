use std::{
    io::{Cursor, Seek},
    num::NonZeroU64,
};

use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use gif::{DecodeOptions, DisposalMethod, Encoder, Frame, MemoryLimit, Repeat};
use image::{RgbaImage, codecs::png::CompressionType};
use serde::Serialize;

use super::{MAX_MS, check_canvas};
use crate::cli::MAX_OUTPUT;

pub(super) fn encode(
    (w, h): (u32, u32),
    images: impl Iterator<Item = Result<RgbaImage>>,
    times: &[u32],
    plays: u16,
) -> Result<Vec<u8>> {
    let mut writer = Encoder::new(Vec::new(), w as u16, h as u16, &[])?;
    match plays {
        0 => writer.set_repeat(Repeat::Infinite)?,
        1 => {} // Missing loop extension signals a single play.
        n => writer.set_repeat(Repeat::Finite(n - 1))?,
    }
    for (image, &ms) in images.zip(times) {
        let mut image = image?;
        // GIF has a single transparent palette index. Use a deterministic
        // binary mask even on translucent pixels created during resampling.
        for p in image.pixels_mut() {
            if p[3] < 128 { p.0 = [0; 4] } else { p[3] = 255 }
        }
        let mut frame = Frame::from_rgba_speed(w as u16, h as u16, &mut image, 10);
        frame.delay = (ms / 10) as u16;
        frame.dispose = DisposalMethod::Background;
        writer.write_frame(&frame)?;
        ensure!(
            writer.get_ref().len() < MAX_OUTPUT as usize,
            "GIF exceeds 64 MiB"
        );
    }
    Ok(writer.into_inner()?)
}

pub(super) struct Verified {
    pub size: (u32, u32),
    pub times: Vec<u32>,
    pub once: bool,
    pub plays: u32,
    pub transparent: bool,
}

fn decoder(data: &[u8], headers_only: bool) -> Result<gif::Decoder<Cursor<&[u8]>>> {
    ensure!(
        data.starts_with(b"GIF89a") || data.starts_with(b"GIF87a"),
        "invalid GIF signature"
    );
    ensure!(data.last() == Some(&0x3b), "missing GIF trailer");
    let mut options = DecodeOptions::new();
    options.skip_frame_decoding(headers_only);
    options.check_frame_consistency(true);
    options.check_lzw_end_code(true);
    options.set_memory_limit(MemoryLimit::Bytes(
        NonZeroU64::new(16 * 1024 * 1024).unwrap(),
    ));
    Ok(options.read_info(Cursor::new(data))?)
}

// Decode each indexed frame so invalid palette references are rejected.
// A provider response must also contain a visible change, including when it
// expresses that change with a partial frame or a disposal operation.
pub(super) fn validate(
    data: &[u8],
    require_motion: bool,
    mut observe: impl FnMut(usize, &RgbaImage) -> Result<()>,
) -> Result<Verified> {
    let mut reader = decoder(data, false)?;
    let mut has_transparency = false;
    let size = (u32::from(reader.width()), u32::from(reader.height()));
    check_canvas(size, 2)?;
    let mut pixels = Vec::new();
    let mut canvas = RgbaImage::new(size.0, size.1);
    let mut first = None;
    let mut changed = !require_motion;
    let mut times = Vec::new();
    let mut total = 0;
    while let Some(frame) = reader.next_frame_info()? {
        check_canvas(size, (times.len() + 1).max(2))?;
        ensure!(
            frame.delay > 0 && !frame.needs_user_input,
            "expected positive, automatic GIF frame delays"
        );
        let ms = u32::from(frame.delay) * 10;
        total += ms;
        ensure!(total <= MAX_MS, "GIF exceeds 60 seconds");
        times.push(ms);
        let (w, h) = (usize::from(frame.width), usize::from(frame.height));
        let (x, y) = (usize::from(frame.left), usize::from(frame.top));
        let (transparent, dispose) = (frame.transparent, frame.dispose);
        let stride = size.0 as usize;
        ensure!(
            w > 0 && h > 0 && x + w <= stride && y + h <= size.1 as usize,
            "invalid GIF frame bounds"
        );
        // Check the cumulative decode budget before decompressing this frame.
        pixels.resize(w * h, 0);
        reader.read_into_buffer(&mut pixels)?;
        // read_into_buffer stops once all expected pixels are present. The
        // next sub-block can still contain the LZW end code. Drain to DataEnd
        // with space for one more pixel, rejecting excess data.
        ensure!(!reader.fill_buffer(&mut [0])?, "too much GIF pixel data");
        let palette = reader.palette()?;
        let colors = palette.len() / 3;
        ensure!(
            transparent.is_none_or(|c| usize::from(c) < colors),
            "invalid GIF transparency index"
        );
        ensure!(
            pixels.iter().all(|&p| usize::from(p) < colors),
            "invalid GIF palette index"
        );
        let restore = (dispose == DisposalMethod::Previous).then(|| {
            image::imageops::crop_imm(&canvas, x as u32, y as u32, w as u32, h as u32).to_image()
        });
        for (row, indices) in pixels.chunks_exact(w).enumerate() {
            for (dx, &index) in indices.iter().enumerate() {
                if Some(index) != transparent {
                    let at = usize::from(index) * 3;
                    canvas[((x + dx) as u32, (y + row) as u32)] =
                        image::Rgba([palette[at], palette[at + 1], palette[at + 2], 255]);
                }
            }
        }
        if !changed {
            if let Some(previous) = &first {
                changed = *previous != canvas;
                if changed {
                    first = None;
                }
            } else {
                first = Some(canvas.clone())
            }
        }
        // An indexed transparent pixel can reveal an opaque previous frame.
        // Measure the displayed canvas before disposal, including partial frames.
        has_transparency = has_transparency || canvas.pixels().any(|p| p[3] != 255);
        observe(times.len() - 1, &canvas)?;
        if let Some(previous) = restore {
            image::imageops::replace(&mut canvas, &previous, x as i64, y as i64);
        } else if dispose == DisposalMethod::Background {
            for row in y..y + h {
                let pos = row * stride + x;
                canvas.as_mut()[4 * pos..4 * (pos + w)].fill(0);
            }
        }
    }
    let plays = match reader.repeat() {
        Repeat::Infinite => 0,
        Repeat::Finite(n) => u32::from(n) + 1,
    };
    let once = reader.repeat() == Repeat::Finite(0);
    ensure!(
        reader.into_inner().stream_position()? == data.len() as u64,
        "trailing bytes after GIF trailer"
    );
    check_canvas(size, times.len())?;
    ensure!(changed, "GIF has no visible frame changes");
    Ok(Verified {
        size,
        times,
        once,
        plays,
        transparent: has_transparency,
    })
}

const JSON_LIMIT: usize = 8 * 1024 * 1024;

#[derive(Serialize)]
pub(super) struct References {
    images: Vec<String>,
}

impl References {
    fn push_png(&mut self, png: &[u8]) -> Result<()> {
        // Base64 never needs JSON escaping. Include the quotes and commas
        // and the trailing newline from emit() before allocating a string.
        let fixed = b"{\"images\":[]}\n".len() + 2 + 3 * self.images.len();
        let used = self.images.iter().map(String::len).sum::<usize>();
        ensure!(
            fixed + used + png.len().div_ceil(3) * 4 <= JSON_LIMIT,
            "GIF reference PNGs exceed 8 MiB JSON limit"
        );
        self.images.push(STANDARD.encode(png));
        Ok(())
    }
}

// GIF has no header frame count. Scan compressed blocks without decoding
// pixels, then decode once from the same bounded input. Never retain a
// timeline of full-size frames or write partial output on a late failure.
pub(super) fn references(data: &[u8]) -> Result<References> {
    let count = {
        let mut reader = decoder(data, true)?;
        let size = (u32::from(reader.width()), u32::from(reader.height()));
        let mut count = 0;
        while reader.next_frame_info()?.is_some() {
            count += 1;
            check_canvas(size, count.max(2))?;
        }
        check_canvas(size, count)?;
        count
    };
    let selected = [0, count / 2, count - 1];
    let mut refs = References {
        images: Vec::with_capacity(3),
    };
    let checked = validate(data, false, |index, canvas| {
        if selected.contains(&index) {
            refs.push_png(&crate::encode::png(canvas, CompressionType::Default)?)?;
        }
        Ok(())
    })?;
    ensure!(
        checked.times.len() == count && refs.images.len() == count.min(3),
        "inconsistent GIF frame count"
    );
    Ok(refs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reference_budget_accounts_for_json_framing_and_base64_padding() {
        let mut refs = References { images: vec![] };
        let near_limit = vec![0; (JSON_LIMIT - 16) / 4 * 3];
        refs.push_png(&near_limit).unwrap();
        assert_eq!(serde_json::to_vec(&refs).unwrap().len() + 1, JSON_LIMIT);
        assert!(refs.push_png(&[1]).is_err());
        assert_eq!(refs.images.len(), 1);
        let mut refs = References { images: vec![] };
        refs.push_png(&[1, 2]).unwrap();
        refs.push_png(&[3]).unwrap();
        assert!(refs.push_png(&near_limit).is_err());
    }
}
