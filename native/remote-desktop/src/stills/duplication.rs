//! Windows: Desktop Duplication knows whether anything was drawn, and hands the picture
//! over on the graphics card. There it is made smaller before it is read back, which is
//! most of the work on a large screen.

use std::time::{Duration, Instant};

use windows::Win32::Graphics::Direct3D11::{
    D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE, D3D11_MAP_READ,
    D3D11_RESOURCE_MISC_GENERATE_MIPS, D3D11_TEXTURE2D_DESC, ID3D11ShaderResourceView,
    ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;

use crate::input::Bounds;
use crate::stream::compose::Turn;
use crate::stream::convert::Shrinker;
use crate::stream::cursor::Area;
use crate::win::dxgi::{self, Card, Duplication, Next, Trouble};
use crate::win::gdi::Monitor;
use crate::win::gpu::{self, Mapped};
use crate::win::system::failed;

/// How long a monitor that was just opened gets to show something.
const FIRST: Duration = Duration::from_millis(400);
/// The last picture is kept until the next one is wanted: as long as it is, Windows does
/// not copy every change on the screen for us. But it then takes one more turn of the
/// desktop before it hands over what came after it. Nothing is ever lost, so without this
/// wait a moving screen would just seem still every other time.
const SETTLE: Duration = Duration::from_millis(40);

#[derive(Default)]
pub struct Desktop {
    card: Option<Card>,
    shown: Option<Shown>,
}

/// The monitor that is looked at.
struct Shown {
    monitor: Monitor,
    duplication: Duplication,
    /// What is on it, on the card.
    screen: Copy,
    reader: Option<Reader>,
}

/// The screen as it was last seen.
enum Copy {
    /// With every half, quarter and so on of it, made when they are needed.
    Halved {
        texture: ID3D11Texture2D,
        view: ID3D11ShaderResourceView,
        fresh: bool,
    },
    /// Where there is no card, in memory that can be read as it is.
    Plain(ID3D11Texture2D),
}

/// What it takes to read it in one size.
struct Reader {
    size: (u32, u32),
    /// How often it is halved on the card first.
    level: u32,
    staging: Option<ID3D11Texture2D>,
    shrinker: Shrinker,
    turned: Vec<u8>,
}

impl super::Screen for Desktop {
    fn look(&mut self, bounds: &Bounds) -> Result<bool, String> {
        let monitor = Monitor::at(bounds).ok_or("that monitor is not there")?;
        // Another resolution, another desktop or another driver: open it once more.
        for _ in 0..2 {
            match self.changed(monitor) {
                Ok(changed) => return Ok(changed),
                Err(Trouble::Lost) => self.shown = None,
                Err(Trouble::CardGone) => *self = Desktop::default(),
                Err(Trouble::Refused(error)) => {
                    *self = Desktop::default();
                    return Err(error);
                }
            }
        }
        Err("Windows does not show the desktop now".into())
    }

    fn size(&self) -> (u32, u32) {
        self.shown
            .as_ref()
            .map_or((1, 1), |shown| shown.monitor.size())
    }

    fn picture(&mut self, size: (u32, u32), out: &mut Vec<u8>) -> Result<(), String> {
        let (Some(card), Some(shown)) = (&self.card, &mut self.shown) else {
            return Err("no monitor is open".into());
        };
        let outcome = shown.read(card, size, out);
        if outcome.is_err() {
            *self = Desktop::default();
        }
        outcome
    }
}

impl Desktop {
    fn changed(&mut self, monitor: Monitor) -> Result<bool, Trouble> {
        if let (Some(card), Some(shown)) = (&self.card, &mut self.shown)
            && shown.monitor == monitor
        {
            let wait = if shown.duplication.held() {
                SETTLE
            } else {
                Duration::ZERO
            };
            return Ok(match shown.duplication.next(wait)? {
                Next::Picture(texture, areas) | Next::Blank(texture, areas) => {
                    shown.screen.update(card, &texture, &areas);
                    true
                }
                Next::Pointer | Next::Nothing => false,
            });
        }
        // The old one goes first: Windows has only so many.
        self.shown = None;
        let (adapter, output) = dxgi::find(&monitor.name).map_err(Trouble::Refused)?;
        if self.card.as_ref().is_none_or(|card| !card.is(&adapter)) {
            self.card = Some(Card::open(&adapter).map_err(Trouble::Refused)?);
        }
        let card = self.card.as_ref().ok_or(Trouble::CardGone)?;
        let mut duplication = Duplication::open(card, &output)?;
        let opened = Instant::now();
        // The first answer can be empty: black, until Windows next draws the screen. On a
        // still one that may take for ever, so then somebody else has to take the picture.
        let screen = loop {
            let left = FIRST
                .checked_sub(opened.elapsed())
                .ok_or_else(|| Trouble::Refused("Windows gave no picture".into()))?;
            if let Next::Picture(texture, areas) = duplication.next(left)? {
                let mut screen = Copy::new(card, &texture).map_err(Trouble::Refused)?;
                screen.update(card, &texture, &areas);
                break screen;
            }
        };
        self.shown = Some(Shown {
            monitor,
            duplication,
            screen,
            reader: None,
        });
        Ok(true)
    }
}

impl Copy {
    fn new(card: &Card, like: &ID3D11Texture2D) -> Result<Copy, String> {
        let (width, height, _) = measure(like);
        if !card.software {
            match Copy::halved(card, (width, height)) {
                Ok(copy) => return Ok(copy),
                Err(error) => eprintln!("the whole screen is read back: {error}"),
            }
        }
        let format = DXGI_FORMAT_B8G8R8A8_UNORM;
        gpu::staging(&card.device, (width, height), format, false).map(Copy::Plain)
    }

    fn halved(card: &Card, size: (u32, u32)) -> Result<Copy, String> {
        let bind = D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0;
        let desc = D3D11_TEXTURE2D_DESC {
            // All of them, down to one pixel.
            MipLevels: 0,
            MiscFlags: D3D11_RESOURCE_MISC_GENERATE_MIPS.0 as u32,
            ..gpu::texture_desc(size, DXGI_FORMAT_B8G8R8A8_UNORM, bind)
        };
        let texture = gpu::create(&card.device, &desc, None)?;
        Ok(Copy::Halved {
            view: gpu::view(&card.device, &texture)?,
            texture,
            fresh: false,
        })
    }

    fn update(&mut self, card: &Card, from: &ID3D11Texture2D, areas: &[Area]) {
        let to = match self {
            Copy::Halved { texture, fresh, .. } => {
                *fresh = false;
                texture
            }
            Copy::Plain(texture) => texture,
        };
        gpu::copy_areas(&card.context, from, to, areas);
    }
}

impl Shown {
    fn read(&mut self, card: &Card, size: (u32, u32), out: &mut Vec<u8>) -> Result<(), String> {
        let turn = self.duplication.turn;
        let reader = match self.reader.take() {
            Some(made) if made.size == size => made,
            _ => Reader::new(card, &self.screen, size, turn)?,
        };
        let reader = self.reader.insert(reader);
        let texture = match (&mut self.screen, &reader.staging) {
            (
                Copy::Halved {
                    texture,
                    view,
                    fresh,
                },
                Some(staging),
            ) => {
                unsafe {
                    if reader.level > 0 && !std::mem::replace(fresh, true) {
                        card.context.GenerateMips(&*view);
                    }
                    card.context.CopySubresourceRegion(
                        staging,
                        0,
                        0,
                        0,
                        0,
                        &*texture,
                        reader.level,
                        None,
                    );
                }
                staging
            }
            (Copy::Plain(texture) | Copy::Halved { texture, .. }, _) => &*texture,
        };
        let mapped = Mapped::new(&card.context, texture, D3D11_MAP_READ, measure(texture).1)
            .map_err(failed("the picture cannot be read back"))?;
        if turn == Turn::None {
            reader.shrinker.shrink(mapped.bytes(), mapped.stride, out);
            return Ok(());
        }
        let Reader {
            shrinker, turned, ..
        } = reader;
        shrinker.shrink(mapped.bytes(), mapped.stride, turned);
        out.clear();
        out.resize(turned.len(), 0);
        let stride = shrinker.target().0 as usize * 4;
        turn.copy(turned, stride, out, size, Area::new(0, 0, size.0, size.1));
        Ok(())
    }
}

impl Reader {
    fn new(card: &Card, screen: &Copy, size: (u32, u32), turn: Turn) -> Result<Reader, String> {
        // As it lies in memory, which for a turned monitor is not as it is seen.
        let target = match turn {
            Turn::None | Turn::Half => size,
            Turn::Quarter | Turn::ThreeQuarters => (size.1, size.0),
        };
        let (level, from, staging) = match screen {
            Copy::Plain(texture) => {
                let (width, height, _) = measure(texture);
                (0, (width, height), None)
            }
            Copy::Halved { texture, .. } => {
                let (width, height, levels) = measure(texture);
                let (level, from) = halve((width, height), target, levels);
                let format = DXGI_FORMAT_B8G8R8A8_UNORM;
                let staging = gpu::staging(&card.device, from, format, false)?;
                (level, from, Some(staging))
            }
        };
        Ok(Reader {
            size,
            level,
            staging,
            shrinker: Shrinker::new(from, target),
            turned: Vec::new(),
        })
    }
}

/// How often a picture can be halved without getting too small, and its size then.
fn halve(from: (u32, u32), target: (u32, u32), levels: u32) -> (u32, (u32, u32)) {
    let at = |level: u32| (from.0 >> level, from.1 >> level);
    let level = (1..levels)
        .take_while(|level| at(*level).0 >= target.0 && at(*level).1 >= target.1)
        .last()
        .unwrap_or(0);
    (level, at(level))
}

/// Width, height and how many sizes it has.
fn measure(texture: &ID3D11Texture2D) -> (u32, u32, u32) {
    let mut desc = D3D11_TEXTURE2D_DESC::default();
    unsafe { texture.GetDesc(&mut desc) };
    (desc.Width, desc.Height, desc.MipLevels)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn halved_as_often_as_the_size_allows() {
        assert_eq!(halve((1920, 1080), (832, 468), 11), (1, (960, 540)));
        assert_eq!(halve((3840, 2160), (832, 468), 12), (2, (960, 540)));
        assert_eq!(halve((1920, 1080), (1280, 720), 11), (0, (1920, 1080)));
        assert_eq!(halve((1920, 1080), (1920, 1080), 11), (0, (1920, 1080)));
        assert_eq!(halve((8, 8), (1, 1), 4), (3, (1, 1)));
    }
}
