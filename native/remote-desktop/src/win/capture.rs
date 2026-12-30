//! One monitor, as a series of pictures ready to compress. Which way they were
//! captured and converted stays in here.

use std::time::{Duration, Instant};

use windows::Win32::Graphics::Direct3D11::{
    D3D11_MAP_READ_WRITE, D3D11_TEXTURE2D_DESC, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;

use super::dxgi::{self, Card, Duplication, Next, PointerState, Trouble};
use super::gdi::{Gdi, Monitor};
use super::gpu::{self, Gpu, Mapped};
use super::timing;
use crate::stream::compose::{Composer, Pointer, Turn, gather};
use crate::stream::convert::Nv12;
use crate::stream::cursor::Area;

/// GDI has to look to know whether anything changed. This often while it does,
const LOOK_FAST: Duration = Duration::from_millis(30);
/// and this often once it has not for a while.
const LOOK_SLOW: Duration = Duration::from_millis(200);
const QUIET: Duration = Duration::from_secs(1);
/// How long an empty first picture gets to be followed by a real one.
const BLANK: Duration = Duration::from_millis(400);

/// A picture to compress.
pub enum Frame<'a> {
    Memory(&'a Nv12),
    Card(ID3D11Texture2D),
}

/// Where the picture is converted.
enum Canvas {
    Card(Gpu),
    /// The screen as it is on the card, in memory. `upright` is a turned copy.
    Memory {
        screen: ID3D11Texture2D,
        upright: Option<Vec<u8>>,
        composer: Composer,
        changed: Vec<Area>,
    },
}

enum Method {
    Duplication {
        duplication: Duplication,
        canvas: Option<Canvas>,
        /// Since when there has been nothing but an empty picture.
        blank: Option<Instant>,
    },
    Gdi {
        gdi: Gdi,
        composer: Composer,
        looked: Instant,
        moved: Instant,
        changed: Area,
    },
}

pub struct Capture {
    monitor: Monitor,
    target: (u32, u32),
    method: Method,
}

impl Capture {
    /// Through Desktop Duplication.
    pub fn duplicate(
        card: &Card,
        monitor: Monitor,
        target: (u32, u32),
    ) -> Result<Capture, Trouble> {
        let (_, output) = dxgi::find(&monitor.name).map_err(Trouble::Refused)?;
        Ok(Capture {
            monitor,
            target,
            method: Method::Duplication {
                duplication: Duplication::open(card, &output)?,
                canvas: None,
                blank: None,
            },
        })
    }

    pub fn gdi(monitor: Monitor, target: (u32, u32)) -> Result<Capture, String> {
        let now = Instant::now();
        Ok(Capture {
            monitor,
            target,
            method: Method::Gdi {
                gdi: Gdi::open(monitor)?,
                composer: Composer::new(monitor.size(), target),
                looked: now - LOOK_SLOW,
                moved: now,
                changed: Area::default(),
            },
        })
    }

    pub fn describe(&self) -> &'static str {
        match &self.method {
            Method::Duplication {
                canvas: Some(Canvas::Card(_)),
                ..
            } => "duplication, converted on the card",
            Method::Duplication { .. } => "duplication, converted in memory",
            Method::Gdi { .. } => "GDI",
        }
    }

    /// Wait for the picture to change, but no longer than this. True when it did.
    pub fn next(
        &mut self,
        card: Option<&Card>,
        longest: Duration,
        on_card: bool,
    ) -> Result<bool, Trouble> {
        let (monitor, target) = (self.monitor, self.target);
        match &mut self.method {
            Method::Duplication {
                duplication,
                canvas,
                blank,
            } => {
                let card = card.ok_or(Trouble::CardGone)?;
                let longest = if blank.is_some() {
                    longest.min(BLANK)
                } else {
                    longest
                };
                let next = duplication.next(longest)?;
                let real = matches!(next, Next::Picture(..));
                // Maybe the screen really is as empty as that.
                if !real && blank.is_some_and(|since| since.elapsed() >= BLANK) {
                    *blank = None;
                    duplication.empty = true;
                    return Ok(true);
                }
                let (texture, areas) = match next {
                    Next::Picture(texture, areas) | Next::Blank(texture, areas) => (texture, areas),
                    Next::Pointer => return Ok(canvas.is_some() && blank.is_none()),
                    Next::Nothing => return Ok(false),
                };
                if canvas.is_none() {
                    let size = monitor.size();
                    let made = Canvas::new(card, &texture, size, duplication.turn, target, on_card);
                    *canvas = Some(made.map_err(Trouble::Refused)?);
                }
                if let Some(canvas) = canvas {
                    let _timed = timing::span("copy");
                    canvas.update(card, &texture, areas);
                }
                *blank = (!real).then(|| blank.unwrap_or_else(Instant::now));
                Ok(real)
            }
            Method::Gdi {
                gdi,
                looked,
                moved,
                changed,
                ..
            } => {
                let pause = if moved.elapsed() < QUIET {
                    LOOK_FAST
                } else {
                    LOOK_SLOW
                };
                let due = pause.saturating_sub(looked.elapsed());
                std::thread::sleep(due.min(longest));
                if due > longest {
                    return Ok(false);
                }
                *looked = Instant::now();
                let area = gdi.grab().map_err(|_| Trouble::Lost)?;
                if area.is_empty() {
                    return Ok(false);
                }
                *moved = Instant::now();
                *changed = changed.union(&area);
                Ok(true)
            }
        }
    }

    /// Look often from now on. Only GDI has to be told.
    pub fn expect_change(&mut self) {
        if let Method::Gdi { moved, .. } = &mut self.method {
            *moved = Instant::now();
        }
    }

    /// The picture as it is now. `on_card`: the encoder can take it there.
    pub fn frame(&mut self, card: Option<&Card>, on_card: bool) -> Result<Frame<'_>, Trouble> {
        match &mut self.method {
            Method::Duplication {
                duplication,
                canvas,
                ..
            } => {
                let _timed = timing::span("convert");
                let card = card.ok_or(Trouble::CardGone)?;
                let canvas = canvas.as_mut().ok_or(Trouble::Lost)?;
                canvas.frame(
                    card,
                    duplication.turn,
                    self.monitor.size(),
                    &duplication.pointer,
                    on_card,
                )
            }
            Method::Gdi {
                gdi,
                composer,
                changed,
                ..
            } => {
                let stride = gdi.monitor().size().0 as usize * 4;
                let area = std::mem::take(changed);
                composer.compose(gdi.picture(), stride, &[area], None);
                Ok(Frame::Memory(composer.picture()))
            }
        }
    }
}

impl Canvas {
    fn new(
        card: &Card,
        texture: &ID3D11Texture2D,
        size: (u32, u32),
        turn: Turn,
        target: (u32, u32),
        on_card: bool,
    ) -> Result<Canvas, String> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { texture.GetDesc(&mut desc) };
        let memory = (desc.Width, desc.Height);
        if on_card {
            match Gpu::new(card, memory, size, turn, target) {
                Ok(gpu) => return Ok(Canvas::Card(gpu)),
                Err(error) => eprintln!("converting in memory instead: {error}"),
            }
        }
        Ok(Canvas::Memory {
            screen: gpu::staging(&card.device, memory, DXGI_FORMAT_B8G8R8A8_UNORM, true)?,
            upright: (turn != Turn::None).then(|| vec![0; size.0 as usize * size.1 as usize * 4]),
            composer: Composer::new(size, target),
            changed: Vec::new(),
        })
    }

    fn update(&mut self, card: &Card, frame: &ID3D11Texture2D, areas: Vec<Area>) {
        match self {
            Canvas::Card(gpu) => gpu.update(frame, &areas),
            Canvas::Memory {
                screen, changed, ..
            } => {
                gpu::copy_areas(&card.context, frame, screen, &areas);
                changed.extend(areas);
            }
        }
    }

    fn frame(
        &mut self,
        card: &Card,
        turn: Turn,
        size: (u32, u32),
        pointer: &PointerState,
        on_card: bool,
    ) -> Result<Frame<'_>, Trouble> {
        match self {
            Canvas::Card(gpu) => {
                let texture = gpu.draw(pointer).map_err(Trouble::Refused)?;
                if on_card {
                    return Ok(Frame::Card(texture));
                }
                Ok(Frame::Memory(gpu.read(&texture).map_err(Trouble::Refused)?))
            }
            Canvas::Memory {
                screen,
                upright,
                composer,
                changed,
            } => {
                let shown = pointer
                    .shape
                    .as_ref()
                    .filter(|_| pointer.visible)
                    .map(|shape| Pointer {
                        shape,
                        x: pointer.x,
                        y: pointer.y,
                    });
                let mut desc = D3D11_TEXTURE2D_DESC::default();
                unsafe { screen.GetDesc(&mut desc) };
                let areas: Vec<Area> = std::mem::take(changed)
                    .into_iter()
                    .map(|area| turn.area(area, size))
                    .collect();
                let areas = gather(&areas, size);
                let mut mapped = {
                    let _timed = timing::span("map");
                    Mapped::new(&card.context, screen, D3D11_MAP_READ_WRITE, desc.Height)
                        .map_err(|_| Trouble::CardGone)?
                };
                let stride = mapped.stride;
                if let Some(upright) = upright {
                    for area in &areas {
                        turn.copy(mapped.bytes(), stride, upright, size, *area);
                    }
                    drop(mapped);
                    composer.compose(upright, size.0 as usize * 4, &areas, shown);
                } else {
                    composer.compose(mapped.bytes_mut(), stride, &areas, shown);
                }
                Ok(Frame::Memory(composer.picture()))
            }
        }
    }
}
