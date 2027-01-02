//! Capture through Desktop Duplication: Windows hands over each new picture of a
//! monitor on the graphics card, with the places that changed, and waits quietly
//! while nothing does.

use std::time::Duration;

use windows::Win32::Foundation::{E_ACCESSDENIED, HMODULE, LUID, RECT};
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL, D3D_FEATURE_LEVEL_10_0, D3D_FEATURE_LEVEL_10_1,
    D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION, ID3D11Device, ID3D11DeviceContext,
    ID3D11Multithread, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_MODE_ROTATION_ROTATE90, DXGI_MODE_ROTATION_ROTATE180,
    DXGI_MODE_ROTATION_ROTATE270,
};
use windows::Win32::Graphics::Dxgi::{
    DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_ERROR_ACCESS_DENIED, DXGI_ERROR_ACCESS_LOST,
    DXGI_ERROR_DEVICE_HUNG, DXGI_ERROR_DEVICE_REMOVED, DXGI_ERROR_DEVICE_RESET,
    DXGI_ERROR_INVALID_CALL, DXGI_ERROR_SESSION_DISCONNECTED, DXGI_ERROR_WAIT_TIMEOUT,
    DXGI_OUTDUPL_FRAME_INFO, DXGI_OUTDUPL_MOVE_RECT, DXGI_OUTDUPL_POINTER_SHAPE_INFO,
    DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR, DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR,
    DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME, IDXGIAdapter1, IDXGIDevice, IDXGIFactory1,
    IDXGIOutput, IDXGIOutput1, IDXGIOutput5, IDXGIOutputDuplication, IDXGIResource,
};
use windows::core::{GUID, HRESULT, Interface};

use super::system::{failed, system_function};
use super::timing;
use crate::stream::compose::Turn;
use crate::stream::cursor::{Area, Format, Shape};

/// How low the capture ranks on the graphics card, from -7 to 7. The show is first.
const GPU_PRIORITY: i32 = -4;

/// A graphics card that drives a monitor, opened.
#[derive(Clone)]
pub struct Card {
    pub device: ID3D11Device,
    pub context: ID3D11DeviceContext,
    pub name: String,
    pub luid: LUID,
    /// Windows' own renderer, on the processor: no card, or no driver for it.
    pub software: bool,
}

type CreateFactory = unsafe extern "system" fn(*const GUID, *mut *mut core::ffi::c_void) -> HRESULT;
type CreateDevice = unsafe extern "system" fn(
    *mut core::ffi::c_void,
    i32,
    HMODULE,
    u32,
    *const D3D_FEATURE_LEVEL,
    u32,
    u32,
    *mut *mut core::ffi::c_void,
    *mut D3D_FEATURE_LEVEL,
    *mut *mut core::ffi::c_void,
) -> HRESULT;

pub fn factory() -> Result<IDXGIFactory1, String> {
    let create = system_function!("dxgi.dll", "CreateDXGIFactory1", CreateFactory)?;
    let mut raw = std::ptr::null_mut();
    unsafe {
        create(&IDXGIFactory1::IID, &mut raw)
            .ok()
            .map_err(failed("cannot list the graphics cards"))?;
        Ok(IDXGIFactory1::from_raw(raw))
    }
}

pub fn cards(factory: &IDXGIFactory1) -> impl Iterator<Item = IDXGIAdapter1> + '_ {
    (0..).map_while(move |at| unsafe { factory.EnumAdapters1(at) }.ok())
}

pub fn outputs(card: &IDXGIAdapter1) -> impl Iterator<Item = IDXGIOutput> + '_ {
    (0..).map_while(move |at| unsafe { card.EnumOutputs(at) }.ok())
}

/// The output Windows calls by this name, and the card it is on.
pub fn find(name: &[u16; 32]) -> Result<(IDXGIAdapter1, IDXGIOutput), String> {
    let factory = factory()?;
    for card in cards(&factory) {
        let output = outputs(&card)
            .find(|output| unsafe { output.GetDesc() }.is_ok_and(|desc| desc.DeviceName == *name));
        if let Some(output) = output {
            return Ok((card, output));
        }
    }
    Err("no graphics card shows this monitor".into())
}

pub fn text(units: &[u16]) -> String {
    let end = units
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(units.len());
    String::from_utf16_lossy(&units[..end]).trim().to_owned()
}

impl Card {
    /// Whether this is the one that was opened.
    pub fn is(&self, adapter: &IDXGIAdapter1) -> bool {
        unsafe { adapter.GetDesc1() }.is_ok_and(|desc| {
            (desc.AdapterLuid.LowPart, desc.AdapterLuid.HighPart)
                == (self.luid.LowPart, self.luid.HighPart)
        })
    }

    pub fn open(adapter: &IDXGIAdapter1) -> Result<Card, String> {
        let create = system_function!("d3d11.dll", "D3D11CreateDevice", CreateDevice)?;
        let desc = unsafe { adapter.GetDesc1() }.map_err(failed("cannot read a graphics card"))?;
        let levels = [
            D3D_FEATURE_LEVEL_11_1,
            D3D_FEATURE_LEVEL_11_0,
            D3D_FEATURE_LEVEL_10_1,
            D3D_FEATURE_LEVEL_10_0,
        ];
        let (mut device, mut context) = (std::ptr::null_mut(), std::ptr::null_mut());
        let mut level = D3D_FEATURE_LEVEL::default();
        let (device, context) = unsafe {
            create(
                adapter.as_raw(),
                D3D_DRIVER_TYPE_UNKNOWN.0,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT.0,
                levels.as_ptr(),
                levels.len() as u32,
                D3D11_SDK_VERSION,
                &mut device,
                &mut level,
                &mut context,
            )
            .ok()
            .map_err(failed("cannot use the graphics card"))?;
            (
                ID3D11Device::from_raw(device),
                ID3D11DeviceContext::from_raw(context),
            )
        };
        unsafe {
            // A hardware encoder uses the device from threads of its own.
            if let Ok(shared) = context.cast::<ID3D11Multithread>() {
                let _ = shared.SetMultithreadProtected(true);
            }
            if let Ok(shared) = device.cast::<IDXGIDevice>() {
                let _ = shared.SetGPUThreadPriority(GPU_PRIORITY);
            }
        }
        Ok(Card {
            device,
            context,
            name: text(&desc.Description),
            luid: desc.AdapterLuid,
            software: desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0
                // Microsoft's own renderer, which does not always carry the flag.
                || (desc.VendorId == 0x1414 && desc.DeviceId == 0x8c),
        })
    }
}

/// Why there is no picture.
#[derive(Debug)]
pub enum Trouble {
    /// Another desktop, another resolution: open it again.
    Lost,
    /// The graphics driver was restarted or the card is gone: start from the card.
    CardGone,
    /// It does not work on this machine, or not now.
    Refused(String),
}

impl Trouble {
    fn from(error: &windows::core::Error) -> Trouble {
        let code = error.code();
        if [
            DXGI_ERROR_ACCESS_LOST,
            DXGI_ERROR_ACCESS_DENIED,
            DXGI_ERROR_SESSION_DISCONNECTED,
            DXGI_ERROR_INVALID_CALL,
            E_ACCESSDENIED,
        ]
        .contains(&code)
        {
            Trouble::Lost
        } else if [
            DXGI_ERROR_DEVICE_REMOVED,
            DXGI_ERROR_DEVICE_RESET,
            DXGI_ERROR_DEVICE_HUNG,
        ]
        .contains(&code)
        {
            Trouble::CardGone
        } else {
            Trouble::Refused(format!("{} ({:#010x})", error.message(), code.0))
        }
    }
}

#[derive(Default)]
pub struct PointerState {
    pub visible: bool,
    pub x: i32,
    pub y: i32,
    pub shape: Option<Shape>,
    /// Goes up with every new shape, so that nothing is uploaded twice.
    pub version: u32,
}

pub enum Next {
    Nothing,
    /// Only the pointer moved or changed.
    Pointer,
    /// A new picture, and where it differs, in the turn it has in memory.
    Picture(ID3D11Texture2D, Vec<Area>),
    /// The first answer after opening is sometimes empty: black, until Windows next
    /// draws the screen. The real one then comes as a whole.
    Blank(ID3D11Texture2D, Vec<Area>),
}

pub struct Duplication {
    duplication: IDXGIOutputDuplication,
    /// Pixels in memory, before turning.
    size: (u32, u32),
    pub turn: Turn,
    pub pointer: PointerState,
    /// No real picture has come yet.
    first: bool,
    /// The empty one is to be taken for the real one after all.
    pub empty: bool,
    held: bool,
}

impl Duplication {
    pub fn open(card: &Card, output: &IDXGIOutput) -> Result<Duplication, Trouble> {
        let open = || unsafe {
            // Asking for plain BGRA has Windows convert an HDR desktop itself.
            if let Ok(newer) = output.cast::<IDXGIOutput5>() {
                let formats = [DXGI_FORMAT_B8G8R8A8_UNORM];
                if let Ok(found) = newer.DuplicateOutput1(&card.device, 0, &formats) {
                    return Ok(found);
                }
            }
            output.cast::<IDXGIOutput1>()?.DuplicateOutput(&card.device)
        };
        let duplication = open().map_err(|error| Trouble::from(&error))?;
        let desc = unsafe { duplication.GetDesc() };
        Ok(Duplication {
            duplication,
            size: (0, 0),
            turn: match desc.Rotation {
                DXGI_MODE_ROTATION_ROTATE90 => Turn::Quarter,
                DXGI_MODE_ROTATION_ROTATE180 => Turn::Half,
                DXGI_MODE_ROTATION_ROTATE270 => Turn::ThreeQuarters,
                _ => Turn::None,
            },
            pointer: PointerState::default(),
            first: true,
            empty: false,
            held: false,
        })
    }

    /// Wait for something new. What it answers is only good until the next call.
    pub fn next(&mut self, longest: Duration) -> Result<Next, Trouble> {
        self.release();
        let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;
        let wait = longest.as_millis().min(1000) as u32;
        match unsafe {
            self.duplication
                .AcquireNextFrame(wait, &mut info, &mut resource)
        } {
            Ok(()) => self.held = true,
            Err(error) if error.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(Next::Nothing),
            Err(error) => return Err(Trouble::from(&error)),
        }
        let moved = self
            .read_pointer(&info)
            .map_err(|error| Trouble::from(&error))?;
        if info.LastPresentTime == 0 && (!self.first || self.empty) {
            return Ok(if moved { Next::Pointer } else { Next::Nothing });
        }
        let texture: ID3D11Texture2D = resource
            .ok_or(Trouble::Lost)?
            .cast()
            .map_err(|error| Trouble::from(&error))?;
        if self.first {
            let mut desc = Default::default();
            unsafe { texture.GetDesc(&mut desc) };
            self.size = (desc.Width, desc.Height);
        }
        let everything = vec![Area::new(0, 0, self.size.0, self.size.1)];
        if self.first && info.LastPresentTime == 0 {
            return Ok(Next::Blank(texture, everything));
        }
        let areas = if std::mem::take(&mut self.first) || info.TotalMetadataBufferSize == 0 {
            everything
        } else {
            self.changed(info.TotalMetadataBufferSize)
                .unwrap_or(everything)
        };
        timing::presented(info.LastPresentTime);
        Ok(Next::Picture(texture, areas))
    }

    /// Where the picture differs. The new picture is complete, so a part that moved
    /// is just another part that changed.
    fn changed(&self, bytes: u32) -> windows::core::Result<Vec<Area>> {
        let clip = |rect: RECT| Area::clip(rect.left, rect.top, rect.right, rect.bottom, self.size);
        let mut areas = Vec::new();
        unsafe {
            let mut moves = vec![
                DXGI_OUTDUPL_MOVE_RECT::default();
                (bytes as usize).div_ceil(size_of::<DXGI_OUTDUPL_MOVE_RECT>())
            ];
            let mut used = 0;
            let size = size_of_val(&moves[..]) as u32;
            self.duplication
                .GetFrameMoveRects(size, moves.as_mut_ptr(), &mut used)?;
            let count = used as usize / size_of::<DXGI_OUTDUPL_MOVE_RECT>();
            areas.extend(moves[..count].iter().map(|part| clip(part.DestinationRect)));

            let mut dirty = vec![RECT::default(); (bytes as usize).div_ceil(size_of::<RECT>())];
            let size = size_of_val(&dirty[..]) as u32;
            self.duplication
                .GetFrameDirtyRects(size, dirty.as_mut_ptr(), &mut used)?;
            let count = used as usize / size_of::<RECT>();
            areas.extend(dirty[..count].iter().map(|part| clip(*part)));
        }
        Ok(areas)
    }

    /// True when the pointer looks different from before.
    fn read_pointer(&mut self, info: &DXGI_OUTDUPL_FRAME_INFO) -> windows::core::Result<bool> {
        if info.LastMouseUpdateTime == 0 {
            return Ok(false);
        }
        let position = &info.PointerPosition;
        self.pointer.visible = position.Visible.as_bool();
        if self.pointer.visible {
            self.pointer.x = position.Position.x;
            self.pointer.y = position.Position.y;
        }
        if info.PointerShapeBufferSize > 0 {
            let mut data = vec![0u8; info.PointerShapeBufferSize as usize];
            let mut shape = DXGI_OUTDUPL_POINTER_SHAPE_INFO::default();
            let mut used = 0;
            unsafe {
                self.duplication.GetFramePointerShape(
                    data.len() as u32,
                    data.as_mut_ptr().cast(),
                    &mut used,
                    &mut shape,
                )?;
            }
            let format = [
                (
                    DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME,
                    Format::Monochrome,
                ),
                (DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR, Format::Color),
                (
                    DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR,
                    Format::MaskedColor,
                ),
            ]
            .into_iter()
            .find(|(kind, _)| kind.0 as u32 == shape.Type);
            self.pointer.version += 1;
            self.pointer.shape = format.and_then(|(_, format)| {
                Shape::decode(format, shape.Width, shape.Height, shape.Pitch, &data)
            });
        }
        Ok(true)
    }

    /// Whether the last answer of `next` was a picture, which is kept until the next call.
    pub fn held(&self) -> bool {
        self.held
    }

    fn release(&mut self) {
        if std::mem::take(&mut self.held) {
            unsafe {
                let _ = self.duplication.ReleaseFrame();
            }
        }
    }
}

impl Drop for Duplication {
    fn drop(&mut self) {
        self.release();
    }
}
