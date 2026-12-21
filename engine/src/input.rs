use std::{
    fs::File,
    io::{self, Cursor, Read},
    path::Path,
};

use anyhow::{Context, Result, bail, ensure};
use image::{
    DynamicImage, ImageDecoder, ImageFormat, RgbaImage,
    codecs::{jpeg::JpegDecoder, webp::WebPDecoder},
    metadata::Orientation,
};

use crate::cli::{Format, MAX_EDGE, check_dimensions};

const MAX_INPUT: u64 = 32 * 1024 * 1024;
const MAX_DECODE: usize = 128 * 1024 * 1024;

pub struct Frame {
    pub pixels: RgbaImage,
    pub format: Format,
    pub alpha: bool,
    pub orientation: Orientation,
}

impl Frame {
    pub fn oriented(self) -> RgbaImage {
        let mut image = DynamicImage::ImageRgba8(self.pixels);
        image.apply_orientation(self.orientation);
        image.into_rgba8()
    }
}

pub fn read(path: &Path) -> Result<Vec<u8>> {
    if path == Path::new("-") {
        return read_bounded(io::stdin().lock(), MAX_INPUT);
    }
    let file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let meta = file.metadata()?;
    ensure!(meta.is_file(), "expected a regular file");
    ensure!(meta.len() <= MAX_INPUT, "image exceeds {MAX_INPUT} bytes");
    read_bounded(file, MAX_INPUT)
}

pub(crate) fn read_bounded(source: impl Read, limit: u64) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    source.take(limit + 1).read_to_end(&mut data)?;
    ensure!(data.len() as u64 <= limit, "image exceeds {limit} bytes");
    ensure!(!data.is_empty(), "empty image");
    Ok(data)
}

pub fn decode(data: &[u8]) -> Result<Frame> {
    match image::guess_format(data)? {
        ImageFormat::Png => decode_png(data),
        ImageFormat::Jpeg => {
            ensure!(data.ends_with(&[0xff, 0xd9]), "missing JPEG end marker");
            decode_photo(JpegDecoder::new(Cursor::new(data))?, Format::Jpeg)
        }
        ImageFormat::WebP => {
            let len = u32::from_le_bytes(data[4..8].try_into()?);
            ensure!(
                u64::from(len) + 8 == data.len() as u64,
                "invalid WebP length"
            );
            let decoder = WebPDecoder::new(Cursor::new(data))?;
            ensure!(!decoder.has_animation(), "animated WebP is not supported");
            decode_photo(decoder, Format::Webp)
        }
        _ => bail!("only static PNG, JPEG and WebP images are supported"),
    }
}

fn decode_photo(mut decoder: impl ImageDecoder, format: Format) -> Result<Frame> {
    check_dimensions(decoder.dimensions())?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_EDGE);
    limits.max_image_height = Some(MAX_EDGE);
    limits.max_alloc = Some(MAX_DECODE as u64);
    decoder.set_limits(limits)?;
    let alpha = decoder.color_type().has_alpha();
    let orientation = decoder.orientation()?;
    let pixels = DynamicImage::from_decoder(decoder)?.into_rgba8();
    Ok(Frame {
        pixels,
        format,
        alpha,
        orientation,
    })
}

/// Decode pixels and finish the chunk stream. Reading just IHDR or just the
/// first frame would leave a corrupt checksum or a missing IEND undetected.
pub fn decode_png(data: &[u8]) -> Result<Frame> {
    let mut src = Cursor::new(data);
    let mut options = png::DecodeOptions::default();
    options.set_ignore_checksums(false);
    options.set_skip_ancillary_crc_failures(false);
    let mut decoder = png::Decoder::new_with_options(&mut src, options);
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.set_limits(png::Limits { bytes: MAX_DECODE });
    decoder.set_transformations(png::Transformations::EXPAND);
    let header = decoder.read_header_info()?;
    check_dimensions((header.width, header.height))?;
    let mut reader = decoder.read_info()?;
    ensure!(
        reader.info().animation_control.is_none(),
        "animated PNG is not supported"
    );
    let size = reader
        .output_buffer_size()
        .context("invalid PNG buffer size")?;
    ensure!(size <= MAX_DECODE, "PNG decode buffer exceeds limit");
    let mut raw = vec![0; size];
    let frame = reader.next_frame(&mut raw)?;
    reader.finish()?;
    let orientation = reader
        .info()
        .exif_metadata
        .as_deref()
        .and_then(Orientation::from_exif_chunk)
        .unwrap_or(Orientation::NoTransforms);
    drop(reader);
    ensure!(
        src.position() == data.len() as u64,
        "trailing data after PNG end marker"
    );

    let channels = frame.color_type.samples();
    let alpha = matches!(
        frame.color_type,
        png::ColorType::Rgba | png::ColorType::GrayscaleAlpha
    );
    if frame.bit_depth == png::BitDepth::Sixteen {
        // Preserve even tiny non-opaque alpha in the 8-bit inspection view.
        // The save command always keeps the original full-precision bytes.
        for i in 0..raw.len() / 2 {
            let value = u16::from_be_bytes([raw[i * 2], raw[i * 2 + 1]]);
            let scale = ((u32::from(value) + 128) / 257) as u8;
            raw[i] = if alpha && (i + 1) % channels == 0 && (1..u16::MAX).contains(&value) {
                scale.clamp(1, 254)
            } else {
                scale
            };
        }
        raw.truncate(raw.len() / 2);
    }
    let (w, h) = (frame.width, frame.height);
    let pixels = match frame.color_type {
        png::ColorType::Rgba => RgbaImage::from_raw(w, h, raw).context("invalid RGBA data")?,
        png::ColorType::Rgb => DynamicImage::ImageRgb8(
            image::RgbImage::from_raw(w, h, raw).context("invalid RGB data")?,
        )
        .into_rgba8(),
        png::ColorType::Grayscale => DynamicImage::ImageLuma8(
            image::GrayImage::from_raw(w, h, raw).context("invalid grayscale data")?,
        )
        .into_rgba8(),
        png::ColorType::GrayscaleAlpha => DynamicImage::ImageLumaA8(
            image::GrayAlphaImage::from_raw(w, h, raw).context("invalid grayscale alpha data")?,
        )
        .into_rgba8(),
        png::ColorType::Indexed => bail!("PNG palette did not expand"),
    };
    Ok(Frame {
        pixels,
        format: Format::Png,
        alpha,
        orientation,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stdin_bound_is_enforced_inclusively() {
        assert_eq!(read_bounded(&b"abcd"[..], 4).unwrap(), b"abcd");
        assert!(read_bounded(&b"abcde"[..], 4).is_err());
        assert!(read_bounded(&b""[..], 4).is_err());
    }
}
