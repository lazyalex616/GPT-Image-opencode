use std::borrow::Cow;

use anyhow::{Context, Result, bail, ensure};
use fast_image_resize::{
    PixelType, ResizeOptions, Resizer,
    images::{Image, ImageRef},
};
use image::{RgbaImage, imageops};

use crate::cli::{Background, Fit, Format, MAX_PIXELS, Options};
use crate::input::Frame;

fn within((w, h): (u32, u32), (target_w, target_h): (u32, u32)) -> (u32, u32) {
    if w * target_h >= h * target_w {
        (target_w, ((h * target_w + w / 2) / w).max(1))
    } else {
        (((w * target_h + h / 2) / h).max(1), target_h)
    }
}

pub(crate) fn resize(source: &RgbaImage, (w, h): (u32, u32), cover: bool) -> Result<RgbaImage> {
    // The U8x4 filter samples vertically first. Even two small images could
    // otherwise request a huge intermediate buffer when stretching panoramas.
    ensure!(
        source.width() * h <= MAX_PIXELS * 2,
        "resize working buffer would exceed 128 MiB"
    );
    let src = ImageRef::new(source.width(), source.height(), source, PixelType::U8x4)?;
    let mut dest = Image::new(w, h, PixelType::U8x4);
    let mut options = ResizeOptions::new();
    if cover {
        options = options.fit_into_destination(None);
    }
    Resizer::new().resize(&src, &mut dest, &options)?;
    RgbaImage::from_raw(w, h, dest.into_vec()).context("invalid resized image")
}

pub fn thumbnail(source: &RgbaImage, edge: u32) -> Result<Cow<'_, RgbaImage>> {
    if source.width().max(source.height()) <= edge {
        Ok(Cow::Borrowed(source))
    } else {
        resize(source, within(source.dimensions(), (edge, edge)), false).map(Cow::Owned)
    }
}

fn canvas(mut pixels: RgbaImage, size: (u32, u32), fit: Fit) -> Result<RgbaImage> {
    if pixels.dimensions() == size {
        return Ok(pixels);
    }
    if fit != Fit::Contain {
        return resize(&pixels, size, fit == Fit::Cover);
    }
    let inner = within(pixels.dimensions(), size);
    if inner != pixels.dimensions() {
        pixels = resize(&pixels, inner, false)?;
    }
    if size == inner {
        return Ok(pixels);
    }
    let (w, h) = size;
    let mut output = RgbaImage::new(w, h);
    imageops::replace(
        &mut output,
        &pixels,
        ((w - inner.0) / 2).into(),
        ((h - inner.1) / 2).into(),
    );
    Ok(output)
}

/// Keep every nonzero alpha sample. An all-clear frame retains its size.
pub(crate) fn align_alpha(image: RgbaImage, trim: bool) -> RgbaImage {
    let (w, h) = image.dimensions();
    let (mut l, mut t, mut r, mut b) = (w, h, 0, 0);
    for (x, y, p) in image.enumerate_pixels() {
        if p[3] != 0 {
            l = l.min(x);
            t = t.min(y);
            r = r.max(x + 1);
            b = b.max(y + 1);
        }
    }
    if r == 0 || (l == 0 && t == 0 && r == w && b == h) {
        return image;
    }
    let crop = imageops::crop_imm(&image, l, t, r - l, b - t);
    if trim {
        return crop.to_image();
    }
    let mut aligned = RgbaImage::new(w, h);
    imageops::replace(
        &mut aligned,
        &*crop,
        ((w - (r - l)) / 2).into(),
        ((h - (b - t)) / 2).into(),
    );
    aligned
}

fn flatten(pixels: &mut RgbaImage, rgb: [u8; 3]) {
    for point in pixels.pixels_mut() {
        let alpha = u16::from(point[3]);
        if alpha != 255 {
            for (c, bg) in point.0.iter_mut().zip(rgb) {
                *c = ((u16::from(*c) * alpha + u16::from(bg) * (255 - alpha) + 127) / 255) as u8;
            }
            point[3] = 255;
        }
    }
}

pub fn apply(frame: Frame, options: &Options, format: Format) -> Result<RgbaImage> {
    let mut pixels = frame.oriented();
    if options.trim || options.center_alpha {
        pixels = align_alpha(pixels, options.trim);
    }
    if let Some(size) = options.size.or_else(|| options.preset.map(|p| p.size())) {
        pixels = canvas(pixels, size, options.fit)?;
    }
    match (options.background, format) {
        (Some(Background::Solid(rgb)), _) => flatten(&mut pixels, rgb),
        (Some(Background::Transparent), Format::Jpeg) => {
            bail!("JPEG has no transparency, choose a solid background")
        }
        (None, Format::Jpeg) => flatten(&mut pixels, [255; 3]),
        _ => {}
    }
    Ok(pixels)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn inside_keeps_aspect_ratio_without_zero_or_overshoot() {
        assert_eq!(within((16, 9), (1024, 1024)), (1024, 576));
        assert_eq!(within((1, 16383), (8, 8)), (1, 8));
        assert_eq!(within((2, 3), (5, 7)), (5, 7));
    }

    #[test]
    fn alpha_compositing_rounds_and_removes_hidden_colors() {
        let mut pixels = RgbaImage::from_pixel(1, 1, Rgba([255, 0, 199, 128]));
        flatten(&mut pixels, [0, 255, 199]);
        assert_eq!(pixels[(0, 0)].0, [128, 127, 199, 255]);
    }

    #[test]
    fn rejects_extreme_intermediate_storage_before_resize() {
        let source = RgbaImage::new(16383, 1);
        assert!(resize(&source, (1, 16383), false).is_err());
    }
}
