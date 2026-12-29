//! The mouse pointer. Windows hands it over apart from the picture, in one of three
//! formats; here they all become the same two images: one to mix in, and one to
//! invert with (the text pointer is drawn by inverting what is under it).

/// A pointer shape, four bytes (BGRA) per pixel.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Shape {
    pub width: u32,
    pub height: u32,
    /// Mixed in by its alpha.
    pub color: Vec<u8>,
    /// Then exclusive-or'ed on top. The fourth byte is always 0.
    pub invert: Vec<u8>,
}

/// Larger than any pointer Windows draws, also magnified on a 4K monitor.
const MAX_SIZE: u32 = 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    /// One bit per pixel: an AND mask with an XOR mask below it.
    Monochrome,
    /// BGRA with real transparency.
    Color,
    /// BGR, with a fourth byte that says replace (0) or exclusive-or (255).
    MaskedColor,
}

impl Shape {
    pub fn decode(
        format: Format,
        width: u32,
        height: u32,
        pitch: u32,
        data: &[u8],
    ) -> Option<Shape> {
        // Both masks are in the height of a monochrome shape.
        let height = if format == Format::Monochrome {
            height / 2
        } else {
            height
        };
        if !(1..=MAX_SIZE).contains(&width) || !(1..=MAX_SIZE).contains(&height) {
            return None;
        }
        let (across, down, pitch) = (width as usize, height as usize, pitch as usize);
        let pixels = across * down;
        let mut shape = Shape {
            width,
            height,
            color: Vec::with_capacity(pixels * 4),
            invert: Vec::with_capacity(pixels * 4),
        };
        for y in 0..down {
            for x in 0..across {
                let (color, invert) = match format {
                    Format::Monochrome => {
                        let bit = |row: usize| {
                            Some(data.get(row * pitch + x / 8)? >> (7 - x % 8) & 1 == 1)
                        };
                        let ink = if bit(y + down)? { 0xff } else { 0 };
                        let solid = if bit(y)? { 0 } else { 0xff };
                        ([0, 0, 0, solid], [ink, ink, ink, 0])
                    }
                    Format::Color => {
                        let at = y * pitch + x * 4;
                        (data.get(at..at + 4)?.try_into().ok()?, [0; 4])
                    }
                    Format::MaskedColor => {
                        let at = y * pitch + x * 4;
                        let [b, g, r, mask] = data.get(at..at + 4)?.try_into().ok()?;
                        if mask == 0 {
                            ([b, g, r, 0xff], [0; 4])
                        } else {
                            ([0; 4], [b, g, r, 0])
                        }
                    }
                };
                shape.color.extend_from_slice(&color);
                shape.invert.extend_from_slice(&invert);
            }
        }
        Some(shape)
    }
}

/// A rectangle of pixels: left and top inside, right and bottom outside.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Area {
    pub left: u32,
    pub top: u32,
    pub right: u32,
    pub bottom: u32,
}

impl Area {
    pub fn new(left: u32, top: u32, right: u32, bottom: u32) -> Area {
        Area {
            left,
            top,
            right,
            bottom,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.left >= self.right || self.top >= self.bottom
    }

    pub fn pixels(&self) -> u64 {
        if self.is_empty() {
            return 0;
        }
        u64::from(self.right - self.left) * u64::from(self.bottom - self.top)
    }

    /// The part of a rectangle with signed corners that is inside a size.
    pub fn clip(left: i32, top: i32, right: i32, bottom: i32, size: (u32, u32)) -> Area {
        let within = |at: i32, size: u32| at.clamp(0, size as i32) as u32;
        Area::new(
            within(left, size.0),
            within(top, size.1),
            within(right, size.0),
            within(bottom, size.1),
        )
    }

    pub fn union(&self, other: &Area) -> Area {
        if self.is_empty() {
            return *other;
        }
        if other.is_empty() {
            return *self;
        }
        Area::new(
            self.left.min(other.left),
            self.top.min(other.top),
            self.right.max(other.right),
            self.bottom.max(other.bottom),
        )
    }
}

/// What was under the pointer, to take it off again.
#[derive(Default)]
pub struct Under {
    area: Area,
    pixels: Vec<u8>,
}

/// Where a pointer at this position covers the picture.
pub fn covered(shape: &Shape, x: i32, y: i32, size: (u32, u32)) -> Area {
    let far = |at: i32, length: u32| at.saturating_add(length as i32);
    Area::clip(x, y, far(x, shape.width), far(y, shape.height), size)
}

/// Draw the pointer into a BGRA picture, keeping what was there.
pub fn draw(
    picture: &mut [u8],
    stride: usize,
    size: (u32, u32),
    shape: &Shape,
    (x, y): (i32, i32),
) -> Under {
    let area = covered(shape, x, y, size);
    let mut under = Under {
        area,
        pixels: Vec::with_capacity(area.pixels() as usize * 4),
    };
    if area.is_empty() {
        return under;
    }
    for row in area.top..area.bottom {
        let start = row as usize * stride;
        let line = &mut picture[start + area.left as usize * 4..start + area.right as usize * 4];
        under.pixels.extend_from_slice(line);
        let first = ((row as i32 - y) as usize * shape.width as usize
            + (area.left as i32 - x) as usize)
            * 4;
        let inks = shape.color[first..].as_chunks::<4>().0.iter();
        let inverts = shape.invert[first..].as_chunks::<4>().0.iter();
        for ((pixel, ink), invert) in line
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(inks)
            .zip(inverts)
        {
            let alpha = u32::from(ink[3]);
            for channel in 0..3 {
                let mixed = (u32::from(pixel[channel]) * (255 - alpha)
                    + u32::from(ink[channel]) * alpha
                    + 127)
                    / 255;
                pixel[channel] = mixed as u8 ^ invert[channel];
            }
        }
    }
    under
}

/// Take the pointer off again.
pub fn restore(picture: &mut [u8], stride: usize, under: &Under) {
    let area = under.area;
    if area.is_empty() {
        return;
    }
    let width = (area.right - area.left) as usize * 4;
    for (row, line) in (area.top..area.bottom).zip(under.pixels.chunks_exact(width)) {
        let start = row as usize * stride + area.left as usize * 4;
        picture[start..start + width].copy_from_slice(line);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GREY: [u8; 4] = [100, 100, 100, 255];

    fn picture(width: usize, height: usize) -> Vec<u8> {
        GREY.repeat(width * height)
    }

    fn pixel(picture: &[u8], width: usize, x: usize, y: usize) -> [u8; 3] {
        picture[(y * width + x) * 4..][..3].try_into().unwrap()
    }

    #[test]
    fn a_monochrome_pointer_has_four_kinds_of_pixel() {
        // AND 0011 over XOR 0101: black, white, see through, inverted.
        let shape =
            Shape::decode(Format::Monochrome, 4, 2, 1, &[0b0011_0000, 0b0101_0000]).unwrap();
        assert_eq!((shape.width, shape.height), (4, 1));
        let mut picture = picture(4, 1);
        draw(&mut picture, 16, (4, 1), &shape, (0, 0));
        assert_eq!(pixel(&picture, 4, 0, 0), [0; 3]);
        assert_eq!(pixel(&picture, 4, 1, 0), [255; 3]);
        assert_eq!(pixel(&picture, 4, 2, 0), [100; 3]);
        assert_eq!(pixel(&picture, 4, 3, 0), [155; 3]);
    }

    #[test]
    fn a_colour_pointer_is_mixed_in() {
        let shape = Shape::decode(Format::Color, 2, 1, 8, &[200, 0, 0, 128, 9, 9, 9, 0]).unwrap();
        let mut picture = picture(2, 1);
        draw(&mut picture, 8, (2, 1), &shape, (0, 0));
        assert_eq!(pixel(&picture, 2, 0, 0), [150, 50, 50]);
        assert_eq!(pixel(&picture, 2, 1, 0), [100; 3]);
    }

    #[test]
    fn a_masked_pointer_replaces_or_inverts() {
        let data = [1, 2, 3, 0, 255, 255, 255, 255];
        let shape = Shape::decode(Format::MaskedColor, 2, 1, 8, &data).unwrap();
        let mut picture = picture(2, 1);
        draw(&mut picture, 8, (2, 1), &shape, (0, 0));
        assert_eq!(pixel(&picture, 2, 0, 0), [1, 2, 3]);
        assert_eq!(pixel(&picture, 2, 1, 0), [155; 3]);
    }

    #[test]
    fn hangs_over_every_edge_and_comes_off_again() {
        let shape = Shape::decode(Format::Color, 3, 3, 12, &[255; 36]).unwrap();
        for at in [
            (-2, -2),
            (3, 3),
            (-5, 0),
            (0, 40),
            (1, 1),
            (i32::MAX, i32::MIN),
        ] {
            let before = picture(4, 4);
            let mut after = before.clone();
            let under = draw(&mut after, 16, (4, 4), &shape, at);
            let covers = !covered(&shape, at.0, at.1, (4, 4)).is_empty();
            assert_eq!(after != before, covers, "{at:?}");
            restore(&mut after, 16, &under);
            assert_eq!(after, before);
        }
    }

    #[test]
    fn a_shape_with_too_little_data_is_refused() {
        assert!(Shape::decode(Format::Color, 4, 4, 16, &[0; 63]).is_none());
        assert!(Shape::decode(Format::Color, 0, 4, 16, &[0; 64]).is_none());
        assert!(Shape::decode(Format::Monochrome, 8, 100_000, 1, &[]).is_none());
    }

    #[test]
    fn areas() {
        let area = Area::clip(-5, 2, 500, 9, (100, 50));
        assert_eq!(area, Area::new(0, 2, 100, 9));
        assert_eq!(area.union(&Area::default()), area);
        assert_eq!(area.union(&Area::new(3, 0, 4, 1)), Area::new(0, 0, 100, 9));
        assert_eq!(area.pixels(), 700);
    }
}
