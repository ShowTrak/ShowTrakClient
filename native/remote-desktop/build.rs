//! Gives the Windows programs their names and versions. Windows shows the name when it
//! asks somebody to approve the desktop service, and Task Manager in its list, where there
//! would otherwise be nothing but a file name. Written here by hand, so that no build needs a resource compiler.

use std::path::{Path, PathBuf};
use std::process::Command;

const PROGRAMS: [(&str, &str); 2] = [
    ("showtrak-desktop", "ShowTrak Remote Desktop"),
    ("showtrak-reader", "ShowTrak Client monitoring"),
];
const LANGUAGE: u16 = 0x0809;
const UNICODE: u16 = 0x04b0;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=Cargo.toml");
    let variable = |name: &str| std::env::var(name).unwrap_or_default();
    if variable("CARGO_CFG_TARGET_OS") != "windows" {
        return;
    }
    let numbers: Vec<u16> = variable("CARGO_PKG_VERSION")
        .split(['.', '-', '+'])
        .take(3)
        .map(|part| part.parse().unwrap_or(0))
        .collect();
    for (program, name) in PROGRAMS {
        let resources = PathBuf::from(variable("OUT_DIR")).join(format!("{program}.res"));
        let file = resource_file(&version(&numbers, program, name));
        std::fs::write(&resources, file).expect("cannot write");
        let link = if variable("CARGO_CFG_TARGET_ENV") == "msvc" {
            Some(resources)
        } else {
            // GNU's linker only takes it as an object file.
            object(&resources, &variable("CARGO_CFG_TARGET_ARCH"))
        };
        match link {
            Some(file) => println!("cargo:rustc-link-arg-bin={program}={}", file.display()),
            None => println!("cargo:warning=no windres: {program} has no name or version"),
        }
    }
}

fn object(resources: &Path, arch: &str) -> Option<PathBuf> {
    let object = resources.with_extension("o");
    [format!("{arch}-w64-mingw32-windres"), "windres".into()]
        .iter()
        .any(|windres| {
            Command::new(windres)
                .args(["-J", "res", "-O", "coff", "-i"])
                .arg(resources)
                .arg("-o")
                .arg(&object)
                .status()
                .is_ok_and(|status| status.success())
        })
        .then_some(object)
}

fn words(text: &str) -> Vec<u8> {
    let units = text.encode_utf16().chain([0]);
    units.flat_map(u16::to_le_bytes).collect()
}

fn pad(bytes: &mut Vec<u8>) {
    bytes.resize(bytes.len().next_multiple_of(4), 0);
}

/// A block of a version resource: its length, the value's length, whether that is
/// text, the key, the value, and the blocks inside it.
fn block(key: &str, value: &[u8], text: bool, inside: &[Vec<u8>]) -> Vec<u8> {
    let length = if text { value.len() / 2 } else { value.len() };
    let mut bytes = vec![0, 0];
    bytes.extend((length as u16).to_le_bytes());
    bytes.extend(u16::from(text).to_le_bytes());
    bytes.extend(words(key));
    pad(&mut bytes);
    bytes.extend(value);
    for inner in inside {
        pad(&mut bytes);
        bytes.extend(inner);
    }
    let length = bytes.len() as u16;
    bytes[..2].copy_from_slice(&length.to_le_bytes());
    bytes
}

fn version(numbers: &[u16], program: &str, name: &str) -> Vec<u8> {
    let part = |index: usize| u32::from(numbers.get(index).copied().unwrap_or(0));
    let (high, low) = (part(0) << 16 | part(1), part(2) << 16);
    // Signature, layout, file and product version, flags, Windows, program.
    let fixed: Vec<u8> = [
        0xfeef_04bd,
        0x1_0000,
        high,
        low,
        high,
        low,
        0x3f,
        0,
        0x4_0004,
        1,
        0,
        0,
        0,
    ]
    .iter()
    .flat_map(|word: &u32| word.to_le_bytes())
    .collect();
    let number = format!("{}.{}.{}", part(0), part(1), part(2));
    let strings: Vec<Vec<u8>> = [
        ("CompanyName", "ShowTrak"),
        ("FileDescription", name),
        ("FileVersion", &number),
        ("InternalName", program),
        ("LegalCopyright", "ShowTrak, AGPL-3.0-only"),
        ("OriginalFilename", &format!("{program}.exe")),
        ("ProductName", name),
        ("ProductVersion", &number),
    ]
    .iter()
    .map(|(key, value)| block(key, &words(value), true, &[]))
    .collect();
    let table = block(&format!("{LANGUAGE:04x}{UNICODE:04x}"), &[], true, &strings);
    let translation: Vec<u8> = [LANGUAGE, UNICODE]
        .iter()
        .flat_map(|word| word.to_le_bytes())
        .collect();
    let translation = block("Translation", &translation, false, &[]);
    block(
        "VS_VERSION_INFO",
        &fixed,
        false,
        &[
            block("StringFileInfo", &[], true, &[table]),
            block("VarFileInfo", &[], true, &[translation]),
        ],
    )
}

/// The one resource there is, in a .res file.
fn resource_file(data: &[u8]) -> Vec<u8> {
    let header = |size: u32, kind: u16, name: u16, flags: u16, language: u16| {
        let mut bytes = Vec::new();
        bytes.extend(size.to_le_bytes());
        bytes.extend(32u32.to_le_bytes());
        for word in [0xffff, kind, 0xffff, name, 0, 0, flags, language] {
            bytes.extend(word.to_le_bytes());
        }
        bytes.extend([0; 8]);
        bytes
    };
    // Every .res file starts with an empty one.
    let mut file = header(0, 0, 0, 0, 0);
    file.extend(header(data.len() as u32, 16, 1, 0x30, LANGUAGE));
    file.extend(data);
    pad(&mut file);
    file
}
