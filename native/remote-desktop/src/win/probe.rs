//! `showtrak-desktop probe`: what this machine can do, measured. Shows nothing on
//! the screen, sends nothing, and leaves nothing behind. For finding out why a
//! session is slow, and for checking the graphics card's conversion against the one
//! in memory on machines nobody has tried yet.

use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::capture::Capture;
use super::dxgi::{self, Card};
use super::encoder::{self, Encoder};
use super::gdi::Monitor;
use super::gpu::Gpu;
use super::mf::MediaFoundation;
use crate::lines;
use crate::stream::compose::Turn;
use crate::stream::convert::Nv12;
use crate::stream::preset::Preset;

const ROUNDS: u32 = 20;

pub fn main() -> Result<(), String> {
    super::system::step_back();
    let mf = MediaFoundation::start();
    if let Err(error) = &mf {
        lines::say(&json!({ "t": "encoders", "error": error }));
    }
    for monitor in Monitor::all() {
        lines::say(&json!({
            "t": "monitor",
            "name": dxgi::text(&monitor.name),
            "bounds": [monitor.bounds.x, monitor.bounds.y, monitor.bounds.width, monitor.bounds.height],
        }));
        let card = dxgi::find(&monitor.name).and_then(|(adapter, _)| Card::open(&adapter));
        match &card {
            Ok(card) => lines::say(&json!({
                "t": "card",
                "name": card.name,
                "software": card.software,
                "encoders": mf.as_ref().map(|mf| encoder::hardware_names(mf, card)).unwrap_or_default(),
            })),
            Err(error) => lines::say(&json!({ "t": "card", "error": error })),
        }
        for name in ["sharp", "balanced", "low", "minimal"] {
            let Some(preset) = Preset::find(name) else {
                continue;
            };
            for (way, on_card) in [("card", true), ("memory", false), ("gdi", false)] {
                let result = measure(
                    monitor,
                    card.as_ref().ok(),
                    mf.as_ref().ok(),
                    &preset,
                    way,
                    on_card,
                );
                let mut line = result.unwrap_or_else(|error| json!({ "error": error }));
                line["t"] = json!("measured");
                line["preset"] = json!(name);
                line["way"] = json!(way);
                lines::say(&line);
            }
        }
    }
    Ok(())
}

fn measure(
    monitor: Monitor,
    card: Option<&Card>,
    mf: Option<&MediaFoundation>,
    preset: &Preset,
    way: &str,
    on_card: bool,
) -> Result<Value, String> {
    let size = monitor.size();
    let target = preset.fit(size.0, size.1);
    let trouble = |error| format!("{error:?}");
    let mut capture = match way {
        "gdi" => Capture::gdi(monitor, target)?,
        _ => {
            Capture::duplicate(card.ok_or("no graphics card")?, monitor, target).map_err(trouble)?
        }
    };
    let opened = Instant::now();
    while !capture
        .next(card, Duration::from_millis(500), on_card)
        .map_err(trouble)?
    {
        if opened.elapsed() > Duration::from_secs(3) {
            return Err("no picture".into());
        }
    }
    let encoder_card = card.filter(|card| !card.software && on_card);
    let mut encoder = mf
        .map(|mf| Encoder::open(*mf, encoder_card, target, preset))
        .transpose()?;
    let takes_card = encoder.as_ref().is_some_and(|encoder| encoder.hardware);
    let (mut converting, mut compressing) = (Duration::ZERO, Duration::ZERO);
    let (mut bytes, mut frames) = (0, 0);
    for round in 0..ROUNDS {
        let started = Instant::now();
        let frame = capture.frame(card, takes_card).map_err(trouble)?;
        converting += started.elapsed();
        if let Some(encoder) = &mut encoder {
            let started = Instant::now();
            let micros = u64::from(round * 1_000_000 / preset.fps);
            for picture in encoder.encode(frame, micros, round == 0)? {
                bytes += picture.unit.data.len();
                frames += 1;
            }
            compressing += started.elapsed();
        }
    }
    let each = |time: Duration| (time.as_secs_f64() * 10_000.0 / f64::from(ROUNDS)).round() / 10.0;
    let mut line = json!({
        "size": [target.0, target.1],
        "encoder": encoder.as_ref().map(|encoder| encoder.name.clone()),
        "hardware": takes_card,
        "convertMs": each(converting),
        "encodeMs": each(compressing),
        "frames": frames,
        "bytes": bytes,
    });
    if way == "card" {
        line["differs"] = json!(compare(card.ok_or("no graphics card")?, size, target)?);
    }
    Ok(line)
}

/// The largest difference between the two ways of converting, on a picture made up
/// here. Up to 2 is rounding.
fn compare(card: &Card, size: (u32, u32), target: (u32, u32)) -> Result<u8, String> {
    use windows::Win32::Graphics::Direct3D11::D3D11_SUBRESOURCE_DATA;
    use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;

    use super::gpu::{create, texture_desc};
    use crate::stream::compose::{Composer, Pointer};
    use crate::stream::cursor::{Area, Format, Shape};

    let mut largest = 0;
    for turn in [Turn::None, Turn::Quarter, Turn::Half, Turn::ThreeQuarters] {
        let turned = matches!(turn, Turn::Quarter | Turn::ThreeQuarters);
        let memory = if turned { (size.1, size.0) } else { size };
        let stride = memory.0 as usize * 4;
        let pixels: Vec<u8> = (0..memory.0 * memory.1)
            .flat_map(|at| {
                let (x, y) = (at % memory.0, at / memory.0);
                [(x * 3) as u8, (y * 5) as u8, ((x ^ y) & 0xff) as u8, 255]
            })
            .collect();
        let data = D3D11_SUBRESOURCE_DATA {
            pSysMem: pixels.as_ptr().cast(),
            SysMemPitch: stride as u32,
            SysMemSlicePitch: 0,
        };
        let desc = texture_desc(memory, DXGI_FORMAT_B8G8R8A8_UNORM, 0);
        let texture = create(&card.device, &desc, Some(&data))?;
        let whole = Area::new(0, 0, size.0, size.1);
        let pointer: Vec<u8> = (0..32 * 32)
            .flat_map(|at| [at as u8, 90, 200, (at % 2 * 255) as u8])
            .collect();
        let state = dxgi::PointerState {
            visible: true,
            x: size.0 as i32 - 20,
            y: 7,
            shape: Shape::decode(Format::MaskedColor, 32, 32, 128, &pointer),
            version: 1,
        };

        let mut gpu = Gpu::new(card, memory, size, turn, target)?;
        gpu.update(&texture, &[Area::new(0, 0, memory.0, memory.1)]);
        let drawn = gpu.draw(&state)?;
        let ours: &Nv12 = gpu.read(&drawn)?;

        let mut upright = vec![0; size.0 as usize * size.1 as usize * 4];
        turn.copy(&pixels, stride, &mut upright, size, whole);
        let mut composer = Composer::new(size, target);
        let shape = state.shape.as_ref().ok_or("no pointer")?;
        let shown = Pointer {
            shape,
            x: state.x,
            y: state.y,
        };
        composer.compose(&mut upright, size.0 as usize * 4, &[whole], Some(shown));
        let theirs = composer.picture();
        let most = ours
            .data
            .iter()
            .zip(&theirs.data)
            .map(|(a, b)| a.abs_diff(*b))
            .max();
        largest = largest.max(most.unwrap_or(255));
    }
    Ok(largest)
}
