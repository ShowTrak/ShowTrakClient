//! The parts of the Windows picture source that are plain arithmetic: what is said
//! on the stream connection, when a frame may be sent, and turning a screen into
//! the picture that is compressed. No system calls, so they are tested everywhere.

// Elsewhere it is only compiled for its tests, which do not use all of it.
#![cfg_attr(not(windows), allow(dead_code))]

pub mod bitstream;
pub mod compose;
pub mod convert;
pub mod cursor;
pub mod message;
pub mod pace;
pub mod pinned;
pub mod preset;
pub mod request;
pub mod sps;
pub mod traffic;
