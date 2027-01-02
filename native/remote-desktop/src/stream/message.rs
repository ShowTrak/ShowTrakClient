//! What is said on the stream connection (docs/remote-desktop.md).

use serde_json::{Value, json};

use super::preset::Preset;

/// Bytes in front of the picture data in a binary message.
pub const HEADER: usize = 16;

/// One frame as it goes over the wire.
pub fn frame(seq: u32, micros: u64, key: bool, data: &[u8]) -> Vec<u8> {
    let mut message = Vec::with_capacity(HEADER + data.len());
    message.extend_from_slice(&[1, u8::from(key), 0, 0]);
    message.extend_from_slice(&seq.to_be_bytes());
    message.extend_from_slice(&micros.to_be_bytes());
    message.extend_from_slice(data);
    message
}

/// From the server.
#[derive(Debug, PartialEq)]
pub enum FromServer {
    Ack(u32),
    Preset(Preset),
    /// At most this many frames a second for now, or as many as the preset has.
    Rate(Option<f64>),
    KeyFrame,
    Control(bool),
    /// The events, still to be checked one by one.
    Input(Value),
    SecureAttention,
    Stop,
}

/// Anything unknown or malformed is `None`, and ignored.
pub fn parse(text: &str) -> Option<FromServer> {
    let mut message: Value = serde_json::from_str(text).ok()?;
    Some(match message.get("type")?.as_str()? {
        "ack" => FromServer::Ack(u32::try_from(message.get("seq")?.as_u64()?).ok()?),
        "preset" => FromServer::Preset(Preset::find(message.get("preset")?.as_str()?)?),
        "rate" => FromServer::Rate(match message.get("fps")? {
            Value::Null => None,
            fps => Some(fps.as_f64().filter(|fps| *fps > 0.0)?),
        }),
        "keyframe" => FromServer::KeyFrame,
        "control" => FromServer::Control(message.get("on")?.as_bool()?),
        "input" => FromServer::Input(message.get_mut("events")?.take()),
        "sas" => FromServer::SecureAttention,
        "stop" => FromServer::Stop,
        _ => return None,
    })
}

pub fn config(
    codec: &str,
    size: (u32, u32),
    screen: (u32, u32),
    encoder: &str,
    hardware: bool,
) -> Value {
    json!({
        "type": "config",
        "codec": codec,
        "width": size.0,
        "height": size.1,
        "screenWidth": screen.0,
        "screenHeight": screen.1,
        "encoder": encoder,
        "hardware": hardware,
    })
}

/// `elevated`: a program that runs as administrator is in front, and Windows lets
/// nothing through from here for as long as it is.
pub fn state(secure: bool, visible: bool, elevated: bool) -> Value {
    json!({
        "type": "state",
        "desktop": if secure { "secure" } else { "normal" },
        "visible": visible,
        "elevated": elevated,
    })
}

/// `refused`: why there is no control, as `RemoteDesktopControlBlock` names it.
pub fn control(on: bool, refused: Option<&str>) -> Value {
    json!({ "type": "control", "on": on, "reason": refused })
}

pub fn stats(sent: u32, skipped: u32, encode_ms: f64) -> Value {
    json!({
        "type": "stats",
        "sent": sent,
        "skipped": skipped,
        "encodeMs": (encode_ms * 10.0).round() / 10.0,
    })
}

pub fn bye(reason: &str, error: Option<&str>) -> Value {
    json!({ "type": "bye", "reason": reason, "error": error })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_has_the_header_of_the_contract() {
        let message = frame(0x01020304, 0x1112131415161718, true, &[0xaa, 0xbb]);
        assert_eq!(
            message,
            [
                1, 1, 0, 0, 1, 2, 3, 4, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0xaa, 0xbb
            ]
        );
        assert_eq!(frame(1, 0, false, &[])[1], 0);
    }

    #[test]
    fn reads_what_the_server_says() {
        assert_eq!(parse(r#"{"type":"ack","seq":7}"#), Some(FromServer::Ack(7)));
        assert_eq!(
            parse(r#"{"type":"control","on":true}"#),
            Some(FromServer::Control(true))
        );
        assert_eq!(
            parse(r#"{"type":"sas"}"#),
            Some(FromServer::SecureAttention)
        );
        assert_eq!(
            parse(r#"{"type":"input","events":[1]}"#),
            Some(FromServer::Input(json!([1])))
        );
        assert!(matches!(
            parse(r#"{"type":"preset","preset":"low"}"#),
            Some(FromServer::Preset(preset)) if preset.fps == 10
        ));
        assert_eq!(
            parse(r#"{"type":"rate","fps":0.5}"#),
            Some(FromServer::Rate(Some(0.5)))
        );
        assert_eq!(
            parse(r#"{"type":"rate","fps":null}"#),
            Some(FromServer::Rate(None))
        );
    }

    #[test]
    fn ignores_what_it_does_not_know() {
        for text in [
            "",
            "[]",
            "null",
            r#"{"type":"zoom"}"#,
            r#"{"type":5}"#,
            r#"{"type":"ack","seq":-1}"#,
            r#"{"type":"ack","seq":4294967296}"#,
            r#"{"type":"preset","preset":"auto"}"#,
            r#"{"type":"control","on":"yes"}"#,
            r#"{"type":"rate"}"#,
            r#"{"type":"rate","fps":0}"#,
            r#"{"type":"rate","fps":"5"}"#,
            r#"{"type":"input"}"#,
        ] {
            assert_eq!(parse(text), None, "{text}");
        }
    }
}
