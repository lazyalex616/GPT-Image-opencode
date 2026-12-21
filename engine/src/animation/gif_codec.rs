use std::{
    io::{Cursor, Seek},
    num::NonZeroU64,
};

use anyhow::{Result, ensure};
use gif::{DecodeOptions, DisposalMethod, Encoder, Frame, MemoryLimit, Repeat};
use image::RgbaImage;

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
}

// Decode each indexed frame so invalid palette references are rejected.
// A provider response must also contain a visible change, including when it
// expresses that change with a partial frame or a disposal operation.
pub(super) fn validate(
    data: &[u8],
    require_motion: bool,
    review: &mut super::motion::Review,
) -> Result<Verified> {
    ensure!(
        data.starts_with(b"GIF89a") || data.starts_with(b"GIF87a"),
        "invalid GIF signature"
    );
    ensure!(data.last() == Some(&0x3b), "missing GIF trailer");
    let mut options = DecodeOptions::new();
    options.check_frame_consistency(true);
    options.check_lzw_end_code(true);
    options.set_memory_limit(MemoryLimit::Bytes(
        NonZeroU64::new(16 * 1024 * 1024).unwrap(),
    ));
    let mut reader = options.read_info(Cursor::new(data))?;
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
        let restore = (dispose == DisposalMethod::Previous).then(|| canvas.clone());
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
                changed = *previous != canvas
            } else {
                first = Some(canvas.clone())
            }
        }
        review.observe(&canvas)?;
        if let Some(previous) = restore {
            canvas = previous
        } else if dispose == DisposalMethod::Background {
            for row in y..y + h {
                let pos = row * stride + x;
                canvas.as_mut()[4 * pos..4 * (pos + w)].fill(0);
            }
        }
    }
    let once = reader.repeat() == Repeat::Finite(0);
    ensure!(
        reader.into_inner().stream_position()? == data.len() as u64,
        "trailing bytes after GIF trailer"
    );
    check_canvas(size, times.len())?;
    ensure!(changed, "GIF has no visible frame changes");
    Ok(Verified { size, times, once })
}
