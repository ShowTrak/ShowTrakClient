//! What Windows thinks of each USB device that is plugged in: Device Manager's yellow mark.

use serde_json::{Value, json};
use windows::Win32::Devices::DeviceAndDriverInstallation::{
    CM_DEVNODE_STATUS_FLAGS, CM_GETIDLIST_FILTER_ENUMERATOR, CM_GETIDLIST_FILTER_PRESENT,
    CM_Get_DevNode_PropertyW, CM_Get_DevNode_Status, CM_Get_Device_ID_List_SizeW,
    CM_Get_Device_ID_ListW, CM_LOCATE_DEVNODE_NORMAL, CM_Locate_DevNodeW, CM_PROB, CR_SUCCESS,
    DN_HAS_PROBLEM,
};
use windows::Win32::Devices::Properties::{DEVPKEY_NAME, DEVPROP_TYPE_STRING, DEVPROPTYPE};
use windows::core::{PCWSTR, w};

use crate::system::text;

const PRESENT: u32 = CM_GETIDLIST_FILTER_ENUMERATOR | CM_GETIDLIST_FILTER_PRESENT;

/// The name of every USB device that is there, one after another with a 0 behind each.
fn ids() -> Result<Vec<u16>, String> {
    // One plugged in between the two calls makes the list too long for the second.
    for _ in 0..5 {
        let mut length = 0;
        let mut found = unsafe { CM_Get_Device_ID_List_SizeW(&mut length, w!("USB"), PRESENT) };
        if found == CR_SUCCESS {
            let mut ids = vec![0u16; length as usize + 1];
            found = unsafe { CM_Get_Device_ID_ListW(w!("USB"), &mut ids, PRESENT) };
            if found == CR_SUCCESS {
                return Ok(ids);
            }
        }
    }
    Err("Windows did not list its USB devices".into())
}

fn row(id: &[u16]) -> Option<Value> {
    // In capitals, as WMI says it: the end of it is the serial number.
    let name = String::from_utf16_lossy(id).to_uppercase();
    if !name.starts_with(r"USB\VID_") {
        return None;
    }
    let ended: Vec<u16> = id.iter().copied().chain([0]).collect();
    let mut node = 0;
    let (mut status, mut problem) = (CM_DEVNODE_STATUS_FLAGS(0), CM_PROB(0));
    let mut shown = [0u16; 512];
    let mut size = size_of_val(&shown) as u32;
    let mut kind = DEVPROPTYPE(0);
    unsafe {
        let at = PCWSTR(ended.as_ptr());
        if CM_Locate_DevNodeW(&mut node, at, CM_LOCATE_DEVNODE_NORMAL) != CR_SUCCESS
            || CM_Get_DevNode_Status(&mut status, &mut problem, node, 0) != CR_SUCCESS
        {
            // Unplugged since.
            return None;
        }
        let into = Some(shown.as_mut_ptr().cast());
        let read = CM_Get_DevNode_PropertyW(node, &DEVPKEY_NAME, &mut kind, into, &mut size, 0);
        if read != CR_SUCCESS || kind != DEVPROP_TYPE_STRING {
            shown[0] = 0;
        }
    }
    let has_problem = status.0 & DN_HAS_PROBLEM.0 != 0;
    Some(json!({
        "Id": name,
        "Name": text(&shown),
        "Code": if has_problem { problem.0 } else { 0 },
        "Present": true,
    }))
}

pub fn list() -> Result<String, String> {
    let ids = ids()?;
    let devices = ids.split(|unit| *unit == 0).filter(|id| !id.is_empty());
    Ok(Value::Array(devices.filter_map(row).collect()).to_string())
}
