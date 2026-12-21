use anyhow::{Result, bail, ensure};
use image::{
    DynamicImage, ExtendedColorType, ImageEncoder, RgbaImage,
    codecs::{
        jpeg::JpegEncoder,
        png::{CompressionType, FilterType, PngEncoder},
    },
};

use crate::cli::{Format, MAX_OUTPUT, Options};
use crate::transform;

pub(crate) fn png(pixels: &RgbaImage, compression: CompressionType) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    PngEncoder::new_with_quality(&mut bytes, compression, FilterType::Adaptive).write_image(
        pixels,
        pixels.width(),
        pixels.height(),
        ExtendedColorType::Rgba8,
    )?;
    Ok(bytes)
}

pub fn preview(pixels: &RgbaImage, edge: u32) -> Result<Option<String>> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    if edge == 0 {
        return Ok(None);
    }
    let thumb = transform::thumbnail(pixels, edge)?;
    Ok(Some(STANDARD.encode(png(&thumb, CompressionType::Fast)?)))
}

pub(crate) fn webp(pixels: &RgbaImage, quality: Option<u8>) -> Result<Vec<u8>> {
    use libwebp_sys::{WebPEncodeLosslessRGBA, WebPEncodeRGBA, WebPFree};

    let (w, h) = pixels.dimensions();
    crate::cli::check_dimensions((w, h))?;
    let (w, h) = (w as i32, h as i32);
    let mut ptr = std::ptr::null_mut();
    // SAFETY: RgbaImage owns at least w*h*4 packed bytes. Dimensions were
    // checked above. libwebp borrows them for this synchronous call and
    // returns an owned buffer whose length is the return value.
    let len = unsafe {
        match quality {
            Some(q) => WebPEncodeRGBA(pixels.as_ptr(), w, h, 4 * w, f32::from(q), &mut ptr),
            None => WebPEncodeLosslessRGBA(pixels.as_ptr(), w, h, 4 * w, &mut ptr),
        }
    };
    ensure!(!ptr.is_null(), "WebP encoding failed");
    // SAFETY: libwebp allocates this single buffer. Copy its contents into
    // a Rust Vec, then free exactly once with the matching allocator.
    let bytes = unsafe {
        let bytes = std::slice::from_raw_parts(ptr, len).to_vec();
        WebPFree(ptr.cast());
        bytes
    };
    ensure!(!bytes.is_empty(), "empty WebP output");
    Ok(bytes)
}

/// First try the requested quality. With a byte budget, search lower
/// qualities, always measuring the final encoding before allowing a save.
fn lossy(
    mut encode: impl FnMut(u8) -> Result<Vec<u8>>,
    start: u8,
    limit: usize,
) -> Result<Vec<u8>> {
    let mut quality = start;
    let (mut low, mut high) = (1, start);
    let mut best = None;
    while low <= high {
        let candidate = encode(quality)?;
        if candidate.len() <= limit {
            best = Some(candidate);
            low = quality + 1;
        } else {
            high = quality - 1;
        }
        quality = low + high.saturating_sub(low) / 2;
    }
    best.ok_or_else(|| anyhow::anyhow!("cannot meet {limit} byte limit at requested dimensions"))
}

pub fn convert(pixels: RgbaImage, format: Format, options: &Options) -> Result<Vec<u8>> {
    let limit = options.max_bytes.unwrap_or(MAX_OUTPUT) as usize;
    let quality = options.quality.unwrap_or(90);
    match format {
        Format::Png => {
            let compression = match options.quality {
                Some(q) => CompressionType::Level(1 + ((q as u16 - 1) * 8 / 99) as u8),
                None if options.max_bytes.is_some() => CompressionType::Best,
                None => CompressionType::Default,
            };
            let bytes = png(&pixels, compression)?;
            if bytes.len() > limit {
                bail!(
                    "lossless PNG is {} bytes, exceeds {limit} byte limit",
                    bytes.len()
                );
            }
            Ok(bytes)
        }
        Format::Jpeg => {
            let rgb = DynamicImage::ImageRgba8(pixels).into_rgb8();
            lossy(
                |q| {
                    let mut bytes = Vec::new();
                    JpegEncoder::new_with_quality(&mut bytes, q).encode(
                        &rgb,
                        rgb.width(),
                        rgb.height(),
                        ExtendedColorType::Rgb8,
                    )?;
                    Ok(bytes)
                },
                quality,
                limit,
            )
        }
        Format::Webp => {
            if options.quality.is_none() {
                let bytes = webp(&pixels, None)?;
                if bytes.len() <= limit {
                    return Ok(bytes);
                }
                ensure!(
                    options.max_bytes.is_some(),
                    "lossless WebP exceeds {limit} byte limit"
                );
            }
            lossy(|q| webp(&pixels, Some(q)), quality, limit)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compression_never_exceeds_budget_or_quality() {
        let encode = |q| Ok(vec![0; q as usize * 10]);
        assert_eq!(lossy(encode, 100, 602).unwrap().len(), 600);
        assert_eq!(lossy(encode, 50, 602).unwrap().len(), 500);
        assert_eq!(lossy(encode, 100, 10).unwrap().len(), 10);
        assert!(lossy(encode, 1, 9).is_err());
    }
}
