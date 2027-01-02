//! The parts of a live session that are the same on every system: what is said on the
//! stream connection and how that is kept up, when a frame may be sent, and turning a
//! screen into the picture that is compressed. What is plain arithmetic makes no system
//! calls and is tested everywhere.

// On Linux only the scaling is used, and the rest is compiled for its tests. On macOS
// the system scales and draws the pointer.
#![cfg_attr(not(windows), allow(dead_code))]

#[cfg(windows)]
use crate::win::system;

#[cfg(target_os = "macos")]
use crate::mac::system;

#[cfg(any(not(target_os = "linux"), test))]
pub mod bitstream;
#[cfg(any(windows, test))]
pub mod compose;
#[cfg(any(not(target_os = "macos"), test))]
pub mod convert;
#[cfg(any(not(target_os = "macos"), test))]
pub mod cursor;
#[cfg(not(target_os = "linux"))]
pub mod link;
#[cfg(not(target_os = "linux"))]
pub mod live;
#[cfg(any(not(target_os = "linux"), test))]
pub mod message;
#[cfg(any(not(target_os = "linux"), test))]
pub mod pace;
#[cfg(any(not(target_os = "linux"), test))]
pub mod pinned;
#[cfg(any(not(target_os = "linux"), test))]
pub mod preset;
#[cfg(any(not(target_os = "linux"), test))]
pub mod request;
#[cfg(not(target_os = "linux"))]
pub mod session;
#[cfg(any(not(target_os = "linux"), test))]
pub mod sps;
#[cfg(any(not(target_os = "linux"), test))]
pub mod traffic;
