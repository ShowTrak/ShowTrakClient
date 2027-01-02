//! A monitor through ScreenCaptureKit: a stream that is kept open. macOS hands over a
//! picture when something was drawn, in the size asked for and with the pointer in it,
//! and nothing otherwise.
//!
//! Nothing here may put a question on the screen, so the permission is looked at first.

use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use block2::RcBlock;
use core_graphics::display::CGDisplay;
use dispatch2::DispatchQueue;
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AnyThread, DefinedClass, define_class, msg_send, sel};
use objc2_core_foundation::CFRetained;
use objc2_core_graphics::{kCGColorSpaceSRGB, kCGDisplayStreamYCbCrMatrix_ITU_R_709_2};
use objc2_core_media::{CMSampleBuffer, CMTime};
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferGetBaseAddress, CVPixelBufferGetBaseAddressOfPlane,
    CVPixelBufferGetBytesPerRow, CVPixelBufferGetBytesPerRowOfPlane, CVPixelBufferGetHeight,
    CVPixelBufferGetHeightOfPlane, CVPixelBufferGetPlaneCount, CVPixelBufferGetWidth,
    CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress,
    kCVPixelFormatType_32BGRA, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
};
use objc2_foundation::{NSArray, NSDictionary, NSError, NSNumber};
use objc2_screen_capture_kit::{
    SCContentFilter, SCDisplay, SCFrameStatus, SCShareableContent, SCStream, SCStreamConfiguration,
    SCStreamDelegate, SCStreamErrorCode, SCStreamFrameInfo, SCStreamFrameInfoStatus,
    SCStreamOutput, SCStreamOutputType,
};

use crate::input::Bounds;

/// For macOS to answer. It takes a few hundred milliseconds at most.
const ANSWER: Duration = Duration::from_secs(5);
/// Pictures on their way at once: one that waits, one that is looked at, and two for
/// macOS to go on with.
const DEPTH: isize = 4;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    /// Only reads, unlike `CGRequestScreenCaptureAccess`.
    safe fn CGPreflightScreenCaptureAccess() -> bool;
}

/// Why there is no picture.
#[derive(Debug, Clone, PartialEq)]
pub enum Trouble {
    /// Screen Recording has not been given, or not any more.
    Permission,
    /// Somebody at the machine ended it, in the menu bar.
    Ended,
    Failed(String),
}

impl Trouble {
    fn from(error: Option<&NSError>) -> Trouble {
        let Some(error) = error else {
            return Trouble::Failed("macOS did not say why".into());
        };
        match SCStreamErrorCode(error.code()) {
            SCStreamErrorCode::UserDeclined => Trouble::Permission,
            SCStreamErrorCode::UserStopped => Trouble::Ended,
            _ => Trouble::Failed(format!(
                "{} ({})",
                error
                    .localizedDescription()
                    .to_string()
                    .trim_end_matches('.'),
                error.code()
            )),
        }
    }
}

/// A monitor that is there now.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Display {
    pub id: u32,
    /// Pixels, which is more than its bounds say on a Retina screen.
    pub size: (u32, u32),
}

impl Display {
    /// The one at this place.
    pub fn find(bounds: &Bounds) -> Option<Display> {
        let near = |a: f64, b: f64| (a - b).abs() < 1.0;
        let ids = CGDisplay::active_displays().ok()?;
        ids.into_iter().map(CGDisplay::new).find_map(|display| {
            let at = display.bounds();
            let here = near(at.origin.x, bounds.x)
                && near(at.origin.y, bounds.y)
                && near(at.size.width, bounds.width)
                && near(at.size.height, bounds.height);
            // A mode is not turned when its monitor is: only how fine it is counts.
            let scale = display.display_mode().map_or(1.0, |mode| {
                mode.pixel_width() as f64 / mode.width().max(1) as f64
            });
            let pixels = |points: f64| (points * scale).round() as u32;
            here.then(|| Display {
                id: display.id,
                size: (pixels(at.size.width), pixels(at.size.height)),
            })
        })
    }

    pub fn is_asleep(&self) -> bool {
        CGDisplay::new(self.id).is_asleep()
    }
}

/// How the pictures come.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Shape {
    pub size: (u32, u32),
    /// No sooner than this after the one before.
    pub every: Duration,
    /// As an encoder takes them (NV12), or BGRA.
    pub video: bool,
}

impl Shape {
    fn configuration(&self) -> Retained<SCStreamConfiguration> {
        let micros = self.every.as_micros() as i64;
        unsafe {
            let configuration = SCStreamConfiguration::new();
            configuration.setWidth(self.size.0 as usize);
            configuration.setHeight(self.size.1 as usize);
            configuration.setMinimumFrameInterval(CMTime::new(micros, 1_000_000));
            configuration.setQueueDepth(DEPTH);
            configuration.setShowsCursor(true);
            // Screens show more colours than what is made of this has room for.
            configuration.setColorSpaceName(kCGColorSpaceSRGB);
            if self.video {
                configuration.setPixelFormat(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange);
                configuration.setColorMatrix(kCGDisplayStreamYCbCrMatrix_ITU_R_709_2);
            } else {
                configuration.setPixelFormat(kCVPixelFormatType_32BGRA);
            }
            // The size is even and the monitor's shape may not be: no black line for that.
            // Missing before macOS 14.
            if configuration.respondsToSelector(sel!(setPreservesAspectRatio:)) {
                configuration.setPreservesAspectRatio(false);
            }
            configuration
        }
    }
}

/// What was on the monitor, still where macOS drew it.
pub struct Picture(CFRetained<CVPixelBuffer>);

// Shared memory with a count of who uses it. Nobody writes to it any more.
unsafe impl Send for Picture {}

impl Picture {
    pub fn buffer(&self) -> &CVPixelBuffer {
        &self.0
    }

    pub fn size(&self) -> (u32, u32) {
        (
            CVPixelBufferGetWidth(&self.0) as u32,
            CVPixelBufferGetHeight(&self.0) as u32,
        )
    }

    /// Whether every pixel is the same. Something can be drawn and change nothing.
    pub fn is_same(&self, other: &Picture) -> bool {
        if self.size() != other.size() {
            return false;
        }
        match (Pixels::of(self), Pixels::of(other)) {
            (Some(one), Some(two)) => one.rows().eq(two.rows()),
            _ => false,
        }
    }

    /// Its pixels row by row, without anything in between.
    pub fn copy_to(&self, out: &mut Vec<u8>) -> Result<(), String> {
        let pixels = Pixels::of(self).ok_or("the picture cannot be read")?;
        out.clear();
        pixels.rows().for_each(|row| out.extend_from_slice(row));
        Ok(())
    }
}

/// A picture that can be read for as long as this is there.
struct Pixels<'a>(&'a CVPixelBuffer);

impl Pixels<'_> {
    fn of(picture: &Picture) -> Option<Pixels<'_>> {
        let locked =
            unsafe { CVPixelBufferLockBaseAddress(&picture.0, CVPixelBufferLockFlags::ReadOnly) };
        (locked == 0).then_some(Pixels(&picture.0))
    }

    /// Every row of every plane. Both planes of NV12 have as many bytes across as the
    /// picture has pixels.
    fn rows(&self) -> impl Iterator<Item = &[u8]> {
        let buffer = self.0;
        let width = CVPixelBufferGetWidth(buffer);
        let planes: Vec<(*const u8, usize, usize, usize)> = match CVPixelBufferGetPlaneCount(buffer)
        {
            0 => vec![(
                CVPixelBufferGetBaseAddress(buffer).cast_const().cast(),
                CVPixelBufferGetBytesPerRow(buffer),
                CVPixelBufferGetHeight(buffer),
                width * 4,
            )],
            planes => (0..planes)
                .map(|plane| {
                    (
                        CVPixelBufferGetBaseAddressOfPlane(buffer, plane)
                            .cast_const()
                            .cast(),
                        CVPixelBufferGetBytesPerRowOfPlane(buffer, plane),
                        CVPixelBufferGetHeightOfPlane(buffer, plane),
                        width,
                    )
                })
                .collect(),
        };
        planes
            .into_iter()
            .filter(|plane| !plane.0.is_null())
            .flat_map(|(start, stride, rows, bytes)| {
                let bytes = bytes.min(stride);
                // Within the plane, which stays where it is while it is locked.
                (0..rows).map(move |row| unsafe {
                    std::slice::from_raw_parts(start.add(row * stride), bytes)
                })
            })
    }
}

impl Drop for Pixels<'_> {
    fn drop(&mut self) {
        unsafe { CVPixelBufferUnlockBaseAddress(self.0, CVPixelBufferLockFlags::ReadOnly) };
    }
}

/// What the stream has brought since somebody last looked.
struct Slot {
    held: Mutex<Brought>,
    wake: Box<dyn Fn() + Send + Sync>,
}

#[derive(Default)]
struct Brought {
    picture: Option<Picture>,
    trouble: Option<Trouble>,
}

impl Slot {
    fn held(&self) -> MutexGuard<'_, Brought> {
        self.held.lock().unwrap_or_else(|held| held.into_inner())
    }

    fn fail(&self, trouble: Trouble) {
        // The first one says what happened.
        self.held().trouble.get_or_insert(trouble);
        (self.wake)();
    }
}

define_class!(
    // SAFETY: NSObject asks nothing of what is made from it, and this has no `Drop`.
    #[unsafe(super(NSObject))]
    #[name = "ShowTrakStreamOutput"]
    #[ivars = Arc<Slot>]
    struct Output;

    unsafe impl NSObjectProtocol for Output {}

    unsafe impl SCStreamOutput for Output {
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        fn brought(&self, _: &SCStream, sample: &CMSampleBuffer, _: SCStreamOutputType) {
            if !is_complete(sample) {
                return;
            }
            if let Some(buffer) = unsafe { sample.image_buffer() } {
                // The one before it that nobody took goes back to macOS, once the lock is
                // let go of.
                let before = self.ivars().held().picture.replace(Picture(buffer));
                drop(before);
                (self.ivars().wake)();
            }
        }
    }

    unsafe impl SCStreamDelegate for Output {
        #[unsafe(method(stream:didStopWithError:))]
        fn stopped(&self, _: &SCStream, error: &NSError) {
            self.ivars().fail(Trouble::from(Some(error)));
        }
    }
);

impl Output {
    fn new(slot: Arc<Slot>) -> Retained<Output> {
        let output = Output::alloc().set_ivars(slot);
        unsafe { msg_send![super(output), init] }
    }
}

/// Whether there is a new picture in it. Most of the others say that nothing changed.
fn is_complete(sample: &CMSampleBuffer) -> bool {
    let Some(about) = (unsafe { sample.sample_attachments_array(false) }) else {
        return false;
    };
    // The same thing under its other name.
    let about: &NSArray<NSDictionary<SCStreamFrameInfo, NSNumber>> =
        unsafe { &*CFRetained::as_ptr(&about).as_ptr().cast() };
    about
        .firstObject()
        .and_then(|about| about.objectForKey(unsafe { SCStreamFrameInfoStatus }))
        .is_some_and(|status| status.as_isize() == SCFrameStatus::Complete.0)
}

/// Something of macOS that is only handed from one thread to another.
struct Handed<T>(T);
unsafe impl<T> Send for Handed<T> {}

/// ScreenCaptureKit's own idea of a monitor.
fn named(id: u32) -> Result<Retained<SCDisplay>, Trouble> {
    let (answer, answered) = channel();
    let block = RcBlock::new(
        move |content: *mut SCShareableContent, error: *mut NSError| {
            let found = match unsafe { content.as_ref() } {
                Some(content) => unsafe { content.displays() }
                    .iter()
                    .find(|display| unsafe { display.displayID() } == id)
                    .ok_or_else(|| Trouble::Failed("macOS does not offer that screen".into())),
                None => Err(Trouble::from(unsafe { error.as_ref() })),
            };
            let _ = answer.send(Handed(found));
        },
    );
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            true, true, &block,
        );
    }
    match answered.recv_timeout(ANSWER) {
        Ok(found) => found.0,
        Err(_) => Err(Trouble::Failed("macOS did not answer".into())),
    }
}

/// An open stream. Closed when it is dropped.
pub struct Feed {
    stream: Retained<SCStream>,
    /// The stream does not keep these.
    _output: Retained<Output>,
    slot: Arc<Slot>,
    pub shape: Shape,
}

impl Feed {
    /// `wake` is called, on another thread, when there is a picture or trouble. Returns
    /// before there is either.
    pub fn open(
        display: &Display,
        shape: Shape,
        wake: impl Fn() + Send + Sync + 'static,
    ) -> Result<Feed, Trouble> {
        if !CGPreflightScreenCaptureAccess() {
            return Err(Trouble::Permission);
        }
        autoreleasepool(|_| {
            let shown = named(display.id)?;
            let slot = Arc::new(Slot {
                held: Mutex::default(),
                wake: Box::new(wake),
            });
            let output = Output::new(slot.clone());
            let stream = unsafe {
                let filter = SCContentFilter::initWithDisplay_excludingWindows(
                    SCContentFilter::alloc(),
                    &shown,
                    &NSArray::new(),
                );
                SCStream::initWithFilter_configuration_delegate(
                    SCStream::alloc(),
                    &filter,
                    &shape.configuration(),
                    Some(ProtocolObject::from_ref(&*output)),
                )
            };
            let queue = DispatchQueue::new("showtrak.screen", None);
            unsafe {
                stream.addStreamOutput_type_sampleHandlerQueue_error(
                    ProtocolObject::from_ref(&*output),
                    SCStreamOutputType::Screen,
                    Some(&queue),
                )
            }
            .map_err(|error| Trouble::from(Some(&error)))?;
            let failed = slot.clone();
            unsafe {
                stream.startCaptureWithCompletionHandler(Some(&RcBlock::new(
                    move |error: *mut NSError| {
                        if let Some(error) = error.as_ref() {
                            failed.fail(Trouble::from(Some(error)));
                        }
                    },
                )));
            }
            Ok(Feed {
                stream,
                _output: output,
                slot,
                shape,
            })
        })
    }

    /// From now on like this. Pictures of the old size may still be on their way.
    pub fn reshape(&mut self, shape: Shape) {
        if shape == self.shape {
            return;
        }
        self.shape = shape;
        let slot = self.slot.clone();
        autoreleasepool(|_| unsafe {
            self.stream.updateConfiguration_completionHandler(
                &shape.configuration(),
                Some(&RcBlock::new(move |error: *mut NSError| {
                    if let Some(error) = error.as_ref() {
                        slot.fail(Trouble::from(Some(error)));
                    }
                })),
            );
        });
    }

    /// The newest picture, if there is one nobody has had, in the size that is wanted.
    pub fn take(&self) -> Option<Picture> {
        let picture = self.slot.held().picture.take()?;
        (picture.size() == self.shape.size).then_some(picture)
    }

    pub fn trouble(&self) -> Option<Trouble> {
        self.slot.held().trouble.clone()
    }
}

impl Drop for Feed {
    fn drop(&mut self) {
        autoreleasepool(|_| unsafe { self.stream.stopCaptureWithCompletionHandler(None) });
    }
}
