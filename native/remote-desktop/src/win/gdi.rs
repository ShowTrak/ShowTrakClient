//! Capture through GDI, for where Desktop Duplication is refused: some hybrid
//! graphics, and too many programs capturing at once. It cannot say whether
//! anything changed, so that has to be found out by looking.

use std::ffi::c_void;

use windows::Win32::Foundation::{LPARAM, RECT};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleDC, CreateDIBSection,
    DIB_RGB_COLORS, DeleteDC, DeleteObject, EnumDisplayMonitors, GdiFlush, GetDC, GetMonitorInfoW,
    HBITMAP, HDC, HGDIOBJ, HMONITOR, MONITORINFO, MONITORINFOEXW, ReleaseDC, SRCCOPY, SelectObject,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CURSOR_SHOWING, CURSORINFO, DI_NORMAL, DrawIconEx, GetCursorInfo, GetIconInfo, ICONINFO,
};
use windows::core::BOOL;

use super::system::failed;
use crate::input::Bounds;
use crate::stream::cursor::Area;

/// A monitor as Windows knows it: the name stays when the resolution changes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Monitor {
    pub name: [u16; 32],
    pub bounds: Bounds,
}

impl Monitor {
    pub fn size(&self) -> (u32, u32) {
        (self.bounds.width as u32, self.bounds.height as u32)
    }

    pub fn all() -> Vec<Monitor> {
        unsafe extern "system" fn found(
            monitor: HMONITOR,
            _: HDC,
            _: *mut RECT,
            list: LPARAM,
        ) -> BOOL {
            // The list outlives the call below, which is the only place this is used.
            let list = unsafe { &mut *(list.0 as *mut Vec<Monitor>) };
            let mut info = MONITORINFOEXW::default();
            info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
            let base: *mut MONITORINFO = (&raw mut info).cast();
            if unsafe { GetMonitorInfoW(monitor, base) }.as_bool() {
                let rect = info.monitorInfo.rcMonitor;
                list.push(Monitor {
                    name: info.szDevice,
                    bounds: Bounds {
                        x: f64::from(rect.left),
                        y: f64::from(rect.top),
                        width: f64::from(rect.right - rect.left),
                        height: f64::from(rect.bottom - rect.top),
                    },
                });
            }
            true.into()
        }
        let mut list: Vec<Monitor> = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(None, None, Some(found), LPARAM(&raw mut list as isize));
        }
        list
    }

    /// The monitor somebody means with these bounds. They come from another program's
    /// arithmetic, so a few pixels off is still that monitor.
    pub fn at(bounds: &Bounds) -> Option<Monitor> {
        Monitor::all()
            .into_iter()
            .map(|monitor| (overlap(&monitor.bounds, bounds), monitor))
            .filter(|(overlap, _)| *overlap > 0.6)
            .max_by(|a, b| a.0.total_cmp(&b.0))
            .map(|(_, monitor)| monitor)
    }

    pub fn named(name: &[u16; 32]) -> Option<Monitor> {
        Monitor::all()
            .into_iter()
            .find(|monitor| monitor.name == *name)
    }
}

/// How much two rectangles share, from 0 to 1.
fn overlap(a: &Bounds, b: &Bounds) -> f64 {
    let shared = |start_a: f64, size_a: f64, start_b: f64, size_b: f64| {
        ((start_a + size_a).min(start_b + size_b) - start_a.max(start_b)).max(0.0)
    };
    let both = shared(a.x, a.width, b.x, b.width) * shared(a.y, a.height, b.y, b.height);
    both / (a.width * a.height + b.width * b.height - both)
}

/// The desktop's own drawing surface.
struct ScreenDc(HDC);

impl Drop for ScreenDc {
    fn drop(&mut self) {
        unsafe {
            ReleaseDC(None, self.0);
        }
    }
}

pub struct Gdi {
    monitor: Monitor,
    memory: HDC,
    bitmap: HBITMAP,
    before: HGDIOBJ,
    bits: *mut u8,
    length: usize,
    /// The picture as it was last time, to see what changed.
    last: Vec<u8>,
}

impl Gdi {
    pub fn open(monitor: Monitor) -> Result<Gdi, String> {
        let (width, height) = monitor.size();
        let header = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                // Negative: the first line in memory is the top one.
                biHeight: -(height as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut c_void = std::ptr::null_mut();
        unsafe {
            let bitmap = CreateDIBSection(None, &header, DIB_RGB_COLORS, &mut bits, None, 0)
                .map_err(failed("cannot make a picture of the screen"))?;
            let memory = CreateCompatibleDC(None);
            let before = SelectObject(memory, bitmap.into());
            Ok(Gdi {
                monitor,
                memory,
                bitmap,
                before,
                bits: bits.cast(),
                length: width as usize * height as usize * 4,
                last: Vec::new(),
            })
        }
    }

    pub fn monitor(&self) -> &Monitor {
        &self.monitor
    }

    /// Take a picture, pointer included. Answers which part changed since the last.
    pub fn grab(&mut self) -> Result<Area, String> {
        let (width, height) = self.monitor.size();
        let (x, y) = (self.monitor.bounds.x as i32, self.monitor.bounds.y as i32);
        unsafe {
            // Asked for every time: it belongs to the desktop this thread is on now.
            let screen = ScreenDc(GetDC(None));
            BitBlt(
                self.memory,
                0,
                0,
                width as i32,
                height as i32,
                Some(screen.0),
                x,
                y,
                SRCCOPY | CAPTUREBLT,
            )
            .map_err(failed("cannot copy the screen"))?;
            self.draw_pointer(x, y);
            let _ = GdiFlush();
        }
        let picture = unsafe { std::slice::from_raw_parts(self.bits, self.length) };
        if self.last.is_empty() {
            self.last = picture.to_vec();
            return Ok(Area::new(0, 0, width, height));
        }
        let changed = changed_lines(&self.last, picture, width as usize * 4);
        if !changed.is_empty() {
            let bytes = changed.top as usize * width as usize * 4
                ..changed.bottom as usize * width as usize * 4;
            self.last[bytes.clone()].copy_from_slice(&picture[bytes]);
        }
        Ok(changed)
    }

    /// The last picture. Nobody else draws into it.
    pub fn picture(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.bits, self.length) }
    }

    unsafe fn draw_pointer(&self, x: i32, y: i32) {
        unsafe {
            let mut pointer = CURSORINFO {
                cbSize: size_of::<CURSORINFO>() as u32,
                ..Default::default()
            };
            if GetCursorInfo(&mut pointer).is_err() || pointer.flags != CURSOR_SHOWING {
                return;
            }
            let mut icon = ICONINFO::default();
            if GetIconInfo(pointer.hCursor.into(), &mut icon).is_err() {
                return;
            }
            let _ = DrawIconEx(
                self.memory,
                pointer.ptScreenPos.x - x - icon.xHotspot as i32,
                pointer.ptScreenPos.y - y - icon.yHotspot as i32,
                pointer.hCursor.into(),
                0,
                0,
                0,
                None,
                DI_NORMAL,
            );
            let _ = DeleteObject(icon.hbmMask.into());
            let _ = DeleteObject(icon.hbmColor.into());
        }
    }
}

impl Drop for Gdi {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.memory, self.before);
            let _ = DeleteDC(self.memory);
            let _ = DeleteObject(self.bitmap.into());
        }
    }
}

/// From the first to the last line that differs.
fn changed_lines(before: &[u8], after: &[u8], stride: usize) -> Area {
    let differs = |(a, b): (&[u8], &[u8])| a != b;
    let mut lines = before.chunks_exact(stride).zip(after.chunks_exact(stride));
    let Some(first) = lines.position(differs) else {
        return Area::default();
    };
    let count = before.len() / stride;
    let last = lines.rposition(differs).map_or(first, |at| first + 1 + at);
    debug_assert!(last < count);
    Area::new(0, first as u32, (stride / 4) as u32, last as u32 + 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_lines_that_changed() {
        let before = vec![0u8; 8 * 6];
        let mut after = before.clone();
        assert!(changed_lines(&before, &after, 8).is_empty());
        after[2 * 8 + 3] = 1;
        assert_eq!(changed_lines(&before, &after, 8), Area::new(0, 2, 2, 3));
        after[4 * 8] = 1;
        assert_eq!(changed_lines(&before, &after, 8), Area::new(0, 2, 2, 5));
    }

    #[test]
    fn overlap_is_a_share() {
        let monitor = |x: f64, width: f64| Bounds {
            x,
            y: 0.0,
            width,
            height: 100.0,
        };
        assert_eq!(overlap(&monitor(0.0, 100.0), &monitor(0.0, 100.0)), 1.0);
        assert_eq!(overlap(&monitor(0.0, 100.0), &monitor(100.0, 100.0)), 0.0);
        assert!(overlap(&monitor(0.0, 100.0), &monitor(1.0, 100.0)) > 0.9);
    }
}
