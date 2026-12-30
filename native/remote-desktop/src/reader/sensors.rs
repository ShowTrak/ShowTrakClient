//! What only WMI knows: the battery, temperatures, the health of the drives and what the
//! monitors call themselves.

use std::collections::HashMap;
use std::time::Duration;

use serde_json::{Map, Value, json};

use crate::wmi::rows;

const CIMV2: &str = r"root\cimv2";
const WMI: &str = r"root\wmi";
const STORAGE: &str = r"root\Microsoft\Windows\Storage";
const LONGEST: Duration = Duration::from_secs(10);

/// WMI's name for something, as text.
fn name(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

pub fn battery() -> Result<String, String> {
    let fields = [
        "EstimatedChargeRemaining",
        "BatteryStatus",
        "EstimatedRunTime",
    ];
    let found = rows(CIMV2, "Win32_Battery", &fields, LONGEST)?;
    let row = |battery: &Value| {
        json!({
            "Percent": battery[fields[0]],
            "Status": battery[fields[1]],
            "RunTime": battery[fields[2]],
        })
    };
    Ok(found.iter().map(row).collect::<Value>().to_string())
}

/// LibreHardwareMonitor and its predecessor, while one of them runs.
fn hardware_monitor(namespace: &str) -> Vec<Value> {
    let from = "Sensor WHERE SensorType='Temperature'";
    let fields = ["Name", "Value", "Identifier", "Parent"];
    let sensors = rows(namespace, from, &fields, LONGEST).unwrap_or_default();
    if sensors.is_empty() {
        return sensors;
    }
    let hardware = rows(namespace, "Hardware", &["Identifier", "Name"], LONGEST);
    let hardware: HashMap<String, String> = hardware
        .unwrap_or_default()
        .iter()
        .map(|it| (name(&it["Identifier"]).to_uppercase(), name(&it["Name"])))
        .collect();
    let row = |sensor: &Value| {
        json!({
            "Name": name(&sensor["Name"]),
            "Value": sensor["Value"],
            "Identifier": name(&sensor["Identifier"]),
            "Hardware": hardware.get(&name(&sensor["Parent"]).to_uppercase()),
        })
    };
    sensors.iter().map(row).collect()
}

/// Tenths of a kelvin, which a zone may only have in whole ones.
fn tenths(zone: &Value) -> Value {
    match zone["HighPrecisionTemperature"].as_i64() {
        Some(tenths) if tenths != 0 => json!(tenths),
        _ => json!(zone["Temperature"].as_i64().unwrap_or(0) * 10),
    }
}

fn source(called: &str) -> Vec<Value> {
    match called {
        "librehardwaremonitor" => hardware_monitor(r"root\LibreHardwareMonitor"),
        "openhardwaremonitor" => hardware_monitor(r"root\OpenHardwareMonitor"),
        "thermalzone-perf" => {
            let from = "Win32_PerfFormattedData_Counters_ThermalZoneInformation";
            let fields = ["Name", "HighPrecisionTemperature", "Temperature"];
            let zones = rows(CIMV2, from, &fields, LONGEST).unwrap_or_default();
            let row = |zone: &Value| json!({ "Name": name(&zone["Name"]), "Value": tenths(zone) });
            zones.iter().map(row).collect()
        }
        "acpi" => {
            let fields = ["InstanceName", "CurrentTemperature"];
            let zones = rows(WMI, "MSAcpi_ThermalZoneTemperature", &fields, LONGEST);
            let row =
                |zone: &Value| json!({ "Name": name(&zone[fields[0]]), "Value": zone[fields[1]] });
            zones.unwrap_or_default().iter().map(row).collect()
        }
        _ => Vec::new(),
    }
}

/// The first of the sources that has any.
pub fn temperatures<'a>(sources: impl Iterator<Item = &'a str>) -> String {
    for called in sources {
        let rows = source(called);
        if !rows.is_empty() {
            return json!({ "Source": called, "Rows": rows }).to_string();
        }
    }
    json!({ "Source": null, "Rows": [] }).to_string()
}

/// The letter of a drive, where it has one: WMI says so with a number.
fn letter(row: &Value) -> Option<String> {
    let letter = u8::try_from(row["DriveLetter"].as_i64()?).ok()?;
    let letter = char::from(letter).to_ascii_uppercase();
    letter.is_ascii_uppercase().then(|| letter.to_string())
}

/// `Health` and `ReadOnly` by letter. What Windows does not say is not in them.
pub fn drive_health() -> String {
    let ask = |class: &str, fields: &[&str]| rows(STORAGE, class, fields, LONGEST / 2);
    let volumes = ask("MSFT_Volume", &["DriveLetter", "HealthStatus"]).unwrap_or_default();
    let health: Map<String, Value> = volumes
        .iter()
        .filter_map(|volume| Some((letter(volume)?, json!(name(&volume["HealthStatus"])))))
        .collect();
    let mut read_only = Map::new();
    if let Ok(disks) = ask("MSFT_Disk", &["Number", "IsReadOnly"])
        && let Ok(partitions) = ask(
            "MSFT_Partition",
            &["DriveLetter", "DiskNumber", "IsReadOnly"],
        )
    {
        let locked: HashMap<String, bool> = disks
            .iter()
            .map(|disk| (name(&disk["Number"]), disk["IsReadOnly"] == true))
            .collect();
        for partition in &partitions {
            let Some(letter) = letter(partition) else {
                continue;
            };
            let disk = locked.get(&name(&partition["DiskNumber"])) == Some(&true);
            let is = partition["IsReadOnly"] == true || disk;
            read_only.insert(letter, Value::Bool(is));
        }
    }
    json!({ "Health": health, "ReadOnly": read_only }).to_string()
}

/// Letters that a monitor gives as numbers, filled up with zeros.
fn spelled(value: &Value) -> String {
    let numbers = value.as_array().map(Vec::as_slice).unwrap_or_default();
    let units = numbers.iter().filter_map(|unit| unit.as_i64());
    let units: Vec<u16> = units
        .filter(|unit| *unit != 0)
        .map(|unit| unit as u16)
        .collect();
    String::from_utf16_lossy(&units)
}

pub fn monitors() -> Result<String, String> {
    let fields = [
        "ManufacturerName",
        "UserFriendlyName",
        "SerialNumberID",
        "ProductCodeID",
        "InstanceName",
    ];
    let row = |monitor: &Value| {
        json!({
            "Manufacturer": spelled(&monitor[fields[0]]),
            "Name": spelled(&monitor[fields[1]]),
            "Serial": spelled(&monitor[fields[2]]),
            "Product": spelled(&monitor[fields[3]]),
            "Instance": monitor[fields[4]],
        })
    };
    // Where there are none this fails, and the script says nothing.
    let found = rows(WMI, "WmiMonitorID", &fields, LONGEST).unwrap_or_default();
    if found.is_empty() {
        return Ok(String::new());
    }
    Ok(found.iter().map(row).collect::<Value>().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_monitor_spells_its_name() {
        assert_eq!(spelled(&json!([68, 69, 76, 0, 0])), "DEL");
        assert_eq!(spelled(&Value::Null), "");
    }

    #[test]
    fn a_drive_without_a_letter_has_none() {
        assert_eq!(letter(&json!({ "DriveLetter": 67 })).unwrap(), "C");
        assert_eq!(letter(&json!({ "DriveLetter": 0 })), None);
        assert_eq!(letter(&json!({ "DriveLetter": null })), None);
    }

    #[test]
    fn a_zone_may_only_know_whole_degrees() {
        let zone = json!({ "HighPrecisionTemperature": 3012, "Temperature": 301 });
        assert_eq!(tenths(&zone), 3012);
        let old = json!({ "HighPrecisionTemperature": null, "Temperature": 301 });
        assert_eq!(tenths(&old), 3010);
    }

    #[test]
    fn no_source_is_no_temperature() {
        assert_eq!(temperatures([].into_iter()), r#"{"Rows":[],"Source":null}"#);
    }
}
