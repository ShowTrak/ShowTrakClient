//! The few functions of Media Foundation that are needed, looked up at run time.
//! The N editions of Windows leave it out, and a program that is linked to it does
//! not even start there: it could not say why there is no picture.

use std::ffi::c_void;

use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11Texture2D};
use windows::Win32::Media::MediaFoundation::{
    IMFActivate, IMFAttributes, IMFDXGIDeviceManager, IMFMediaBuffer, IMFMediaType, IMFSample,
    MF_VERSION, MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG, MFT_REGISTER_TYPE_INFO,
};
use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoTaskMemFree};
use windows::core::{BOOL, GUID, HRESULT, IUnknown, Interface};

use super::system::{failed, system_function};

type Startup = unsafe extern "system" fn(u32, u32) -> HRESULT;
type Create = unsafe extern "system" fn(*mut *mut c_void) -> HRESULT;
type CreateSized = unsafe extern "system" fn(u32, *mut *mut c_void) -> HRESULT;
type CreateAttributes = unsafe extern "system" fn(*mut *mut c_void, u32) -> HRESULT;
type CreateManager = unsafe extern "system" fn(*mut u32, *mut *mut c_void) -> HRESULT;
type CreateSurface =
    unsafe extern "system" fn(*const GUID, *mut c_void, u32, BOOL, *mut *mut c_void) -> HRESULT;
type Enumerate = unsafe extern "system" fn(
    GUID,
    u32,
    *const MFT_REGISTER_TYPE_INFO,
    *const MFT_REGISTER_TYPE_INFO,
    *mut c_void,
    *mut *mut *mut c_void,
    *mut u32,
) -> HRESULT;

/// Media Foundation, started. It is never shut down: the process ends instead.
#[derive(Clone, Copy)]
pub struct MediaFoundation {
    media_type: Create,
    sample: Create,
    memory_buffer: CreateSized,
    surface_buffer: CreateSurface,
    attributes: CreateAttributes,
    manager: CreateManager,
    /// Missing before Windows 10 1703, and only needed for hardware encoders.
    enumerate: Option<Enumerate>,
}

fn made<T: Interface>(call: impl FnOnce(*mut *mut c_void) -> HRESULT) -> windows::core::Result<T> {
    let mut raw = std::ptr::null_mut();
    call(&mut raw).ok()?;
    Ok(unsafe { T::from_raw(raw) })
}

impl MediaFoundation {
    /// For the thread that is going to use it.
    pub fn start() -> Result<MediaFoundation, String> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        let missing = |_| "Windows has no video encoder: the Media Feature Pack is not installed";
        let startup = system_function!("mfplat.dll", "MFStartup", Startup).map_err(missing)?;
        // 1: without the network parts.
        unsafe { startup(MF_VERSION, 1) }
            .ok()
            .map_err(failed("Media Foundation does not start"))?;
        Ok(MediaFoundation {
            media_type: system_function!("mfplat.dll", "MFCreateMediaType", Create)?,
            sample: system_function!("mfplat.dll", "MFCreateSample", Create)?,
            memory_buffer: system_function!("mfplat.dll", "MFCreateMemoryBuffer", CreateSized)?,
            surface_buffer: system_function!(
                "mfplat.dll",
                "MFCreateDXGISurfaceBuffer",
                CreateSurface
            )?,
            attributes: system_function!("mfplat.dll", "MFCreateAttributes", CreateAttributes)?,
            manager: system_function!("mfplat.dll", "MFCreateDXGIDeviceManager", CreateManager)?,
            enumerate: system_function!("mfplat.dll", "MFTEnum2", Enumerate).ok(),
        })
    }

    pub fn media_type(&self) -> windows::core::Result<IMFMediaType> {
        made(|out| unsafe { (self.media_type)(out) })
    }

    pub fn attributes(&self) -> windows::core::Result<IMFAttributes> {
        made(|out| unsafe { (self.attributes)(out, 1) })
    }

    /// An empty sample around a buffer.
    pub fn sample(&self, buffer: &IMFMediaBuffer) -> windows::core::Result<IMFSample> {
        let sample: IMFSample = made(|out| unsafe { (self.sample)(out) })?;
        unsafe { sample.AddBuffer(buffer) }?;
        Ok(sample)
    }

    pub fn buffer(&self, size: u32) -> windows::core::Result<IMFMediaBuffer> {
        made(|out| unsafe { (self.memory_buffer)(size, out) })
    }

    /// A buffer that is a picture on the graphics card.
    pub fn surface(&self, texture: &ID3D11Texture2D) -> windows::core::Result<IMFMediaBuffer> {
        made(|out| unsafe {
            (self.surface_buffer)(
                &ID3D11Texture2D::IID,
                texture.as_raw(),
                0,
                false.into(),
                out,
            )
        })
    }

    /// How a hardware encoder is told which card its pictures are on.
    pub fn manager(&self, device: &ID3D11Device) -> windows::core::Result<IMFDXGIDeviceManager> {
        let mut token = 0;
        let manager: IMFDXGIDeviceManager = made(|out| unsafe { (self.manager)(&mut token, out) })?;
        unsafe { manager.ResetDevice(&device.cast::<IUnknown>()?, token) }?;
        Ok(manager)
    }

    /// Video encoders from one kind of picture to another, the best first.
    pub fn encoders(
        &self,
        flags: MFT_ENUM_FLAG,
        input: MFT_REGISTER_TYPE_INFO,
        output: MFT_REGISTER_TYPE_INFO,
        attributes: Option<&IMFAttributes>,
    ) -> Vec<IMFActivate> {
        let Some(enumerate) = self.enumerate else {
            return Vec::new();
        };
        let mut list: *mut *mut c_void = std::ptr::null_mut();
        let mut count = 0;
        let result = unsafe {
            enumerate(
                MFT_CATEGORY_VIDEO_ENCODER,
                flags.0 as u32,
                &input,
                &output,
                attributes.map_or(std::ptr::null_mut(), Interface::as_raw),
                &mut list,
                &mut count,
            )
        };
        if result.is_err() || list.is_null() {
            return Vec::new();
        }
        unsafe {
            let found = (0..count as usize)
                .map(|at| IMFActivate::from_raw(*list.add(at)))
                .collect();
            CoTaskMemFree(Some(list.cast_const().cast()));
            found
        }
    }
}

/// An encoder that keeps more pictures than this to itself gets new ones.
const MAX_SPARE: usize = 4;

/// Buffers of one size, used again once nobody else holds on to them: a new one for
/// every picture costs more than filling it.
pub struct Pool {
    size: u32,
    buffers: Vec<IMFMediaBuffer>,
}

impl Pool {
    pub fn new() -> Pool {
        Pool {
            size: 0,
            buffers: Vec::new(),
        }
    }

    pub fn buffer(
        &mut self,
        mf: &MediaFoundation,
        size: u32,
    ) -> windows::core::Result<IMFMediaBuffer> {
        if self.size != size {
            self.buffers.clear();
            self.size = size;
        }
        if let Some(free) = self.buffers.iter().find(|buffer| holders(buffer) == 1) {
            unsafe { free.SetCurrentLength(0) }?;
            return Ok(free.clone());
        }
        let buffer = mf.buffer(size)?;
        if self.buffers.len() < MAX_SPARE {
            self.buffers.push(buffer.clone());
        }
        Ok(buffer)
    }
}

/// How many references there are to it.
fn holders(buffer: &IMFMediaBuffer) -> u32 {
    let raw = buffer.as_raw();
    let unknown = &buffer.vtable().base__;
    unsafe {
        (unknown.AddRef)(raw);
        (unknown.Release)(raw)
    }
}
