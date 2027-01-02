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

/// The same with room for `N` weights, zero where there are fewer: all of them in one
/// piece of memory, and every one the same work.
struct Even<const N: usize> {
    first: u32,
    weights: [u16; N],
}

/// What is left of `spans` when none of them takes more than `N` out of `from`.
fn even<const N: usize>(spans: &[Span], from: u32) -> Vec<Even<N>> {
    let place = |span: &Span| {
        // At the edge the empty places are in front.
        let first = span.first.min(from - N as u32);
        let skip = (span.first - first) as usize;
        let mut weights = [0; N];
        weights[skip..skip + span.weights.len()].copy_from_slice(&span.weights);
        Even { first, weights }
    };
    spans.iter().map(place).collect()
}

/// The columns, by how many pixels one is made of: that decides how much of a line can
/// be done at once.
enum Columns {
    /// The size stays the same.
    Same,
    Two(Vec<Even<2>>),
    Four(Vec<Even<4>>),
    Any(Vec<Span>),
}

impl Columns {
    fn new(from: u32, to: u32) -> Columns {
        let spans = spans(from, to);
        match spans.iter().map(|span| span.weights.len()).max() {
            Some(..=2) if from >= 2 => Columns::Two(even(&spans, from)),
            Some(..=4) if from >= 4 => Columns::Four(even(&spans, from)),
            _ => Columns::Any(spans),
        }
    }

    /// The first pixel of the source this takes, and the one behind the last.
    fn reach(&self, left: usize, right: usize) -> (usize, usize) {
        let (first, last, most) = match self {
            Columns::Same => (left as u32, right as u32 - 1, 1),
            Columns::Two(all) => (all[left].first, all[right - 1].first, 2),
            Columns::Four(all) => (all[left].first, all[right - 1].first, 4),
            Columns::Any(all) => {
                let last = &all[right - 1];
                (all[left].first, last.first, last.weights.len())
            }
        };
        (first as usize, last as usize + most)
    }
}

pub struct Converter {
    source: (u32, u32),
    target: (u32, u32),
    columns: Columns,
    /// Empty when the size stays the same.
    rows: Vec<Span>,
    sums: Vec<u16>,
    /// One added up line, a pixel in each: see `apart`.
    squeezed: Vec<u64>,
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
                Columns::Same
            } else {
                Columns::new(source.0, target.0)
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
        #[cfg(target_arch = "x86_64")]
        if is_x86_feature_detected!("avx2") {
            return unsafe { self.convert_wide(picture, stride, changed, out) };
        }
        self.convert_lines(picture, stride, changed, out);
    }

    /// The same, compiled for processors that take 32 bytes at a time. Most do, but
    /// Windows 10 also runs on ones that do not.
    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    fn convert_wide(&mut self, picture: &[u8], stride: usize, changed: Area, out: &mut Nv12) {
        self.convert_lines(picture, stride, changed, out);
    }

    #[inline(always)]
    fn convert_lines(&mut self, picture: &[u8], stride: usize, changed: Area, out: &mut Nv12) {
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
                let bgra: &[u8] = if self.rows.is_empty() {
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
            if self.rows.is_empty() {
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
    #[inline(always)]
    fn scale_line(
        &mut self,
        picture: &[u8],
        stride: usize,
        y: u32,
        (left, right): (usize, usize),
        out: &mut Vec<u8>,
    ) {
        let (first, last) = self.columns.reach(left, right);
        let (from, to) = (first * 4, last * 4);
        let row = &self.rows[y as usize];
        self.sums.clear();
        self.sums.resize(to - from, 128);
        for (at, weight) in row.weights.iter().enumerate() {
            let line = (row.first as usize + at) * stride;
            add_line(&mut self.sums, &picture[line + from..line + to], *weight);
        }
        self.squeezed.clear();
        self.squeezed
            .extend(self.sums.as_chunks::<4>().0.iter().map(apart));
        out.clear();
        out.resize((right - left) * 4, 0);
        let line = &self.squeezed[..];
        match &self.columns {
            Columns::Same => {}
            Columns::Two(all) => squeeze(line, first, &all[left..right], out),
            Columns::Four(all) => squeeze(line, first, &all[left..right], out),
            Columns::Any(all) => {
                let pixels = out.as_chunks_mut::<4>().0;
                for (column, out) in all[left..right].iter().zip(pixels) {
                    let covered = &line[column.first as usize - first..];
                    *out = mix(covered.iter().zip(&column.weights));
                }
            }
        }
    }
}

/// Makes a whole picture smaller and leaves the colours as they are.
#[cfg(any(windows, target_os = "linux", test))]
pub struct Shrinker(Converter);

#[cfg(any(windows, target_os = "linux", test))]
impl Shrinker {
    pub fn new(source: (u32, u32), target: (u32, u32)) -> Shrinker {
        Shrinker(Converter::new(source, target))
    }

    pub fn target(&self) -> (u32, u32) {
        self.0.target
    }

    /// `picture` is BGRA with `stride` bytes per line, and so is `out`, without gaps.
    pub fn shrink(&mut self, picture: &[u8], stride: usize, out: &mut Vec<u8>) {
        #[cfg(target_arch = "x86_64")]
        if is_x86_feature_detected!("avx2") {
            return unsafe { self.shrink_wide(picture, stride, out) };
        }
        self.shrink_lines(picture, stride, out);
    }

    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2")]
    fn shrink_wide(&mut self, picture: &[u8], stride: usize, out: &mut Vec<u8>) {
        self.shrink_lines(picture, stride, out);
    }

    #[inline(always)]
    fn shrink_lines(&mut self, picture: &[u8], stride: usize, out: &mut Vec<u8>) {
        let width = self.0.target.0 as usize;
        let mut line = Vec::new();
        out.clear();
        for y in 0..self.0.target.1 {
            if self.0.rows.is_empty() {
                let start = y as usize * stride;
                out.extend_from_slice(&picture[start..start + width * 4]);
            } else {
                self.0.scale_line(picture, stride, y, (0, width), &mut line);
                out.extend_from_slice(&line);
            }
        }
    }
}

const LOW_BYTES: u64 = 0x00ff_00ff_00ff_00ff;

/// The upper halves of a pixel's four sums, each with 16 bits to itself: a pixel then
/// takes one multiplication instead of four.
#[inline(always)]
fn apart(sums: &[u16; 4]) -> u64 {
    let [blue, green, red, rest] = sums.map(u64::from);
    ((blue | green << 16 | red << 32 | rest << 48) >> 8) & LOW_BYTES
}

/// Pixels added up by their weights, which come to 256: no sum reaches the next one.
#[inline(always)]
fn mix<'a>(covered: impl Iterator<Item = (&'a u64, &'a u16)>) -> [u8; 4] {
    let mut sums = 0x0080_0080_0080_0080;
    for (pixel, weight) in covered {
        sums += pixel * u64::from(*weight);
    }
    let whole = (sums >> 8) & LOW_BYTES;
    let pairs = whole | whole >> 8;
    ((pairs & 0xffff) as u32 | (pairs >> 16) as u32 & 0xffff_0000).to_le_bytes()
}

/// The second half of scaling a line. `line` starts at pixel `first` of the source.
#[inline(always)]
fn squeeze<const N: usize>(line: &[u64], first: usize, columns: &[Even<N>], out: &mut [u8]) {
    for (column, out) in columns.iter().zip(out.as_chunks_mut::<4>().0) {
        let at = column.first as usize - first;
        if let Some(covered) = line.get(at..).and_then(|line| line.first_chunk::<N>()) {
            *out = mix(covered.iter().zip(&column.weights));
        }
    }
}

/// 255 * 256 plus the rounding still fits.
#[inline(always)]
fn add_line(sums: &mut [u16], line: &[u8], weight: u16) {
    for (sum, value) in sums.iter_mut().zip(line) {
        *sum = sum.wrapping_add(u16::from(*value) * weight);
    }
}

#[inline(always)]
fn luma_line(bgra: &[u8], out: &mut [u8]) {
    for (pixel, luma) in bgra.as_chunks::<4>().0.iter().zip(out) {
        let sum = u16::from(pixel[0]) * 16 + u16::from(pixel[1]) * 157 + u16::from(pixel[2]) * 47;
        *luma = ((sum + 128) >> 8) as u8 + 16;
    }
}

/// Two lines above each other, two pixels at a time, become one blue and one red.
#[inline(always)]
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
    fn a_smaller_picture_keeps_its_colours_and_its_places() {
        // Four fields, with more bytes in a line than are used.
        let (from, stride) = ((1918u32, 1078u32), 1920 * 4);
        let color = |x: u32, y: u32| [u8::from(x >= 959) * 200, u8::from(y >= 539) * 100, 50, 255];
        let mut picture = vec![9; stride * from.1 as usize];
        for y in 0..from.1 {
            for x in 0..from.0 {
                let at = y as usize * stride + x as usize * 4;
                picture[at..at + 4].copy_from_slice(&color(x, y));
            }
        }
        for to in [(1918, 1078), (832, 468), (320, 180), (101, 57)] {
            let mut out = vec![1, 2, 3];
            Shrinker::new(from, to).shrink(&picture, stride, &mut out);
            assert_eq!(out.len(), (to.0 * to.1 * 4) as usize);
            for (x, y) in [(0, 0), (to.0 - 1, 0), (0, to.1 - 1), (to.0 - 1, to.1 - 1)] {
                let at = ((y * to.0 + x) * 4) as usize;
                let wanted = color(x * from.0 / to.0, y * from.1 / to.1);
                assert_eq!(out[at..at + 4], wanted, "{to:?} {x} {y}");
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

    /// Two, up to four and many pixels to one have ways of their own, and a processor
    /// that takes 32 bytes at a time as well. What comes out has to be the plain sum.
    #[test]
    fn every_way_gives_the_same_picture() {
        for (from, to) in [
            ((64, 40), (64, 40)),
            ((64, 40), (62, 38)),
            ((64, 40), (32, 20)),
            ((66, 42), (48, 30)),
            ((64, 40), (24, 16)),
            ((66, 42), (8, 6)),
            ((4, 4), (2, 2)),
        ] {
            let picture = noise(from);
            let across = from.0 as usize * 4;
            let mut plain = Nv12::new(to.0, to.1);
            let mut converter = Converter::new(from, to);
            converter.convert_lines(&picture, across, whole(from), &mut plain);
            assert!(
                plain.data == convert(&picture, from, to).data,
                "{from:?} {to:?}"
            );
            if from == to {
                continue;
            }
            let mut line = Vec::new();
            converter.scale_line(&picture, across, 1, (0, to.0 as usize), &mut line);
            let row = &spans(from.1, to.1)[1];
            for (column, pixel) in spans(from.0, to.0).iter().zip(line.as_chunks::<4>().0) {
                for channel in 0..3 {
                    let down = |x: usize| {
                        let sum = row.weights.iter().zip(row.first as usize..);
                        let at = |y: usize| u32::from(picture[y * across + x * 4 + channel]);
                        (sum.map(|(w, y)| at(y) * u32::from(*w)).sum::<u32>() + 128) >> 8
                    };
                    let sum = column.weights.iter().zip(column.first as usize..);
                    let sum = sum.map(|(w, x)| down(x) * u32::from(*w)).sum::<u32>() + 128;
                    assert_eq!(u32::from(pixel[channel]), sum >> 8, "{from:?} {to:?}");
                }
            }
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
