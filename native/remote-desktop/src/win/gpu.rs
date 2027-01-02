//! Scaling, colours and the pointer on the graphics card. The result can go to a
//! hardware encoder without ever leaving the card, or be read back for the one that
//! runs on the processor.

use windows::Win32::Graphics::Direct3D::D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_BIND_CONSTANT_BUFFER, D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE, D3D11_BOX,
    D3D11_BUFFER_DESC, D3D11_CPU_ACCESS_READ, D3D11_CPU_ACCESS_WRITE, D3D11_MAP, D3D11_MAP_READ,
    D3D11_MAPPED_SUBRESOURCE, D3D11_RENDER_TARGET_VIEW_DESC, D3D11_RENDER_TARGET_VIEW_DESC_0,
    D3D11_RTV_DIMENSION_TEXTURE2D, D3D11_SUBRESOURCE_DATA, D3D11_TEX2D_RTV, D3D11_TEXTURE2D_DESC,
    D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING, D3D11_VIEWPORT, ID3D11Buffer, ID3D11Device,
    ID3D11DeviceContext, ID3D11PixelShader, ID3D11RenderTargetView, ID3D11ShaderResourceView,
    ID3D11Texture2D, ID3D11VertexShader,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_FORMAT, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_NV12, DXGI_FORMAT_R8_UNORM,
    DXGI_FORMAT_R8G8_UNORM, DXGI_SAMPLE_DESC,
};

use super::dxgi::{Card, PointerState};
use super::system::failed;
use crate::stream::compose::Turn;
use crate::stream::convert::Nv12;
use crate::stream::cursor::{Area, Shape};

/// Pictures an encoder may still be working on while the next one is drawn.
const RING: usize = 6;

/// `Settings` in convert.hlsl.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Settings {
    ratio: [f32; 2],
    size: [i32; 2],
    pointer_at: [i32; 2],
    pointer_size: [i32; 2],
    turn: u32,
    unused: [u32; 3],
}

struct Target {
    texture: ID3D11Texture2D,
    luma: ID3D11RenderTargetView,
    chroma: ID3D11RenderTargetView,
}

pub struct Gpu {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    screen: ID3D11Texture2D,
    screen_view: ID3D11ShaderResourceView,
    vertex: ID3D11VertexShader,
    luma: ID3D11PixelShader,
    chroma: ID3D11PixelShader,
    settings: ID3D11Buffer,
    fixed: Settings,
    target: (u32, u32),
    ring: Vec<Target>,
    at: usize,
    pointer: Option<[ID3D11ShaderResourceView; 2]>,
    pointer_version: u32,
    readback: Option<(ID3D11Texture2D, Nv12)>,
}

pub fn texture_desc(size: (u32, u32), format: DXGI_FORMAT, bind: i32) -> D3D11_TEXTURE2D_DESC {
    D3D11_TEXTURE2D_DESC {
        Width: size.0,
        Height: size.1,
        MipLevels: 1,
        ArraySize: 1,
        Format: format,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: D3D11_USAGE_DEFAULT,
        BindFlags: bind as u32,
        CPUAccessFlags: 0,
        MiscFlags: 0,
    }
}

/// A texture the processor can read, and write where asked.
pub fn staging(
    device: &ID3D11Device,
    size: (u32, u32),
    format: DXGI_FORMAT,
    write: bool,
) -> Result<ID3D11Texture2D, String> {
    let write = if write { D3D11_CPU_ACCESS_WRITE.0 } else { 0 };
    let desc = D3D11_TEXTURE2D_DESC {
        Usage: D3D11_USAGE_STAGING,
        CPUAccessFlags: (D3D11_CPU_ACCESS_READ.0 | write) as u32,
        ..texture_desc(size, format, 0)
    };
    create(device, &desc, None)
}

pub fn create(
    device: &ID3D11Device,
    desc: &D3D11_TEXTURE2D_DESC,
    data: Option<*const D3D11_SUBRESOURCE_DATA>,
) -> Result<ID3D11Texture2D, String> {
    let mut texture = None;
    unsafe { device.CreateTexture2D(desc, data, Some(&mut texture)) }
        .map_err(failed("no memory for a picture on the graphics card"))?;
    texture.ok_or_else(|| "no memory for a picture on the graphics card".into())
}

/// A texture mapped into memory for as long as this lives.
pub struct Mapped<'a> {
    context: &'a ID3D11DeviceContext,
    texture: &'a ID3D11Texture2D,
    data: *mut u8,
    pub stride: usize,
    length: usize,
}

impl<'a> Mapped<'a> {
    /// `rows` is how many lines there are in memory, both planes included for NV12.
    pub fn new(
        context: &'a ID3D11DeviceContext,
        texture: &'a ID3D11Texture2D,
        mode: D3D11_MAP,
        rows: u32,
    ) -> windows::core::Result<Mapped<'a>> {
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe { context.Map(texture, 0, mode, 0, Some(&mut mapped)) }?;
        Ok(Mapped {
            context,
            texture,
            data: mapped.pData.cast(),
            stride: mapped.RowPitch as usize,
            length: mapped.RowPitch as usize * rows as usize,
        })
    }

    pub fn bytes(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.data, self.length) }
    }

    /// Only for a texture that was mapped for writing.
    pub fn bytes_mut(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.data, self.length) }
    }
}

impl Drop for Mapped<'_> {
    fn drop(&mut self) {
        unsafe { self.context.Unmap(self.texture, 0) }
    }
}

/// Copy only the places that changed.
pub fn copy_areas(
    context: &ID3D11DeviceContext,
    from: &ID3D11Texture2D,
    to: &ID3D11Texture2D,
    areas: &[Area],
) {
    for area in areas {
        let part = D3D11_BOX {
            left: area.left,
            top: area.top,
            front: 0,
            right: area.right,
            bottom: area.bottom,
            back: 1,
        };
        unsafe {
            context.CopySubresourceRegion(to, 0, area.left, area.top, 0, from, 0, Some(&part));
        }
    }
}

impl Gpu {
    /// `memory` is the size the picture has in memory, `size` what people see.
    pub fn new(
        card: &Card,
        memory: (u32, u32),
        size: (u32, u32),
        turn: Turn,
        target: (u32, u32),
    ) -> Result<Gpu, String> {
        let device = card.device.clone();
        let what = "the graphics card cannot run the conversion";
        let desc = texture_desc(
            memory,
            DXGI_FORMAT_B8G8R8A8_UNORM,
            D3D11_BIND_SHADER_RESOURCE.0,
        );
        let screen = create(&device, &desc, None)?;
        let screen_view = view(&device, &screen)?;
        let (mut vertex, mut luma, mut chroma, mut settings) = (None, None, None, None);
        unsafe {
            device
                .CreateVertexShader(
                    include_bytes!("shaders/vertex.cso"),
                    None,
                    Some(&mut vertex),
                )
                .map_err(failed(what))?;
            device
                .CreatePixelShader(include_bytes!("shaders/luma.cso"), None, Some(&mut luma))
                .map_err(failed(what))?;
            device
                .CreatePixelShader(
                    include_bytes!("shaders/chroma.cso"),
                    None,
                    Some(&mut chroma),
                )
                .map_err(failed(what))?;
            let desc = D3D11_BUFFER_DESC {
                ByteWidth: size_of::<Settings>() as u32,
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32,
                ..Default::default()
            };
            device
                .CreateBuffer(&desc, None, Some(&mut settings))
                .map_err(failed(what))?;
        }
        // Odd sizes lose their last line, as in convert.rs.
        let ratio = |from: u32, to: u32| {
            if from & !1 == to {
                1.0
            } else {
                from as f32 / to as f32
            }
        };
        let mut gpu = Gpu {
            context: card.context.clone(),
            screen,
            screen_view,
            vertex: vertex.ok_or(what)?,
            luma: luma.ok_or(what)?,
            chroma: chroma.ok_or(what)?,
            settings: settings.ok_or(what)?,
            fixed: Settings {
                ratio: [ratio(size.0, target.0), ratio(size.1, target.1)],
                size: [size.0 as i32, size.1 as i32],
                turn: match turn {
                    Turn::None => 0,
                    Turn::Quarter => 1,
                    Turn::Half => 2,
                    Turn::ThreeQuarters => 3,
                },
                ..Default::default()
            },
            target,
            ring: Vec::new(),
            at: 0,
            pointer: None,
            pointer_version: 0,
            readback: None,
            device,
        };
        for _ in 0..RING {
            let target = gpu.target()?;
            gpu.ring.push(target);
        }
        Ok(gpu)
    }

    fn target(&self) -> Result<Target, String> {
        let bind = D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0;
        let texture = create(
            &self.device,
            &texture_desc(self.target, DXGI_FORMAT_NV12, bind),
            None,
        )?;
        let plane = |format| {
            let desc = D3D11_RENDER_TARGET_VIEW_DESC {
                Format: format,
                ViewDimension: D3D11_RTV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_RENDER_TARGET_VIEW_DESC_0 {
                    Texture2D: D3D11_TEX2D_RTV { MipSlice: 0 },
                },
            };
            let mut view = None;
            unsafe {
                self.device
                    .CreateRenderTargetView(&texture, Some(&desc), Some(&mut view))
            }
            .map_err(failed("the graphics card cannot draw video pictures"))?;
            view.ok_or_else(|| "the graphics card cannot draw video pictures".to_owned())
        };
        Ok(Target {
            luma: plane(DXGI_FORMAT_R8_UNORM)?,
            chroma: plane(DXGI_FORMAT_R8G8_UNORM)?,
            texture,
        })
    }

    /// Take over what changed on the screen.
    pub fn update(&self, frame: &ID3D11Texture2D, areas: &[Area]) {
        copy_areas(&self.context, frame, &self.screen, areas);
    }

    fn load_pointer(&mut self, pointer: &PointerState) -> Result<(), String> {
        if self.pointer_version == pointer.version {
            return Ok(());
        }
        self.pointer = None;
        if let Some(shape) = &pointer.shape {
            let Shape {
                width,
                height,
                color,
                invert,
            } = shape;
            let desc = texture_desc(
                (*width, *height),
                DXGI_FORMAT_B8G8R8A8_UNORM,
                D3D11_BIND_SHADER_RESOURCE.0,
            );
            let load = |pixels: &[u8]| {
                let data = D3D11_SUBRESOURCE_DATA {
                    pSysMem: pixels.as_ptr().cast(),
                    SysMemPitch: width * 4,
                    SysMemSlicePitch: 0,
                };
                view(&self.device, &create(&self.device, &desc, Some(&data))?)
            };
            self.pointer = Some([load(color)?, load(invert)?]);
        }
        self.pointer_version = pointer.version;
        Ok(())
    }

    /// Draw the next picture. It stays as it is for `RING` - 1 further ones.
    pub fn draw(&mut self, pointer: &PointerState) -> Result<ID3D11Texture2D, String> {
        self.load_pointer(pointer)?;
        let mut settings = self.fixed;
        let shown = pointer.shape.as_ref().filter(|_| pointer.visible);
        if let Some(shape) = shown {
            settings.pointer_at = [pointer.x, pointer.y];
            settings.pointer_size = [shape.width as i32, shape.height as i32];
        }
        self.at = (self.at + 1) % self.ring.len();
        let target = &self.ring[self.at];
        let pointers = self.pointer.clone();
        let [ink, invert] = pointers.map_or([None, None], |views| views.map(Some));
        let (width, height) = (self.target.0 as f32, self.target.1 as f32);
        unsafe {
            let context = &self.context;
            context.UpdateSubresource(&self.settings, 0, None, (&raw const settings).cast(), 0, 0);
            context.IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
            context.VSSetShader(&self.vertex, None);
            context.PSSetConstantBuffers(0, Some(&[Some(self.settings.clone())]));
            context.PSSetShaderResources(0, Some(&[Some(self.screen_view.clone()), ink, invert]));
            for (view, shader, scale) in [
                (&target.luma, &self.luma, 1.0),
                (&target.chroma, &self.chroma, 0.5),
            ] {
                context.OMSetRenderTargets(Some(&[Some(view.clone())]), None);
                context.RSSetViewports(Some(&[D3D11_VIEWPORT {
                    Width: width * scale,
                    Height: height * scale,
                    MaxDepth: 1.0,
                    ..Default::default()
                }]));
                context.PSSetShader(shader, None);
                context.Draw(3, 0);
            }
            // Let go of them, so that the encoder and the next copy may have them.
            context.OMSetRenderTargets(None, None);
            context.PSSetShaderResources(0, Some(&[None, None, None]));
            context.Flush();
        }
        Ok(target.texture.clone())
    }

    /// Bring a drawn picture into memory.
    pub fn read(&mut self, texture: &ID3D11Texture2D) -> Result<&Nv12, String> {
        if self.readback.is_none() {
            let copy = staging(&self.device, self.target, DXGI_FORMAT_NV12, false)?;
            self.readback = Some((copy, Nv12::new(self.target.0, self.target.1)));
        }
        let (copy, picture) = self.readback.as_mut().ok_or("no picture")?;
        unsafe { self.context.CopyResource(&*copy, texture) };
        let rows = picture.height + picture.height / 2;
        let mapped = Mapped::new(&self.context, copy, D3D11_MAP_READ, rows)
            .map_err(failed("the picture cannot be read back"))?;
        let width = picture.width as usize;
        let lines = mapped.bytes().chunks(mapped.stride);
        for (line, out) in lines.zip(picture.data.chunks_exact_mut(width)) {
            out.copy_from_slice(&line[..width]);
        }
        Ok(picture)
    }
}

pub fn view(
    device: &ID3D11Device,
    texture: &ID3D11Texture2D,
) -> Result<ID3D11ShaderResourceView, String> {
    let mut view = None;
    unsafe { device.CreateShaderResourceView(texture, None, Some(&mut view)) }
        .map_err(failed("the graphics card cannot read a picture"))?;
    view.ok_or_else(|| "the graphics card cannot read a picture".into())
}
