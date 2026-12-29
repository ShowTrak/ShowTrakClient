//! Putting screen and pointer together and converting only what changed. A desktop
//! mostly changes in small places, and that is what keeps this cheap without a
//! graphics card.

use super::convert::{Converter, Nv12};
use super::cursor::{self, Area, Shape};

/// More changed places than this are taken together.
const MAX_AREAS: usize = 24;

/// How the picture in memory is turned against what people see on the monitor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Turn {
    None,
    Quarter,
    Half,
    ThreeQuarters,
}

impl Turn {
    /// Where a changed part of the unturned picture ends up, in a monitor of this size.
    pub fn area(self, area: Area, (width, height): (u32, u32)) -> Area {
        let (from_right, from_bottom) = (
            |at: u32| width.saturating_sub(at),
            |at: u32| height.saturating_sub(at),
        );
        let Area {
            left,
            top,
            right,
            bottom,
        } = area;
        match self {
            Turn::None => area,
            Turn::Quarter => Area::new(from_right(bottom), left, from_right(top), right),
            Turn::Half => Area::new(
                from_right(right),
                from_bottom(bottom),
                from_right(left),
                from_bottom(top),
            ),
            Turn::ThreeQuarters => Area::new(top, from_bottom(right), bottom, from_bottom(left)),
        }
    }

    /// The pixel of the unturned picture that is seen at this place.
    fn origin(self, (x, y): (u32, u32), (width, height): (u32, u32)) -> (u32, u32) {
        match self {
            Turn::None => (x, y),
            Turn::Quarter => (y, width - 1 - x),
            Turn::Half => (width - 1 - x, height - 1 - y),
            Turn::ThreeQuarters => (height - 1 - y, x),
        }
    }

    /// Copy one changed part (as seen on the monitor) into an upright picture.
    pub fn copy(self, from: &[u8], stride: usize, to: &mut [u8], size: (u32, u32), area: Area) {
        for y in area.top..area.bottom {
            for x in area.left..area.right {
                let (across, down) = self.origin((x, y), size);
                let source = down as usize * stride + across as usize * 4;
                let target = (y as usize * size.0 as usize + x as usize) * 4;
                to[target..target + 4].copy_from_slice(&from[source..source + 4]);
            }
        }
    }
}

/// Places that changed, few enough to handle one by one.
pub fn gather(areas: &[Area], size: (u32, u32)) -> Vec<Area> {
    let mut found: Vec<Area> = areas
        .iter()
        .copied()
        .filter(|area| !area.is_empty())
        .collect();
    let everything: u64 = found.iter().map(Area::pixels).sum();
    if found.len() > MAX_AREAS || everything > u64::from(size.0) * u64::from(size.1) {
        let all = found
            .iter()
            .fold(Area::default(), |all, area| all.union(area));
        found = vec![all];
    }
    found
}

/// The pointer as it is to be drawn.
#[derive(Clone, Copy)]
pub struct Pointer<'a> {
    pub shape: &'a Shape,
    pub x: i32,
    pub y: i32,
}

pub struct Composer {
    converter: Converter,
    size: (u32, u32),
    picture: Nv12,
    /// Where the pointer was drawn last: that has to be redone without it.
    pointer: Area,
}

impl Composer {
    pub fn new(size: (u32, u32), target: (u32, u32)) -> Composer {
        Composer {
            converter: Converter::new(size, target),
            size,
            picture: Nv12::new(target.0, target.1),
            pointer: Area::default(),
        }
    }

    pub fn picture(&self) -> &Nv12 {
        &self.picture
    }

    /// `screen` is the whole monitor without the pointer, and is left that way.
    pub fn compose(
        &mut self,
        screen: &mut [u8],
        stride: usize,
        changed: &[Area],
        pointer: Option<Pointer>,
    ) {
        let now = pointer.map_or(Area::default(), |pointer| {
            cursor::covered(pointer.shape, pointer.x, pointer.y, self.size)
        });
        let mut areas = changed.to_vec();
        areas.push(self.pointer);
        areas.push(now);
        self.pointer = now;
        let under = pointer.map(|pointer| {
            let at = (pointer.x, pointer.y);
            cursor::draw(screen, stride, self.size, pointer.shape, at)
        });
        for area in gather(&areas, self.size) {
            self.converter
                .convert(screen, stride, area, &mut self.picture);
        }
        if let Some(under) = under {
            cursor::restore(screen, stride, &under);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stream::cursor::Format;

    const SIZE: (u32, u32) = (32, 20);

    fn screen() -> Vec<u8> {
        (0..SIZE.0 * SIZE.1 * 4)
            .map(|at| (at * 7 % 251) as u8)
            .collect()
    }

    fn fresh(screen: &[u8], pointer: Option<Pointer>) -> Vec<u8> {
        let mut composer = Composer::new(SIZE, (16, 10));
        let whole = [Area::new(0, 0, SIZE.0, SIZE.1)];
        composer.compose(&mut screen.to_vec(), 128, &whole, pointer);
        composer.picture.data
    }

    #[test]
    fn the_pointer_leaves_no_trail() {
        let shape = Shape::decode(Format::Color, 5, 5, 20, &[255; 100]).unwrap();
        let at = |x, y| Pointer {
            shape: &shape,
            x,
            y,
        };
        let mut composer = Composer::new(SIZE, (16, 10));
        let mut screen = screen();
        let before = screen.clone();
        composer.compose(&mut screen, 128, &[Area::new(0, 0, 32, 20)], Some(at(2, 2)));
        assert_eq!(composer.picture.data, fresh(&before, Some(at(2, 2))));
        composer.compose(&mut screen, 128, &[], Some(at(20, 11)));
        assert_eq!(composer.picture.data, fresh(&before, Some(at(20, 11))));
        composer.compose(&mut screen, 128, &[], None);
        assert_eq!(composer.picture.data, fresh(&before, None));
        assert_eq!(screen, before);
    }

    #[test]
    fn many_places_become_one() {
        let small: Vec<Area> = (0..30).map(|at| Area::new(at, 0, at + 1, 1)).collect();
        assert_eq!(gather(&small, SIZE), [Area::new(0, 0, 30, 1)]);
        assert_eq!(gather(&small[..3], SIZE).len(), 3);
        assert_eq!(gather(&[Area::default()], SIZE).len(), 0);
        let whole = Area::new(0, 0, 32, 20);
        assert_eq!(gather(&[whole, whole], SIZE), [whole]);
    }

    #[test]
    fn a_turned_picture_is_set_upright() {
        // Three wide and two high in memory, numbered from 0.
        let from: Vec<u8> = (0..6u8).flat_map(|n| [n; 4]).collect();
        let upright = |turn: Turn, size: (u32, u32)| {
            let mut to = vec![9; 24];
            turn.copy(&from, 12, &mut to, size, Area::new(0, 0, size.0, size.1));
            to.chunks(4).map(|pixel| pixel[0]).collect::<Vec<_>>()
        };
        assert_eq!(upright(Turn::None, (3, 2)), [0, 1, 2, 3, 4, 5]);
        assert_eq!(upright(Turn::Quarter, (2, 3)), [3, 0, 4, 1, 5, 2]);
        assert_eq!(upright(Turn::Half, (3, 2)), [5, 4, 3, 2, 1, 0]);
        assert_eq!(upright(Turn::ThreeQuarters, (2, 3)), [2, 5, 1, 4, 0, 3]);
    }

    #[test]
    fn a_changed_part_turns_with_it() {
        for turn in [Turn::None, Turn::Quarter, Turn::Half, Turn::ThreeQuarters] {
            let size = if matches!(turn, Turn::None | Turn::Half) {
                (30, 20)
            } else {
                (20, 30)
            };
            let part = Area::new(4, 3, 9, 5);
            let seen = turn.area(part, size);
            assert_eq!(seen.pixels(), part.pixels());
            for (x, y) in [(seen.left, seen.top), (seen.right - 1, seen.bottom - 1)] {
                let (across, down) = turn.origin((x, y), size);
                assert!(
                    (4..9).contains(&across) && (3..5).contains(&down),
                    "{turn:?}"
                );
            }
        }
    }
}
