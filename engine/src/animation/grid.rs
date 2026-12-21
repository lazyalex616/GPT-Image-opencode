use anyhow::{Context, Result, ensure};
use image::RgbaImage;
use serde::Serialize;

type Span = (u32, u32); // first coordinate and length

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Grid {
    pub cols: u32,
    pub rows: u32,
    margin_left: u32,
    margin_right: u32,
    margin_top: u32,
    margin_bottom: u32,
    gap_x: u32,
    gap_y: u32,
    pub cell_width: u32,
    pub cell_height: u32,
    column_spans: Vec<Span>,
    row_spans: Vec<Span>,
    removed_lines: bool,
    variable_spacing: bool,
}

impl Grid {
    pub fn region(&self, x: u32, y: u32) -> (Span, Span) {
        (self.column_spans[x as usize], self.row_spans[y as usize])
    }
}

struct Axis {
    spans: Vec<Span>,
    leading: u32,
    trailing: u32,
    gap: u32,
    cell: u32,
    variable: bool,
}

fn axis(profile: &[bool]) -> Result<Axis> {
    let mut spans = Vec::new();
    let mut pos = 0;
    while pos < profile.len() {
        if !profile[pos] {
            pos += 1;
            continue;
        }
        let left = pos;
        while pos < profile.len() && profile[pos] {
            pos += 1;
        }
        ensure!(spans.len() < super::MAX_FRAMES, "too many occupied strips");
        spans.push((left as u32, (pos - left) as u32));
    }
    ensure!(!spans.is_empty(), "expected at least one occupied strip");
    let cell = spans.iter().map(|s| s.1).min().unwrap();
    let max = spans.iter().map(|s| s.1).max().unwrap();
    // Permit a few pixels of raster rounding. Preserve the exact source
    // rectangles, then normalize each selected frame to a common size.
    ensure!(
        cell >= 2 && max - cell <= (cell / 10).clamp(1, 4),
        "uneven cell widths"
    );
    let gaps = spans.windows(2).map(|s| s[1].0 - s[0].0 - s[0].1);
    let gap = gaps.clone().min().unwrap_or(0);
    let max_gap = gaps.max().unwrap_or(0);
    ensure!(max_gap - gap <= 2, "uneven gutters");
    let (last, length) = *spans.last().unwrap();
    Ok(Axis {
        leading: spans[0].0,
        trailing: profile.len() as u32 - last - length,
        cell,
        gap,
        variable: cell != max || gap != max_gap,
        spans,
    })
}

fn matches(a: [u8; 4], b: [u8; 4]) -> bool {
    (a[3] <= 8 && b[3] <= 8) || a.into_iter().zip(b).all(|(x, y)| x.abs_diff(y) <= 4)
}

fn background(p: &RgbaImage) -> Option<[u8; 4]> {
    let (w, h) = p.dimensions();
    let corners = [
        p[(0, 0)].0,
        p[(w - 1, 0)].0,
        p[(0, h - 1)].0,
        p[(w - 1, h - 1)].0,
    ];
    if let Some(&c) = corners
        .iter()
        .find(|&&c| corners.iter().filter(|&&v| matches(c, v)).count() >= 3)
    {
        return Some(c);
    }
    // No outer margin. A uniform intersecting row and column can still
    // identify an internal gutter color.
    let col = (0..w).find(|&x| (0..h).all(|y| matches(p[(x, 0)].0, p[(x, y)].0)))?;
    let bg = p[(col, 0)].0;
    (0..h)
        .any(|y| (0..w).all(|x| matches(bg, p[(x, y)].0)))
        .then_some(bg)
}

fn bounds(profile: &[bool]) -> Result<std::ops::Range<usize>> {
    let start = profile.iter().position(|v| *v).context("empty sheet")?;
    let end = profile.iter().rposition(|v| *v).unwrap() + 1;
    Ok(start..end)
}

// A distinct colored separator can occupy the whole active extent of the
// opposite axis. Only remove narrow, uniform lines with content on both sides.
fn dividers(
    profile: &mut [bool],
    other: std::ops::Range<usize>,
    pixel: impl Fn(usize, usize) -> [u8; 4],
) -> bool {
    let mut removed = false;
    let mut i = 0;
    while i < profile.len() {
        if !profile[i] {
            i += 1;
            continue;
        }
        let color = pixel(i, other.start);
        let mut end = i;
        while end < profile.len()
            && profile[end]
            && other.clone().all(|p| matches(color, pixel(end, p)))
        {
            end += 1;
        }
        if end > i
            && end - i <= 4
            && i >= 3
            && end + 3 <= profile.len()
            && profile[i - 3..i].iter().all(|v| *v)
            && profile[end..end + 3].iter().all(|v| *v)
        {
            profile[i..end].fill(false);
            removed = true;
        }
        i = end.max(i + 1);
    }
    removed
}

fn detect_grid(p: &RgbaImage) -> Result<Grid> {
    let bg = background(p);
    let occupied = |v| bg.is_none_or(|b| !matches(v, b));
    let mut x = vec![false; p.width() as usize];
    let mut y = vec![false; p.height() as usize];
    for (i, j, v) in p.enumerate_pixels() {
        if occupied(v.0) {
            x[i as usize] = true;
            y[j as usize] = true;
        }
    }
    let (xr, yr) = (bounds(&x)?, bounds(&y)?);
    let vertical = dividers(&mut x, yr, |i, j| p[(i as u32, j as u32)].0);
    let horizontal = dividers(&mut y, xr, |j, i| p[(i as u32, j as u32)].0);
    let (x, y) = (axis(&x)?, axis(&y)?);
    super::check_grid(x.spans.len() as u32, y.spans.len() as u32)?;
    ensure!(
        x.spans.len() * y.spans.len() >= 2,
        "no clear cell separators"
    );
    for &(top, height) in &y.spans {
        for &(left, width) in &x.spans {
            let mut n = 0;
            for j in top..top + height {
                for i in left..left + width {
                    n += u32::from(occupied(p[(i, j)].0));
                }
            }
            ensure!(n * 16 >= width * height, "empty or sparse cell");
        }
    }
    Ok(Grid {
        cols: x.spans.len() as u32,
        rows: y.spans.len() as u32,
        margin_left: x.leading,
        margin_right: x.trailing,
        margin_top: y.leading,
        margin_bottom: y.trailing,
        gap_x: x.gap,
        gap_y: y.gap,
        cell_width: x.cell,
        cell_height: y.cell,
        column_spans: x.spans,
        row_spans: y.spans,
        removed_lines: vertical || horizontal,
        variable_spacing: x.variable || y.variable,
    })
}

pub fn detect(p: &RgbaImage) -> Result<Grid> {
    detect_grid(p).context("low grid confidence, specify rows and cols explicitly")
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn limited_variation_keeps_exact_rectangles() {
        let mut p = RgbaImage::new(19, 16);
        for x in [2, 8, 14] {
            for y in [1, 9] {
                for j in y..y + 5 {
                    for i in x..x + 3 {
                        p[(i, j)] = Rgba([10, 22, 30, 255]);
                    }
                }
            }
        }
        let g = detect(&p).unwrap();
        assert_eq!((g.cols, g.rows, g.gap_x, g.gap_y), (3, 2, 3, 3));
        assert_eq!(
            (g.margin_left, g.margin_right, g.margin_top, g.margin_bottom),
            (2, 2, 1, 2)
        );
        p[(5, 1)] = Rgba([10, 22, 30, 255]);
        let varied = detect(&p).unwrap();
        assert!(varied.variable_spacing);
        assert_eq!(varied.column_spans, [(2, 4), (8, 3), (14, 3)]);
        p[(6, 1)] = Rgba([10, 22, 30, 255]);
        assert!(detect(&p).is_err());
        assert!(detect(&RgbaImage::new(15, 17)).is_err());
    }

    #[test]
    fn narrow_colored_dividers_are_excluded_from_frames() {
        let p = RgbaImage::from_fn(26, 12, |x, y| {
            if !(2..24).contains(&x) || !(2..10).contains(&y) {
                Rgba([255; 4])
            } else if x < 12 {
                Rgba([255, 0, 0, 255])
            } else if x < 14 {
                Rgba([0, 0, 0, 255])
            } else {
                Rgba([0, 0, 255, 255])
            }
        });
        let g = detect(&p).unwrap();
        assert!(g.removed_lines);
        assert_eq!(g.region(1, 0), ((14, 10), (2, 8)));
    }

    #[test]
    fn detected_grid_stays_bounded_even_when_cells_are_tiny() {
        let atlas = |c: u32, r: u32| {
            RgbaImage::from_fn(4 * c + 1, 4 * r + 1, |x, y| {
                if x % 4 == 0 || y % 4 == 0 {
                    Rgba([0; 4])
                } else {
                    Rgba([9, 55, 110, 255])
                }
            })
        };
        let full = detect(&atlas(16, 15)).unwrap();
        assert_eq!((full.cols, full.rows), (16, 15));
        assert!(detect(&atlas(16, 16)).is_ok());
        assert!(detect(&atlas(17, 16)).is_err());
        assert!(detect(&atlas(241, 1)).is_err());
    }
}
