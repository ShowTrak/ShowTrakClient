//! The sound devices in use, with their level, and changing that.

use serde_json::{Value, json};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Foundation::PROPERTYKEY;
use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
use windows::Win32::Media::Audio::{
    DEVICE_STATE_ACTIVE, EDataFlow, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator,
    PKEY_AudioEngine_DeviceFormat, eCapture, eConsole, eRender,
};
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance, CoTaskMemFree, STGM_READ};
use windows::Win32::System::Variant::{VT_BLOB, VT_LPWSTR};
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::core::{GUID, HSTRING, Result};

use crate::system::{failed, text_at};

const MANUFACTURER: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0),
    pid: 13,
};

fn devices() -> Result<IMMDeviceEnumerator> {
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }
}

fn id_of(device: &IMMDevice) -> Result<String> {
    unsafe {
        let id = device.GetId()?;
        let text = text_at(id);
        CoTaskMemFree(Some(id.0.cast_const().cast()));
        Ok(text)
    }
}

fn read_text(store: &IPropertyStore, key: &PROPERTYKEY) -> Option<String> {
    unsafe {
        let value: PROPVARIANT = store.GetValue(key).ok()?;
        let held = &value.Anonymous.Anonymous;
        (held.vt == VT_LPWSTR && !held.Anonymous.pwszVal.is_null())
            .then(|| text_at(held.Anonymous.pwszVal))
    }
}

/// Channels and samples in a second, from the WAVEFORMATEX the device is set to.
fn format_of(store: &IPropertyStore) -> Option<(u16, u32)> {
    unsafe {
        let value: PROPVARIANT = store.GetValue(&PKEY_AudioEngine_DeviceFormat).ok()?;
        let held = &value.Anonymous.Anonymous;
        let blob = held.Anonymous.blob;
        if held.vt != VT_BLOB || blob.cbSize < 8 || blob.pBlobData.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(blob.pBlobData, 8);
        Some((
            u16::from_le_bytes([bytes[2], bytes[3]]),
            u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]),
        ))
    }
}

/// The level, 0 to 100, whether it is muted, and how many channels it says it has.
fn level_of(device: &IMMDevice) -> Result<(f64, bool, u32)> {
    unsafe {
        let control: IAudioEndpointVolume = device.Activate(CLSCTX_ALL, None)?;
        let level = f64::from(control.GetMasterVolumeLevelScalar()?) * 100.0;
        let muted = control.GetMute()?.as_bool();
        let channels = control.GetChannelCount().unwrap_or(0);
        Ok((level.round_ties_even(), muted, channels))
    }
}

fn rows(from: &IMMDeviceEnumerator, flow: EDataFlow, named: &str) -> Result<Vec<Value>> {
    let default = unsafe { from.GetDefaultAudioEndpoint(flow, eConsole) };
    let default = default.and_then(|device| id_of(&device)).ok();
    let list = unsafe { from.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE) }?;
    let mut rows = Vec::new();
    for index in 0..unsafe { list.GetCount() }? {
        let device = unsafe { list.Item(index) }?;
        let id = id_of(&device)?;
        let store = unsafe { device.OpenPropertyStore(STGM_READ) }?;
        let (mut channels, rate) = format_of(&store).unwrap_or_default();
        let level = level_of(&device).ok();
        if let Some((_, _, said)) = level.filter(|_| channels == 0) {
            channels = said as u16;
        }
        rows.push(json!({
            "Id": id,
            "Flow": named,
            "Name": read_text(&store, &PKEY_Device_FriendlyName),
            "Manufacturer": read_text(&store, &MANUFACTURER),
            "Channels": channels,
            "SampleRate": rate,
            "IsDefault": default.as_ref() == Some(&id),
            "Volume": level.map(|(volume, _, _)| volume),
            "Muted": level.map(|(_, muted, _)| muted),
        }));
    }
    Ok(rows)
}

pub fn list() -> std::result::Result<String, String> {
    let all = || {
        let from = devices()?;
        let mut all = rows(&from, eRender, "output")?;
        all.extend(rows(&from, eCapture, "input")?);
        Ok(Value::Array(all).to_string())
    };
    all().map_err(failed("Windows did not list its sound devices"))
}

/// `volume` from 0 to 100. What is not given stays as it is.
pub fn set(
    device: &str,
    volume: Option<f64>,
    muted: Option<bool>,
) -> std::result::Result<String, String> {
    let change = || unsafe {
        let device = devices()?.GetDevice(&HSTRING::from(device))?;
        let control: IAudioEndpointVolume = device.Activate(CLSCTX_ALL, None)?;
        if let Some(volume) = volume {
            let level = (volume.clamp(0.0, 100.0) / 100.0) as f32;
            control.SetMasterVolumeLevelScalar(level, std::ptr::null())?;
        }
        if let Some(muted) = muted {
            control.SetMute(muted, std::ptr::null())?;
        }
        Ok("ok".to_owned())
    };
    change().map_err(failed("Windows did not change the level"))
}
