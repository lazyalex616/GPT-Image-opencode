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
    read_sized(file, MAX_INPUT, meta.len() as usize)
}

pub(crate) fn read_bounded(source: impl Read, limit: u64) -> Result<Vec<u8>> {
    read_sized(source, limit, 0)
}

fn read_sized(source: impl Read, limit: u64, expected: usize) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    if expected > 0 {
        // Leave space for a final EOF probe, retaining the hard cap if the file grows.
        data.try_reserve_exact(expected + 1)?;
    }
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
    let (color, depth) = reader.output_color_type();
    let (w, h) = (reader.info().width, reader.info().height);
    let alpha = matches!(color, png::ColorType::Rgba | png::ColorType::GrayscaleAlpha);
    let mut rgba = Vec::new();
    rgba.try_reserve_exact((w * h) as usize * 4)?;
    rgba.resize((w * h) as usize * 4, 0);
    if color == png::ColorType::Rgba && depth == png::BitDepth::Eight {
        reader.next_frame(&mut rgba)?;
    } else {
        // Expand one scanline directly into its final buffer. Only Adam7 needs
        // the decoder to assemble a second full frame before conversion.
        let stride = size / h as usize;
        let rows = rgba.chunks_exact_mut(w as usize * 4);
        if reader.info().interlaced {
            let mut raw = Vec::new();
            raw.try_reserve_exact(size)?;
            raw.resize(size, 0);
            reader.next_frame(&mut raw)?;
            for (row, dest) in raw.chunks_exact_mut(stride).zip(rows) {
                expand_row(row, dest, color, depth, alpha)?;
            }
        } else {
            let mut row = vec![0; stride];
            for dest in rows {
                ensure!(reader.read_row(&mut row)?.is_some(), "incomplete PNG");
                expand_row(&mut row, dest, color, depth, alpha)?;
            }
            ensure!(reader.read_row(&mut row)?.is_none(), "excess PNG rows");
        }
    }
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

    Ok(Frame {
        pixels: RgbaImage::from_raw(w, h, rgba).context("invalid RGBA data")?,
        format: Format::Png,
        alpha,
        orientation,
    })
}

fn expand_row(
    raw: &mut [u8],
    dest: &mut [u8],
    color: png::ColorType,
    depth: png::BitDepth,
    alpha: bool,
) -> Result<()> {
    let channels = color.samples();
    let bytes = if depth == png::BitDepth::Sixteen {
        // Preserve even tiny non-opaque alpha in the 8-bit inspection view.
        // The save command always keeps the original full-precision bytes.
        let len = raw.len() / 2;
        for i in 0..len {
            let value = u16::from_be_bytes([raw[i * 2], raw[i * 2 + 1]]);
            let scale = ((u32::from(value) + 128) / 257) as u8;
            raw[i] = if alpha && (i + 1) % channels == 0 && (1..u16::MAX).contains(&value) {
                scale.clamp(1, 254)
            } else {
                scale
            };
        }
        &raw[..len]
    } else {
        &raw[..]
    };
    let pixels = dest.as_chunks_mut::<4>().0.iter_mut();
    match color {
        png::ColorType::Rgba => dest.copy_from_slice(bytes),
        png::ColorType::Rgb => {
            for (pixel, rgb) in pixels.zip(bytes.as_chunks::<3>().0) {
                pixel.copy_from_slice(&[rgb[0], rgb[1], rgb[2], 255]);
            }
        }
        png::ColorType::Grayscale => {
            for (pixel, &luma) in pixels.zip(bytes) {
                pixel.copy_from_slice(&[luma, luma, luma, 255]);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for (pixel, pair) in pixels.zip(bytes.as_chunks::<2>().0) {
                pixel.copy_from_slice(&[pair[0], pair[0], pair[0], pair[1]]);
            }
        }
        png::ColorType::Indexed => bail!("PNG palette did not expand"),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expanded_rows_retain_color_and_partial_alpha_across_depths() {
        use png::{
            BitDepth::{Eight, Sixteen},
            ColorType::{Grayscale, GrayscaleAlpha, Rgb, Rgba},
        };
        for (color, depth, row, expected) in [
            (Grayscale, Eight, vec![12], [12, 12, 12, 255]),
            (GrayscaleAlpha, Eight, vec![78, 44], [78, 78, 78, 44]),
            (Rgb, Eight, vec![1, 2, 3], [1, 2, 3, 255]),
            (GrayscaleAlpha, Sixteen, vec![33, 33, 0, 1], [33, 33, 33, 1]),
            (Rgb, Sixteen, vec![9, 9, 10, 10, 11, 11], [9, 10, 11, 255]),
            (
                Rgba,
                Sixteen,
                vec![8, 8, 0, 0, 33, 33, 255, 254],
                [8, 0, 33, 254],
            ),
        ] {
            let mut encoded = Vec::new();
            {
                let mut encoder = png::Encoder::new(&mut encoded, 3, 2);
                encoder.set_color(color);
                encoder.set_depth(depth);
                let mut writer = encoder.write_header().unwrap();
                writer.write_image_data(&row.repeat(6)).unwrap();
            }
            let frame = decode_png(&encoded).unwrap();
            assert_eq!(frame.pixels.as_raw(), &expected.repeat(6));
            assert_eq!(frame.alpha, matches!(color, GrayscaleAlpha | Rgba));
            encoded.pop();
            assert!(decode_png(&encoded).is_err());
        }
    }

    #[test]
    fn stdin_bound_is_enforced_inclusively() {
        assert_eq!(read_bounded(&b"abcd"[..], 4).unwrap(), b"abcd");
        assert!(read_bounded(&b"abcde"[..], 4).is_err());
        assert!(read_bounded(&b""[..], 4).is_err());
    }
}
