use image::RgbaImage;
use serde::Serialize;

/// Deterministic pixel measurements and conservative review hints.
/// The hash compares horizontal luma gradients after compositing over white.
/// Use it together with color and alpha coverage, never as an identity key.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostics {
    pub blank: bool,
    pub clipped_edges: Vec<&'static str>,
    pub fringe: bool,
    pub transparent_ratio: f64,
    pub clear_ratio: f64,
    pub fingerprint: String,
    pub mean_rgb: [u8; 3],
}

pub fn composite([r, g, b, a]: [u8; 4]) -> [u8; 3] {
    [r, g, b].map(|c| (255 - ((255 - u16::from(c)) * u16::from(a) + 127) / 255) as u8)
}

fn suspicious_color([r, g, b, _]: [u8; 4]) -> bool {
    g > r.max(b).saturating_add(65) || r.min(b) > g.saturating_add(65)
}

fn edge_signal(pixels: &RgbaImage, x: u32, y: u32) -> bool {
    let p = pixels[(x, y)].0;
    // Only flag a possible chroma-key or white matte when a semi-transparent
    // pixel has a nearby opaque neighbor with a different color tendency.
    let key = suspicious_color(p);
    let white = p[..3].iter().all(|&c| c >= 235);
    if !key && !white {
        return false;
    }
    for (a, b) in [
        (x.saturating_sub(1), y),
        (x + 1, y),
        (x, y.saturating_sub(1)),
        (x, y + 1),
    ] {
        if let Some(neighbor) = pixels.get_pixel_checked(a, b) {
            let n = neighbor.0;
            if n[3] >= 240
                && ((key && !suspicious_color(n)) || (white && n[..3].iter().all(|&c| c <= 100)))
            {
                return true;
            }
        }
    }
    false
}

fn hash(pixels: &RgbaImage) -> String {
    // 9 x 8 local averages, with integer bounds for sub-thumbnail inputs.
    let (w, h) = pixels.dimensions();
    let mut bits = 0u64;
    for row in 0..8 {
        let mut previous = 0;
        for col in 0..9 {
            let (x, y) = (w * col / 9, h * row / 8);
            let right = (w * (col + 1) / 9).max(x + 1);
            let bottom = (h * (row + 1) / 8).max(y + 1);
            let (mut sum, mut count) = (0u64, 0u64);
            // At most 16 x 16 samples per box.
            for j in (y..bottom).step_by((bottom - y).div_ceil(16) as usize) {
                for i in (x..right).step_by((right - x).div_ceil(16) as usize) {
                    let [r, g, b] = composite(pixels[(i, j)].0).map(u64::from);
                    sum += r * 299 + g * 587 + b * 114;
                    count += 1;
                }
            }
            let avg = sum / count;
            if col > 0 {
                bits = (bits << 1) | u64::from(previous > avg)
            }
            previous = avg;
        }
    }
    format!("{bits:016x}")
}

pub fn inspect(pixels: &RgbaImage) -> Diagnostics {
    let (w, h) = pixels.dimensions();
    let n = u64::from(w * h);
    let mut sum = [0u64; 3];
    let (mut lo, mut hi) = ([255u8; 4], [0u8; 4]);
    let (mut clear, mut partial, mut nonopaque, mut fringe) = (0u64, 0u64, 0u64, 0u64);
    let mut edges = [0u32; 4];
    for (x, y, p) in pixels.enumerate_pixels() {
        let a = p[3];
        let rgb = composite(p.0);
        for c in 0..3 {
            sum[c] += u64::from(rgb[c]);
            lo[c] = lo[c].min(rgb[c]);
            hi[c] = hi[c].max(rgb[c]);
        }
        lo[3] = lo[3].min(a);
        hi[3] = hi[3].max(a);
        if a < 255 {
            nonopaque += 1
        }
        if a <= 8 {
            clear += 1
        }
        if (16..=224).contains(&a) {
            partial += 1;
            fringe += u64::from(edge_signal(pixels, x, y));
        }
        if a >= 128 {
            edges[0] += u32::from(x == 0);
            edges[1] += u32::from(y == 0);
            edges[2] += u32::from(x == w - 1);
            edges[3] += u32::from(y == h - 1);
        }
    }
    let blank = hi[3] <= 8 || hi.iter().zip(lo).all(|(max, min)| max - min <= 4);
    let mut clipped_edges = Vec::new();
    // A full-bleed opaque photograph has no reliable foreground boundary.
    if !blank && clear * 100 >= n {
        for (name, count) in ["left", "top", "right", "bottom"].into_iter().zip(edges) {
            if count > 0 {
                clipped_edges.push(name)
            }
        }
    }
    Diagnostics {
        blank,
        clipped_edges,
        fringe: fringe >= 3 && fringe * 8 >= partial,
        transparent_ratio: nonopaque as f64 / n as f64,
        clear_ratio: pixels.pixels().filter(|p| p[3] == 0).count() as f64 / n as f64,
        fingerprint: hash(pixels),
        mean_rgb: sum.map(|v| ((v + n / 2) / n) as u8),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;
    #[test]
    fn flat_colors_are_distinguished_by_mean_but_hidden_rgb_is_ignored() {
        let mut a = RgbaImage::from_pixel(12, 12, Rgba([255, 0, 0, 0]));
        let b = inspect(&a);
        assert!(b.blank);
        assert_eq!(b.mean_rgb, [255; 3]);
        a[(5, 5)] = Rgba([0, 100, 200, 0]);
        assert_eq!(inspect(&a).fingerprint, b.fingerprint);
        let flat = inspect(&RgbaImage::from_pixel(5, 7, Rgba([2, 4, 6, 255])));
        assert_eq!(flat.mean_rgb, [2, 4, 6]);
        assert!(flat.clipped_edges.is_empty());
        assert_eq!(flat.fingerprint.len(), 16);
    }
    #[test]
    fn edge_hints_use_visible_alpha_and_nearby_colors() {
        let mut a = RgbaImage::new(10, 10);
        for y in 3..7 {
            a[(0, y)] = Rgba([0, 20, 80, 255]);
            a[(1, y)] = Rgba([0, 245, 10, 180]);
        }
        let d = inspect(&a);
        assert!(d.fringe);
        assert!(!d.blank);
        assert_eq!(d.clipped_edges, ["left"]);
        assert_eq!(d.transparent_ratio, 0.96);
    }
}
