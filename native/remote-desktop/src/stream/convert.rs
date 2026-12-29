//! From the screen's BGRA to the encoder's NV12, on the processor: for machines
//! without a graphics card and for pictures that Windows only hands out through
//! GDI. BT.709, limited range, as HD video is.
//!
//! Scaling averages exactly the pixels an output pixel covers, which keeps small
//! text readable where picking the nearest would lose strokes.

use super::cursor::Area;

/// Luma, then blue and red chroma side by side at half the size both ways.
pub struct Nv12 {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

impl Nv12 {
    pub fn new(width: u32, height: u32) -> Nv12 {
        let luma = width as usize * height as usize;
        let mut data = vec![16; luma + luma / 2];
        data[luma..].fill(128);
        Nv12 {
            width,
            height,
            data,
        }
    }
}

/// What one output pixel takes from the source along one side: weights that add up
/// to 256, from `first` on.
struct Span {
    first: u32,
    weights: Vec<u16>,
}

fn spans(from: u32, to: u32) -> Vec<Span> {
    let ratio = f64::from(from) / f64::from(to);
    (0..to)
        .map(|at| {
            let start = f64::from(at) * ratio;
            let end = (start + ratio).min(f64::from(from));
            let first = (start + 1e-9).floor() as u32;
            let last = ((end - 1e-9).ceil() as u32).clamp(first + 1, from);
            let mut weights: Vec<u16> = (first..last)
                .map(|pixel| {
                    let covered = end.min(f64::from(pixel + 1)) - start.max(f64::from(pixel));
                    (covered / ratio * 256.0).round() as u16
                })
                .collect();
            // Rounding must not make white grey: the middle takes the difference.
            let sum: i32 = weights.iter().map(|weight| i32::from(*weight)).sum();
            let middle = weights.len() / 2;
            weights[middle] = (i32::from(weights[middle]) + 256 - sum) as u16;
            Span { first, weights }
        })
        .collect()
}

pub struct Converter {
    source: (u32, u32),
    target: (u32, u32),
    /// Empty when the size stays the same.
    columns: Vec<Span>,
    rows: Vec<Span>,
    sums: Vec<u16>,
    squeezed: Vec<u8>,
    lines: [Vec<u8>; 2],
}

impl Converter {
    pub fn new(source: (u32, u32), target: (u32, u32)) -> Converter {
        // Odd sizes lose their last line: that is a cut, not a scale.
        let same = (source.0 & !1, source.1 & !1) == target;
        Converter {
            source,
            target,
            columns: if same {
                Vec::new()
            } else {
                spans(source.0, target.0)
            },
            rows: if same {
                Vec::new()
            } else {
                spans(source.1, target.1)
            },
            sums: Vec::new(),
            squeezed: Vec::new(),
            lines: [Vec::new(), Vec::new()],
        }
    }

    /// Convert the part of the source that changed. `picture` is the whole source,
    /// BGRA, `stride` bytes per line.
    pub fn convert(&mut self, picture: &[u8], stride: usize, changed: Area, out: &mut Nv12) {
        let area = self.target_area(changed);
        if area.is_empty() {
            return;
        }
        let width = self.target.0 as usize;
        let (luma, chroma) = out.data.split_at_mut(width * self.target.1 as usize);
        let (left, right) = (area.left as usize, area.right as usize);
        for row in (area.top..area.bottom).step_by(2) {
            let mut lines = std::mem::take(&mut self.lines);
            for (at, line) in lines.iter_mut().enumerate() {
                let y = row + at as u32;
                let bgra: &[u8] = if self.columns.is_empty() {
                    let start = y as usize * stride;
                    &picture[start + left * 4..start + right * 4]
                } else {
                    self.scale_line(picture, stride, y, (left, right), line);
                    line
                };
                let start = y as usize * width;
                luma_line(bgra, &mut luma[start + left..start + right]);
            }
            let start = row as usize / 2 * width;
            let chroma = &mut chroma[start + left..start + right];
            if self.columns.is_empty() {
                let line = |y: usize| &picture[y * stride + left * 4..y * stride + right * 4];
                chroma_line(line(row as usize), line(row as usize + 1), chroma);
            } else {
                chroma_line(&lines[0], &lines[1], chroma);
            }
            self.lines = lines;
        }
    }

    /// The output pixels a changed part of the source touches, on even corners.
    fn target_area(&self, changed: Area) -> Area {
        if changed.is_empty() {
            return Area::default();
        }
        let map = |at: u32, from: u32, to: u32, up: bool| {
            if from & !1 == to {
                return at;
            }
            let (at, from, to) = (u64::from(at), u64::from(from), u64::from(to));
            (if up {
                (at * to).div_ceil(from)
            } else {
                at * to / from
            }) as u32
        };
        let (from, to) = (self.source, self.target);
        Area::new(
            map(changed.left, from.0, to.0, false) & !1,
            map(changed.top, from.1, to.1, false) & !1,
            map(changed.right, from.0, to.0, true)
                .next_multiple_of(2)
                .min(to.0),
            map(changed.bottom, from.1, to.1, true)
                .next_multiple_of(2)
                .min(to.1),
        )
    }

    /// One output line in BGRA: the lines it covers added up first, which is where
    /// most of the work is and what the processor does many bytes of at a time.
    fn scale_line(
        &mut self,
        picture: &[u8],
        stride: usize,
        y: u32,
        (left, right): (usize, usize),
        out: &mut Vec<u8>,
    ) {
        let columns = &self.columns[left..right];
        let (Some(start), Some(end)) = (columns.first(), columns.last()) else {
            return;
        };
        let from = start.first as usize * 4;
        let to = (end.first as usize + end.weights.len()) * 4;
        let row = &self.rows[y as usize];
        self.sums.clear();
        self.sums.resize(to - from, 128);
        for (at, weight) in row.weights.iter().enumerate() {
            let line = (row.first as usize + at) * stride;
            add_line(&mut self.sums, &picture[line + from..line + to], *weight);
        }
        self.squeezed.clear();
        self.squeezed
            .extend(self.sums.iter().map(|sum| (sum >> 8) as u8));
        out.clear();
        for column in columns {
            let first = column.first as usize * 4 - from;
            let mut pixel = [128u32; 3];
            let covered = self.squeezed[first..].as_chunks::<4>().0.iter();
            for (source, weight) in covered.zip(&column.weights) {
                for channel in 0..3 {
                    pixel[channel] += u32::from(source[channel]) * u32::from(*weight);
                }
            }
            out.extend_from_slice(&[
                (pixel[0] >> 8) as u8,
                (pixel[1] >> 8) as u8,
                (pixel[2] >> 8) as u8,
                0,
            ]);
        }
    }
}

/// 255 * 256 plus the rounding still fits.
fn add_line(sums: &mut [u16], line: &[u8], weight: u16) {
    for (sum, value) in sums.iter_mut().zip(line) {
        *sum = sum.wrapping_add(u16::from(*value) * weight);
    }
}

fn luma_line(bgra: &[u8], out: &mut [u8]) {
    for (pixel, luma) in bgra.as_chunks::<4>().0.iter().zip(out) {
        let sum = u16::from(pixel[0]) * 16 + u16::from(pixel[1]) * 157 + u16::from(pixel[2]) * 47;
        *luma = ((sum + 128) >> 8) as u8 + 16;
    }
}

/// Two lines above each other, two pixels at a time, become one blue and one red.
fn chroma_line(upper: &[u8], lower: &[u8], out: &mut [u8]) {
    let pairs = upper
        .as_chunks::<8>()
        .0
        .iter()
        .zip(lower.as_chunks::<8>().0.iter());
    for ((upper, lower), chroma) in pairs.zip(out.as_chunks_mut::<2>().0.iter_mut()) {
        let mean = |channel: usize| {
            ((u16::from(upper[channel])
                + u16::from(upper[channel + 4])
                + u16::from(lower[channel])
                + u16::from(lower[channel + 4])
                + 2)
                >> 2) as i16
        };
        let (blue, green, red) = (mean(0), mean(1), mean(2));
        chroma[0] = (((112 * blue - 86 * green - 26 * red + 128) >> 8) + 128) as u8;
        chroma[1] = (((112 * red - 102 * green - 10 * blue + 128) >> 8) + 128) as u8;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn whole(size: (u32, u32)) -> Area {
        Area::new(0, 0, size.0, size.1)
    }

    fn solid(size: (u32, u32), color: [u8; 4]) -> Vec<u8> {
        color.repeat(size.0 as usize * size.1 as usize)
    }

    fn noise(size: (u32, u32)) -> Vec<u8> {
        let mut state = 1u32;
        (0..size.0 * size.1 * 4)
            .map(|_| {
                state = state.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                (state >> 16) as u8
            })
            .collect()
    }

    fn convert(picture: &[u8], from: (u32, u32), to: (u32, u32)) -> Nv12 {
        let mut out = Nv12::new(to.0, to.1);
        Converter::new(from, to).convert(picture, from.0 as usize * 4, whole(from), &mut out);
        out
    }

    #[test]
    fn plain_colours_come_out_as_bt709_says() {
        for (bgra, (y, u, v)) in [
            ([0, 0, 0, 255], (16, 128, 128)),
            ([255, 255, 255, 255], (235, 128, 128)),
            ([0, 0, 255, 255], (63, 102, 240)),
            ([0, 255, 0, 255], (172, 42, 26)),
            ([255, 0, 0, 255], (32, 240, 118)),
        ] {
            for to in [(8, 6), (4, 2)] {
                let out = convert(&solid((8, 6), bgra), (8, 6), to);
                let luma = (to.0 * to.1) as usize;
                let close = |a: u8, b: i32| (i32::from(a) - b).abs() <= 1;
                assert!(out.data[..luma].iter().all(|v| close(*v, y)), "{bgra:?}");
                for pair in out.data[luma..].as_chunks::<2>().0.iter() {
                    assert!(close(pair[0], u) && close(pair[1], v), "{bgra:?} {pair:?}");
                }
            }
        }
    }

    #[test]
    fn white_stays_white_at_every_scale() {
        for to in [(1280, 720), (960, 540), (1366, 768), (1918, 2)] {
            let out = convert(&solid((1920, 1080), [255; 4]), (1920, 1080), to);
            assert!(out.data[..(to.0 * to.1) as usize].iter().all(|v| *v == 235));
        }
    }

    #[test]
    fn scaling_averages_what_is_covered() {
        // Two by two blocks of black and white become one grey each.
        let mut picture = Vec::new();
        for y in 0..4 {
            for x in 0..4 {
                picture.extend_from_slice(if (x + y) % 2 == 0 { &[255; 4] } else { &[0; 4] });
            }
        }
        let out = convert(&picture, (4, 4), (2, 2));
        assert!(
            out.data[..4].iter().all(|v| (125..=126).contains(v)),
            "{:?}",
            out.data
        );
    }

    #[test]
    fn a_changed_part_is_the_same_as_converting_everything() {
        for (from, to) in [
            ((64, 48), (64, 48)),
            ((64, 48), (40, 30)),
            ((65, 47), (64, 46)),
            ((100, 60), (32, 18)),
        ] {
            let before = noise(from);
            let mut after = before.clone();
            let (left, top, right, bottom) = (13, 7, 30, 22);
            for y in top..bottom {
                for x in left..right {
                    after[(y * from.0 + x) as usize * 4 + 1] ^= 0xff;
                }
            }
            let mut converter = Converter::new(from, to);
            let mut out = Nv12::new(to.0, to.1);
            let stride = from.0 as usize * 4;
            converter.convert(&before, stride, whole(from), &mut out);
            converter.convert(
                &after,
                stride,
                Area::new(left, top, right, bottom),
                &mut out,
            );
            assert!(
                out.data == convert(&after, from, to).data,
                "{from:?} {to:?}"
            );
        }
    }

    #[test]
    fn nothing_changed_is_no_work() {
        let mut out = Nv12::new(8, 8);
        Converter::new((8, 8), (8, 8)).convert(&[], 32, Area::default(), &mut out);
        assert_eq!(out.data, Nv12::new(8, 8).data);
    }

    #[test]
    fn weights_always_add_up() {
        for (from, to) in [(3840, 960), (2560, 1920), (1366, 1364), (7, 2)] {
            for span in spans(from, to) {
                assert_eq!(span.weights.iter().map(|w| u32::from(*w)).sum::<u32>(), 256);
                assert!(span.first + span.weights.len() as u32 <= from);
            }
        }
    }
}
