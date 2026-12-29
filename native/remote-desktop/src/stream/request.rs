//! The `start` line: everything a session is told before it begins. The desktop
//! service gets it from a program it does not trust, so nothing here is taken on
//! faith.

use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName};
use serde_json::{Value, json};

use super::preset::Preset;
use crate::input::Bounds;

const PATH: &str = "/remote-desktop/stream";
const MAX_CERTIFICATE: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub struct Start {
    pub host: String,
    pub port: u16,
    /// Presented once. Never logged.
    pub token: String,
    pub bounds: Bounds,
    pub preset: Preset,
    pub allow_control: bool,
}

impl Start {
    pub fn parse(line: &Value) -> Result<Start, String> {
        let text = |name: &str| line.get(name).and_then(Value::as_str);
        let (host, port) = text("url")
            .and_then(parse_url)
            .ok_or("the server address makes no sense")?;
        Ok(Start {
            host,
            port,
            token: text("token")
                .filter(|token| {
                    (16..=256).contains(&token.len())
                        && token.bytes().all(|b| b.is_ascii_hexdigit())
                })
                .ok_or("the token makes no sense")?
                .to_owned(),
            bounds: line
                .get("bounds")
                .and_then(Bounds::parse)
                .ok_or("the monitor's bounds make no sense")?,
            preset: text("preset")
                .and_then(Preset::find)
                .ok_or("there is no such preset")?,
            allow_control: line.get("allowControl").and_then(Value::as_bool) == Some(true),
        })
    }

    /// The same request for another process, made of checked values only.
    pub fn to_line(&self) -> Value {
        json!({
            "t": "start",
            "url": self.url(),
            "token": self.token,
            "bounds": {
                "x": self.bounds.x,
                "y": self.bounds.y,
                "width": self.bounds.width,
                "height": self.bounds.height,
            },
            "preset": self.preset.name,
            "allowControl": self.allow_control,
        })
    }

    pub fn url(&self) -> String {
        let host = if self.host.contains(':') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        };
        format!("wss://{host}:{}{PATH}", self.port)
    }
}

/// Host and port. Encrypted and to the one path only.
fn parse_url(url: &str) -> Option<(String, u16)> {
    let authority = url.strip_prefix("wss://")?.strip_suffix(PATH)?;
    let (host, port) = match authority.strip_prefix('[') {
        Some(rest) => {
            let (host, rest) = rest.split_once(']')?;
            host.parse::<std::net::Ipv6Addr>().ok()?;
            let port = match rest {
                "" => None,
                _ => Some(rest.strip_prefix(':')?),
            };
            (host, port)
        }
        None => match authority.split_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        },
    };
    let port = match port {
        Some(port) => port.parse::<u16>().ok().filter(|port| *port != 0)?,
        None => 443,
    };
    ServerName::try_from(host).ok()?;
    Some((host.to_owned(), port))
}

/// The DER bytes of the one certificate in a PEM text.
pub fn parse_certificate(pem: &str) -> Option<Vec<u8>> {
    if pem.len() > MAX_CERTIFICATE {
        return None;
    }
    let der = CertificateDer::from_pem_slice(pem.as_bytes()).ok()?;
    // Bytes that are not a certificate would only fail later, and less clearly.
    rustls::server::ParsedCertificate::try_from(&der).ok()?;
    Some(der.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line() -> Value {
        json!({
            "t": "start",
            "url": "wss://10.0.40.31:3000/remote-desktop/stream",
            "token": "0123456789abcdef0123456789abcdef",
            "certificate": "ignored here",
            "bounds": {"x": 0, "y": 0, "width": 1920, "height": 1080},
            "preset": "balanced",
            "allowControl": true,
        })
    }

    #[test]
    fn reads_a_request_and_says_it_again() {
        let start = Start::parse(&line()).unwrap();
        assert_eq!((start.host.as_str(), start.port), ("10.0.40.31", 3000));
        assert!(start.allow_control);
        assert_eq!(Start::parse(&start.to_line()).unwrap(), start);
    }

    #[test]
    fn control_is_only_allowed_when_it_says_so() {
        for value in [json!(null), json!("true"), json!(1), json!(false)] {
            let mut line = line();
            line["allowControl"] = value;
            assert!(!Start::parse(&line).unwrap().allow_control);
        }
    }

    #[test]
    fn addresses() {
        let parse = |host: &str| parse_url(&format!("wss://{host}{PATH}"));
        assert_eq!(
            parse("show-pc.local:3000"),
            Some(("show-pc.local".into(), 3000))
        );
        assert_eq!(parse("[fe80::1]:3000"), Some(("fe80::1".into(), 3000)));
        assert_eq!(parse("example.com"), Some(("example.com".into(), 443)));
        for bad in [
            "",
            ":3000",
            "a b:3000",
            "host:0",
            "host:99999",
            "host:",
            "user@host:3000",
            "host:3000/x",
            "[host]:3000",
            "host\r\nX: y:3000",
            "[::1]3000",
        ] {
            assert_eq!(parse(bad), None, "{bad}");
        }
        assert_eq!(parse_url("ws://host:3000/remote-desktop/stream"), None);
        assert_eq!(parse_url("wss://host:3000/other"), None);
    }

    #[test]
    fn an_ipv6_address_survives_being_passed_on() {
        let mut line = line();
        line["url"] = json!("wss://[::1]:3000/remote-desktop/stream");
        let start = Start::parse(&line).unwrap();
        assert_eq!(start.to_line()["url"], line["url"]);
    }

    #[test]
    fn refuses_what_makes_no_sense() {
        for (name, value) in [
            ("token", json!("short")),
            ("token", json!("0123456789abcdef\r\nHost: evil")),
            ("token", json!(5)),
            ("preset", json!("auto")),
            ("bounds", json!({"x": 0, "y": 0, "width": -5, "height": 1})),
            ("url", json!(null)),
        ] {
            let mut line = line();
            line[name] = value;
            assert!(Start::parse(&line).is_err(), "{name}");
        }
    }

    #[test]
    fn only_a_certificate_is_a_certificate() {
        assert!(parse_certificate("").is_none());
        assert!(
            parse_certificate("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----")
                .is_none()
        );
        let pem = include_str!("test-certificate.pem");
        assert!(parse_certificate(pem).unwrap().len() > 200);
    }
}
