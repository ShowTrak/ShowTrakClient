//! Linux: the DAMAGE extension knows whether anything was drawn, and the picture comes
//! through memory shared with the X server.

use std::ptr::NonNull;
use std::time::{Duration, Instant};

use rustix::fs::MemfdFlags;
use rustix::mm::{MapFlags, ProtFlags};
use x11rb::connection::Connection;
use x11rb::protocol::shm::ConnectionExt as _;
use x11rb::protocol::xproto::{ImageFormat, ImageOrder};
use x11rb::rust_connection::RustConnection;

use crate::damage::{Damage, gone};
use crate::input::Bounds;
use crate::stream::convert::Shrinker;

/// Some drivers put a picture on the screen without telling the X server. So a screen
/// that seems still is looked at all the same, this often.
const LOOK_ANYWAY: Duration = Duration::from_secs(5);

#[derive(Default)]
pub struct Desktop {
    server: Option<Server>,
    shown: Option<Shown>,
}

/// The monitor that is looked at.
struct Shown {
    bounds: Bounds,
    place: (i16, i16),
    size: (u32, u32),
    captured: Instant,
    shrinker: Option<Shrinker>,
}

struct Server {
    connection: RustConnection,
    root: u32,
    damage: Damage,
    shared: Option<Shared>,
}

/// Memory that the X server writes into.
struct Shared {
    segment: u32,
    start: NonNull<u8>,
    length: usize,
}

impl super::Screen for Desktop {
    fn look(&mut self, bounds: &Bounds) -> Result<bool, String> {
        let outcome = self.changed(bounds);
        if outcome.is_err() {
            // The X server may be another one by now.
            *self = Desktop::default();
        }
        outcome
    }

    fn size(&self) -> (u32, u32) {
        self.shown.as_ref().map_or((1, 1), |shown| shown.size)
    }

    fn picture(&mut self, size: (u32, u32), out: &mut Vec<u8>) -> Result<(), String> {
        let outcome = self.capture(size, out);
        if outcome.is_err() {
            *self = Desktop::default();
        }
        outcome
    }
}

impl Desktop {
    fn changed(&mut self, bounds: &Bounds) -> Result<bool, String> {
        if self.server.is_none() {
            self.server = Some(Server::open()?);
        }
        let server = self.server.as_mut().ok_or("no X server")?;
        // Asked before the picture is taken: what is drawn meanwhile counts next time.
        let drawn = server
            .damage
            .drawn_on(&server.connection, bounds)
            .map_err(gone)?;
        while server.connection.poll_for_event().map_err(gone)?.is_some() {}
        match &self.shown {
            Some(shown) if shown.bounds == *bounds => {
                Ok(drawn || shown.captured.elapsed() >= LOOK_ANYWAY)
            }
            _ => {
                let place = |at: f64| i16::try_from(at as i64).map_err(|_| "no such monitor");
                let side = |side: f64| u16::try_from(side as i64).map_err(|_| "no such monitor");
                self.shown = Some(Shown {
                    bounds: *bounds,
                    place: (place(bounds.x)?, place(bounds.y)?),
                    size: (side(bounds.width)?.into(), side(bounds.height)?.into()),
                    captured: Instant::now(),
                    shrinker: None,
                });
                Ok(true)
            }
        }
    }

    fn capture(&mut self, size: (u32, u32), out: &mut Vec<u8>) -> Result<(), String> {
        let server = self.server.as_mut().ok_or("no X server")?;
        let shown = self.shown.as_mut().ok_or("no monitor")?;
        let (width, height) = shown.size;
        let stride = width as usize * 4;
        let shared = server.shared(stride * height as usize)?;
        shown.captured = Instant::now();
        server
            .connection
            .shm_get_image(
                server.root,
                shown.place.0,
                shown.place.1,
                width as u16,
                height as u16,
                !0,
                ImageFormat::Z_PIXMAP.into(),
                shared.0,
                0,
            )
            .map_err(gone)?
            .reply()
            .map_err(|error| format!("cannot copy the screen: {error}"))?;
        // Nobody writes in it until the next one is asked for.
        let picture = unsafe { std::slice::from_raw_parts(shared.1.as_ptr(), shared.2) };
        let shrinker = match shown.shrinker.take() {
            Some(made) if made.target() == size => made,
            _ => Shrinker::new(shown.size, size),
        };
        shown.shrinker.insert(shrinker).shrink(picture, stride, out);
        Ok(())
    }
}

impl Server {
    fn open() -> Result<Server, String> {
        let (connection, screen) =
            x11rb::connect(None).map_err(|error| format!("cannot reach the X server: {error}"))?;
        let setup = connection.setup();
        let root = &setup.roots[screen];
        let red = root
            .allowed_depths
            .iter()
            .flat_map(|depth| &depth.visuals)
            .find(|visual| visual.visual_id == root.root_visual)
            .map(|visual| visual.red_mask);
        let bits = setup
            .pixmap_formats
            .iter()
            .find(|format| format.depth == root.root_depth)
            .map(|format| format.bits_per_pixel);
        if setup.image_byte_order != ImageOrder::LSB_FIRST
            || red != Some(0x00ff_0000)
            || bits != Some(32)
        {
            return Err("this X server has other colours than ours".into());
        }
        let root = root.root;
        let damage = Damage::open(&connection, root)?;
        Ok(Server {
            connection,
            root,
            damage,
            shared: None,
        })
    }

    /// Shared memory of at least this many bytes: what the X server calls it, and where.
    fn shared(&mut self, length: usize) -> Result<(u32, NonNull<u8>, usize), String> {
        if self
            .shared
            .as_ref()
            .is_none_or(|shared| shared.length != length)
        {
            if let Some(old) = self.shared.take() {
                let _ = self.connection.shm_detach(old.segment);
            }
            self.shared = Some(Shared::new(&self.connection, length)?);
        }
        let shared = self.shared.as_ref().ok_or("no shared memory")?;
        Ok((shared.segment, shared.start, shared.length))
    }
}

impl Shared {
    fn new(connection: &RustConnection, length: usize) -> Result<Shared, String> {
        let failed = |error| format!("no memory for a picture: {error}");
        let file =
            rustix::fs::memfd_create("showtrak-still", MemfdFlags::CLOEXEC).map_err(failed)?;
        rustix::fs::ftruncate(&file, length as u64).map_err(failed)?;
        let start = unsafe {
            rustix::mm::mmap(
                std::ptr::null_mut(),
                length,
                ProtFlags::READ,
                MapFlags::SHARED,
                &file,
                0,
            )
        }
        .map_err(failed)?;
        let shared = Shared {
            segment: connection.generate_id().map_err(gone)?,
            start: NonNull::new(start.cast()).ok_or("no memory for a picture")?,
            length,
        };
        // Without the extension, or to an X server on another machine, this fails.
        connection
            .shm_attach_fd(shared.segment, file, false)
            .map_err(|error| format!("this X server shares no memory: {error}"))?
            .check()
            .map_err(|error| format!("this X server shares no memory: {error}"))?;
        Ok(shared)
    }
}

impl Drop for Shared {
    fn drop(&mut self) {
        unsafe {
            let _ = rustix::mm::munmap(self.start.as_ptr().cast(), self.length);
        }
    }
}
