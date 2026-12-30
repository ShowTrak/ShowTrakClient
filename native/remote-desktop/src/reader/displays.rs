//! Where each monitor is on the desktop: a line for each one in use, "x,y,device path".

use std::fmt::Write;

use windows::Win32::Graphics::Gdi::{
    DEVMODEW, DISPLAY_DEVICE_ATTACHED_TO_DESKTOP, DISPLAY_DEVICEW, ENUM_CURRENT_SETTINGS,
    EnumDisplayDevicesW, EnumDisplaySettingsW,
};
use windows::Win32::UI::WindowsAndMessaging::EDD_GET_DEVICE_INTERFACE_NAME;
use windows::core::PCWSTR;

use crate::system::text;

fn devices(of: PCWSTR, flags: u32) -> impl Iterator<Item = DISPLAY_DEVICEW> {
    (0..).map_while(move |index| {
        let mut device = DISPLAY_DEVICEW {
            cb: size_of::<DISPLAY_DEVICEW>() as u32,
            ..Default::default()
        };
        unsafe { EnumDisplayDevicesW(of, index, &mut device, flags) }
            .as_bool()
            .then_some(device)
    })
}

/// Part of the desktop, or a monitor that is on.
fn in_use(device: &DISPLAY_DEVICEW) -> bool {
    device.StateFlags.0 & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP.0 != 0
}

pub fn layout() -> String {
    let mut lines = String::new();
    for part in devices(PCWSTR::null(), 0).filter(in_use) {
        let name = PCWSTR(part.DeviceName.as_ptr());
        let mut mode = DEVMODEW {
            dmSize: size_of::<DEVMODEW>() as u16,
            ..Default::default()
        };
        if !unsafe { EnumDisplaySettingsW(name, ENUM_CURRENT_SETTINGS, &mut mode) }.as_bool() {
            continue;
        }
        let at = unsafe { mode.Anonymous1.Anonymous2.dmPosition };
        for monitor in devices(name, EDD_GET_DEVICE_INTERFACE_NAME).filter(in_use) {
            let _ = writeln!(lines, "{},{},{}", at.x, at.y, text(&monitor.DeviceID));
        }
    }
    lines
}
