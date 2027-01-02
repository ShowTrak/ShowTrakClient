//! H.264 through VideoToolbox, in its mode for live pictures: a frame comes out as soon
//! as it has gone in, and the bandwidth is kept from one frame to the next. Old Macs may
//! not have that mode. There it is the ordinary one, told to hurry.

use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::Duration;

use block2::RcBlock;
use objc2::rc::autoreleasepool;
use objc2_core_foundation::{
    CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType, kCFBooleanTrue,
};
use objc2_core_media::{
    CMFormatDescription, CMSampleBuffer, CMTime,
    CMVideoFormatDescriptionGetH264ParameterSetAtIndex, kCMTimeInvalid, kCMVideoCodecType_H264,
};
use objc2_video_toolbox::{
    VTCompressionSession, VTEncodeInfoFlags, VTSessionCopyProperty, VTSessionSetProperty,
    kVTCompressionPropertyKey_AllowFrameReordering, kVTCompressionPropertyKey_AverageBitRate,
    kVTCompressionPropertyKey_ExpectedFrameRate, kVTCompressionPropertyKey_MaxKeyFrameInterval,
    kVTCompressionPropertyKey_ProfileLevel, kVTCompressionPropertyKey_RealTime,
    kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder,
    kVTEncodeFrameOptionKey_ForceKeyFrame, kVTProfileLevel_H264_High_AutoLevel,
    kVTVideoEncoderSpecification_EnableLowLatencyRateControl,
};

use super::screen::Picture;
use crate::stream::bitstream::{self, Assembler, Unit};
use crate::stream::preset::Preset;

/// How long a frame may take before the encoder is told that there is no other coming.
const PATIENCE: Duration = Duration::from_millis(100);
/// And how long after that before it is taken to be stuck.
const STUCK: Duration = Duration::from_secs(2);
/// Key frames are only made when somebody asks: this far apart on their own.
const KEY_DISTANCE: i32 = 100_000;

/// What came out for one frame. None: it was left out, to stay within the bandwidth.
type Outcome = Result<Option<CFRetained<CMSampleBuffer>>, String>;

/// A compressed frame on its way from VideoToolbox's thread to ours.
struct Handed(Outcome);
unsafe impl Send for Handed {}

pub struct Encoder {
    session: CFRetained<VTCompressionSession>,
    assembler: Assembler,
    size: (u32, u32),
    /// It does not let go of a frame before the next one, unless it is told to.
    holds_back: bool,
    pub hardware: bool,
    pub live: bool,
}

fn said(what: &str, status: i32) -> Result<(), String> {
    match status {
        0 => Ok(()),
        status => Err(format!("{what} ({status})")),
    }
}

impl Encoder {
    /// `live`: in the mode for live pictures.
    pub fn open(size: (u32, u32), preset: &Preset, live: bool) -> Result<Encoder, String> {
        autoreleasepool(|_| {
            let wanted = unsafe { kVTVideoEncoderSpecification_EnableLowLatencyRateControl };
            let specification: CFRetained<CFDictionary<CFString, CFType>> =
                CFDictionary::from_slices(&[wanted], &[CFBoolean::new(true)]);
            let mut made: *mut VTCompressionSession = ptr::null_mut();
            let status = unsafe {
                VTCompressionSession::create(
                    None,
                    size.0 as i32,
                    size.1 as i32,
                    kCMVideoCodecType_H264,
                    live.then(|| specification.as_opaque()),
                    None,
                    None,
                    None,
                    ptr::null_mut(),
                    NonNull::from(&mut made),
                )
            };
            said("VideoToolbox has no encoder for this", status)?;
            let session = NonNull::new(made).ok_or("VideoToolbox gave no encoder")?;
            let mut encoder = Encoder {
                session: unsafe { CFRetained::from_raw(session) },
                assembler: Assembler::default(),
                size,
                holds_back: false,
                hardware: false,
                live,
            };
            encoder.set_up(preset)?;
            // In its mode for live pictures it does not say, and always is.
            encoder.hardware = live || encoder.is_hardware();
            Ok(encoder)
        })
    }

    fn set_up(&self, preset: &Preset) -> Result<(), String> {
        let number = |value: u32| CFNumber::new_i32(value as i32);
        unsafe {
            let yes: &CFType = CFBoolean::new(true);
            let no: &CFType = CFBoolean::new(false);
            // What it cannot do without comes first.
            self.set(kVTCompressionPropertyKey_RealTime, yes)?;
            self.set(kVTCompressionPropertyKey_AllowFrameReordering, no)?;
            self.set(
                kVTCompressionPropertyKey_AverageBitRate,
                &number(preset.bitrate),
            )?;
            // And the rest is as far as this Mac's encoder knows it.
            let _ = self.set(
                kVTCompressionPropertyKey_ProfileLevel,
                kVTProfileLevel_H264_High_AutoLevel,
            );
            let _ = self.set(
                kVTCompressionPropertyKey_ExpectedFrameRate,
                &number(preset.fps),
            );
            let _ = self.set(
                kVTCompressionPropertyKey_MaxKeyFrameInterval,
                &CFNumber::new_i32(KEY_DISTANCE),
            );
            said(
                "the encoder does not start",
                self.session.prepare_to_encode_frames(),
            )
        }
    }

    fn set(&self, key: &CFString, value: &CFType) -> Result<(), String> {
        let status = unsafe { VTSessionSetProperty(&self.session, key, Some(value)) };
        said(&format!("the encoder does not take {key}"), status)
    }

    fn is_hardware(&self) -> bool {
        let mut value: *const CFBoolean = ptr::null();
        let status = unsafe {
            VTSessionCopyProperty(
                &self.session,
                kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder,
                None,
                (&raw mut value).cast::<c_void>(),
            )
        };
        let Some(value) = NonNull::new(value.cast_mut()).filter(|_| status == 0) else {
            return false;
        };
        unsafe { CFRetained::from_raw(value) }.as_bool()
    }

    /// Known from the first key frame on.
    pub fn codec(&self) -> Option<&str> {
        self.assembler.codec()
    }

    /// Compress this picture. `None`: it was left out, to stay within the bandwidth.
    pub fn encode(
        &mut self,
        picture: &Picture,
        micros: u64,
        key: bool,
    ) -> Result<Option<Unit>, String> {
        if picture.size() != self.size {
            return Err("the picture has another size".into());
        }
        autoreleasepool(|_| {
            let sample = match self.submit(picture, micros, key)? {
                Some(sample) => sample,
                None => return Ok(None),
            };
            let data = unsafe { sample.data_buffer() }.ok_or("a frame came out empty")?;
            let mut bytes = vec![0; unsafe { data.data_length() }];
            if let Some(start) = NonNull::new(bytes.as_mut_ptr()).filter(|_| !bytes.is_empty()) {
                let status = unsafe { data.copy_data_bytes(0, bytes.len(), start.cast()) };
                said("a frame cannot be read", status)?;
            }
            let format = unsafe { sample.format_description() }.ok_or("a frame has no format")?;
            let (sets, prefix) = parameter_sets(&format)?;
            self.assembler.header(&sets);
            let stream = bitstream::from_lengths(&bytes, prefix).ok_or("a frame is cut short")?;
            Ok(Some(self.assembler.unit(&stream)))
        })
    }

    fn submit(&mut self, picture: &Picture, micros: u64, key: bool) -> Outcome {
        let (answer, answered) = channel();
        let done = RcBlock::new(
            move |status: i32, flags: VTEncodeInfoFlags, sample: *mut CMSampleBuffer| {
                let sample =
                    NonNull::new(sample).map(|sample| unsafe { CFRetained::retain(sample) });
                let outcome = said("the frame was not compressed", status)
                    .map(|()| sample.filter(|_| !flags.contains(VTEncodeInfoFlags::FrameDropped)));
                let _ = answer.send(Handed(outcome));
            },
        );
        let status = unsafe {
            let forced = CFDictionary::<CFString, CFType>::from_slices(
                &[kVTEncodeFrameOptionKey_ForceKeyFrame],
                &[kCFBooleanTrue.unwrap_or(CFBoolean::new(true))],
            );
            self.session.encode_frame_with_output_handler(
                picture.buffer(),
                CMTime::new(micros as i64, 1_000_000),
                kCMTimeInvalid,
                key.then(|| forced.as_opaque()),
                ptr::null_mut(),
                RcBlock::as_ptr(&done),
            )
        };
        said("the encoder does not take the picture", status)?;
        self.wait(&answered)
    }

    fn wait(&mut self, answered: &Receiver<Handed>) -> Outcome {
        if !self.holds_back {
            match answered.recv_timeout(PATIENCE) {
                Ok(frame) => return frame.0,
                Err(RecvTimeoutError::Timeout) => self.holds_back = true,
                Err(RecvTimeoutError::Disconnected) => return Err("a frame went missing".into()),
            }
        }
        let status = unsafe { self.session.complete_frames(kCMTimeInvalid) };
        said("the encoder does not finish", status)?;
        match answered.recv_timeout(STUCK) {
            Ok(frame) => frame.0,
            Err(_) => Err("the encoder is stuck".into()),
        }
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        unsafe { self.session.invalidate() };
    }
}

/// The SPS and the PPS behind start codes, and how many bytes say the length of a unit.
fn parameter_sets(format: &CMFormatDescription) -> Result<(Vec<u8>, usize), String> {
    let (mut sets, mut prefix) = (Vec::new(), 0);
    let (mut at, mut count) = (0, 1);
    while at < count {
        let (mut start, mut length) = (ptr::null(), 0);
        let status = unsafe {
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                format,
                at,
                &mut start,
                &mut length,
                &mut count,
                &mut prefix,
            )
        };
        said("the encoder does not say what it makes", status)?;
        sets.extend_from_slice(&[0, 0, 0, 1]);
        if !start.is_null() {
            sets.extend_from_slice(unsafe { std::slice::from_raw_parts(start, length) });
        }
        at += 1;
    }
    Ok((sets, prefix as usize))
}
