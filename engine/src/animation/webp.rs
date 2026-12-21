use std::io::Cursor;

use anyhow::{Context, Result, ensure};
use image::RgbaImage;

use crate::{cli::MAX_OUTPUT, encode};

/// RFC 9649, section 2.7.1.1. Each ANMF replaces the entire canvas with a
/// lossless VP8L frame. This deliberately preserves repetitions, loop timing
/// and frame counts instead of coalescing identical neighboring images.
pub(super) fn encode(
    (width, height): (u32, u32),
    images: impl Iterator<Item = Result<RgbaImage>>,
    times: &[u32],
    repeats: u16,
) -> Result<Vec<u8>> {
    let mut data = b"RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\x02\0\0\0".to_vec();
    data.extend_from_slice(&(width - 1).to_le_bytes()[..3]);
    data.extend_from_slice(&(height - 1).to_le_bytes()[..3]);
    data.extend_from_slice(b"ANIM\x06\0\0\0\0\0\0\0");
    let loops = if repeats == 0 { 0 } else { repeats + 1 };
    data.extend_from_slice(&loops.to_le_bytes());
    for (frame, &ms) in images.zip(times) {
        let frame = frame?;
        if frame.pixels().any(|p| p[3] != 255) {
            data[20] |= 0x10;
        }
        let still = encode::webp(&frame, None)?;
        ensure!(
            still.get(12..16) == Some(b"VP8L") && still.len() % 2 == 0,
            "expected a single lossless VP8L chunk"
        );
        let chunk = &still[12..];
        let size = 16 + chunk.len();
        ensure!(
            data.len() + 8 + size <= MAX_OUTPUT as usize,
            "animated WebP exceeds 64 MiB"
        );
        data.extend_from_slice(b"ANMF");
        data.extend_from_slice(&(size as u32).to_le_bytes());
        data.extend_from_slice(&[0; 6]); // x=0, y=0
        data.extend_from_slice(&(width - 1).to_le_bytes()[..3]);
        data.extend_from_slice(&(height - 1).to_le_bytes()[..3]);
        data.extend_from_slice(&ms.to_le_bytes()[..3]);
        data.push(2); // No blending, do not dispose.
        data.extend_from_slice(chunk);
    }
    let riff_size = (data.len() - 8) as u32;
    data[4..8].copy_from_slice(&riff_size.to_le_bytes());

    let mut reader = image_webp::WebPDecoder::new(Cursor::new(&data))?;
    ensure!(
        reader.is_animated()
            && reader.dimensions() == (width, height)
            && reader.num_frames() as usize == times.len(),
        "animated WebP verification failed"
    );
    let mut buf = vec![
        0;
        reader
            .output_buffer_size()
            .context("invalid WebP buffer size")?
    ];
    for &ms in times {
        ensure!(reader.read_frame(&mut buf)? == ms, "WebP duration mismatch");
    }
    Ok(data)
}
