//! H.264 through Media Foundation: the graphics card's encoder where it has one,
//! and Microsoft's own on the processor everywhere else.

use std::mem::ManuallyDrop;
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

use windows::Win32::Media::MediaFoundation::{
    CLSID_MSH264EncoderMFT, CODECAPI_AVEncCommonBufferSize, CODECAPI_AVEncCommonMeanBitRate,
    CODECAPI_AVEncCommonRateControlMode, CODECAPI_AVEncMPVDefaultBPictureCount,
    CODECAPI_AVEncMPVGOPSize, CODECAPI_AVEncVideoForceKeyFrame, CODECAPI_AVLowLatencyMode,
    ICodecAPI, IMF2DBuffer, IMFActivate, IMFMediaEventGenerator, IMFMediaType, IMFSample,
    IMFTransform, METransformHaveOutput, METransformNeedInput, MF_E_NOTACCEPTING,
    MF_E_TRANSFORM_NEED_MORE_INPUT, MF_E_TRANSFORM_STREAM_CHANGE, MF_EVENT_FLAG_NONE,
    MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE,
    MF_MT_MPEG_SEQUENCE_HEADER, MF_MT_MPEG2_PROFILE, MF_MT_PIXEL_ASPECT_RATIO, MF_MT_SUBTYPE,
    MF_MT_TRANSFER_FUNCTION, MF_MT_VIDEO_NOMINAL_RANGE, MF_MT_VIDEO_PRIMARIES, MF_MT_YUV_MATRIX,
    MF_TRANSFORM_ASYNC_UNLOCK, MFMediaType_Video, MFNominalRange_16_235, MFT_ENUM_ADAPTER_LUID,
    MFT_ENUM_FLAG_HARDWARE, MFT_ENUM_FLAG_SORTANDFILTER, MFT_FRIENDLY_NAME_Attribute,
    MFT_MESSAGE_COMMAND_FLUSH, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING,
    MFT_MESSAGE_NOTIFY_START_OF_STREAM, MFT_MESSAGE_SET_D3D_MANAGER, MFT_OUTPUT_DATA_BUFFER,
    MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES, MFT_OUTPUT_STREAM_PROVIDES_SAMPLES,
    MFT_REGISTER_TYPE_INFO, MFVideoFormat_H264, MFVideoFormat_NV12, MFVideoInterlace_Progressive,
    MFVideoPrimaries_BT709, MFVideoTransFunc_709, MFVideoTransferMatrix_BT709,
    eAVEncCommonRateControlMode_CBR, eAVEncH264VProfile_ConstrainedBase, eAVEncH264VProfile_High,
    eAVEncH264VProfile_Main,
};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance, CoTaskMemFree};
use windows::Win32::System::Variant::VARIANT;
use windows::core::{GUID, Interface, PWSTR};

use super::capture::Frame;
use super::dxgi::{self, Card};
use super::mf::{MediaFoundation, Pool};
use super::system::failed;
use crate::stream::bitstream::{Assembler, Unit};
use crate::stream::preset::Preset;

/// A hardware encoder that has not asked for a picture by then is stuck.
const STUCK: Duration = Duration::from_secs(2);
/// How long to wait for a picture to come out before going on without it.
const PATIENCE: Duration = Duration::from_millis(150);
/// Key frames are only made when somebody asks: this far apart on their own.
const KEY_DISTANCE: u32 = 100_000;

enum Signal {
    NeedInput,
    HaveOutput,
}

pub struct Encoder {
    mf: MediaFoundation,
    transform: IMFTransform,
    settings: Option<ICodecAPI>,
    /// Only a hardware encoder works by itself and says when it is ready.
    signals: Option<Receiver<Signal>>,
    wanted: u32,
    assembler: Assembler,
    pictures: Pool,
    results: Pool,
    size: (u32, u32),
    fps: u32,
    pub name: String,
    pub hardware: bool,
    waiting_since: Option<Instant>,
}

/// One compressed picture, and when it was captured.
pub struct Encoded {
    pub unit: Unit,
    pub micros: u64,
}

fn number(value: u32) -> VARIANT {
    VARIANT::from(value)
}

fn pair(high: u32, low: u32) -> u64 {
    u64::from(high) << 32 | u64::from(low)
}

impl Encoder {
    /// `card`: where the pictures are, when they are on a real graphics card.
    pub fn open(
        mf: MediaFoundation,
        card: Option<&Card>,
        size: (u32, u32),
        preset: &Preset,
    ) -> Result<Encoder, String> {
        for candidate in card.into_iter().flat_map(|card| hardware(&mf, card)) {
            let name = friendly_name(&candidate).unwrap_or_else(|| "hardware encoder".into());
            let opened = unsafe { candidate.ActivateObject::<IMFTransform>() }
                .map_err(failed("it does not start"))
                .and_then(|transform| {
                    Encoder::set_up(mf, transform, card, size, preset, name.clone())
                });
            match opened {
                Ok(encoder) => return Ok(encoder),
                Err(error) => eprintln!("not using {name}: {error}"),
            }
        }
        let transform =
            unsafe { CoCreateInstance(&CLSID_MSH264EncoderMFT, None, CLSCTX_INPROC_SERVER) }
                .map_err(failed("Windows has no H.264 encoder"))?;
        let name = "Microsoft H.264 Encoder (software)".to_owned();
        Encoder::set_up(mf, transform, None, size, preset, name)
    }

    fn set_up(
        mf: MediaFoundation,
        transform: IMFTransform,
        card: Option<&Card>,
        size: (u32, u32),
        preset: &Preset,
        name: String,
    ) -> Result<Encoder, String> {
        let hardware = card.is_some();
        let mut signals = None;
        if let Some(card) = card {
            unsafe {
                let attributes = transform.GetAttributes().map_err(failed("no attributes"))?;
                attributes
                    .SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)
                    .map_err(failed("it stays locked"))?;
                let manager = mf
                    .manager(&card.device)
                    .map_err(failed("no device manager"))?;
                transform
                    .ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize)
                    .map_err(failed("it does not work on this graphics card"))?;
            }
            signals = Some(listen(&transform)?);
        }
        let settings = transform.cast::<ICodecAPI>().ok();
        let encoder = Encoder {
            mf,
            transform,
            settings,
            signals,
            wanted: 0,
            assembler: Assembler::default(),
            pictures: Pool::new(),
            results: Pool::new(),
            size,
            fps: preset.fps,
            name,
            hardware,
            waiting_since: None,
        };
        encoder.start(preset)
    }

    /// Not every encoder knows every setting, and none of them is worth failing for.
    fn set(&self, setting: &GUID, value: VARIANT) {
        if let Some(settings) = &self.settings {
            unsafe {
                let _ = settings.SetValue(setting, &value);
            }
        }
    }

    fn start(mut self, preset: &Preset) -> Result<Encoder, String> {
        let rate = eAVEncCommonRateControlMode_CBR.0 as u32;
        self.set(&CODECAPI_AVEncCommonRateControlMode, number(rate));
        self.set(&CODECAPI_AVEncCommonMeanBitRate, number(preset.bitrate));
        // One second's worth: a changed screen may be a large frame, within reason.
        self.set(&CODECAPI_AVEncCommonBufferSize, number(preset.bitrate));
        self.set(&CODECAPI_AVLowLatencyMode, VARIANT::from(true));
        self.set(&CODECAPI_AVEncMPVGOPSize, number(KEY_DISTANCE));
        self.set(&CODECAPI_AVEncMPVDefaultBPictureCount, number(0));

        let profiles = [
            eAVEncH264VProfile_High,
            eAVEncH264VProfile_Main,
            eAVEncH264VProfile_ConstrainedBase,
        ];
        let mut outcome = Err("it takes no H.264 settings".to_owned());
        for profile in profiles {
            outcome = self
                .output_type(preset, profile.0 as u32)
                .and_then(|kind| unsafe { self.transform.SetOutputType(0, &kind, 0) })
                .map_err(failed("it does not make this size of picture"));
            if outcome.is_ok() {
                break;
            }
        }
        outcome?;
        self.input_type()
            .and_then(|kind| unsafe { self.transform.SetInputType(0, &kind, 0) })
            .map_err(failed("it does not take this size of picture"))?;
        unsafe {
            let _ = self.transform.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            self.transform
                .ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)
                .and_then(|()| {
                    self.transform
                        .ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)
                })
                .map_err(failed("it does not begin"))?;
        }
        self.read_header();
        Ok(self)
    }

    fn picture_type(&self, format: &GUID) -> windows::core::Result<IMFMediaType> {
        let kind = self.mf.media_type()?;
        unsafe {
            kind.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            kind.SetGUID(&MF_MT_SUBTYPE, format)?;
            kind.SetUINT64(&MF_MT_FRAME_SIZE, pair(self.size.0, self.size.1))?;
            kind.SetUINT64(&MF_MT_FRAME_RATE, pair(self.fps, 1))?;
            kind.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pair(1, 1))?;
            kind.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            kind.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32)?;
            kind.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32)?;
            kind.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32)?;
            kind.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32)?;
        }
        Ok(kind)
    }

    fn input_type(&self) -> windows::core::Result<IMFMediaType> {
        self.picture_type(&MFVideoFormat_NV12)
    }

    fn output_type(&self, preset: &Preset, profile: u32) -> windows::core::Result<IMFMediaType> {
        let kind = self.picture_type(&MFVideoFormat_H264)?;
        unsafe {
            kind.SetUINT32(&MF_MT_AVG_BITRATE, preset.bitrate)?;
            kind.SetUINT32(&MF_MT_MPEG2_PROFILE, profile)?;
        }
        Ok(kind)
    }

    /// Some encoders announce the parameter sets here and leave them out of frames.
    fn read_header(&mut self) {
        let mut header = vec![0u8; 1024];
        let mut length = 0;
        let read = unsafe {
            self.transform.GetOutputCurrentType(0).and_then(|kind| {
                kind.GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut header, Some(&mut length))
            })
        };
        if read.is_ok() {
            self.assembler.header(&header[..length as usize]);
        }
    }

    /// Known once the first picture is out.
    pub fn codec(&self) -> Option<&str> {
        self.assembler.codec()
    }

    /// Compress one picture. Mostly one comes out; a hardware encoder may keep the
    /// first few to itself for a while.
    pub fn encode(&mut self, frame: Frame, micros: u64, key: bool) -> Result<Vec<Encoded>, String> {
        let sample = self
            .sample(frame)
            .map_err(failed("no memory for a picture"))?;
        unsafe {
            let _ = sample.SetSampleTime(micros as i64 * 10);
            let _ = sample.SetSampleDuration(10_000_000 / i64::from(self.fps));
        }
        if key {
            self.set(&CODECAPI_AVEncVideoForceKeyFrame, number(1));
        }
        let mut out = Vec::new();
        if self.signals.is_none() {
            self.put(&sample, &mut out)?;
            while self.take(&mut out)? {}
            return Ok(out);
        }
        let started = Instant::now();
        while self.wanted == 0 {
            if started.elapsed() > STUCK {
                return Err("the encoder is stuck".into());
            }
            self.listen(STUCK, &mut out)?;
        }
        self.wanted -= 1;
        unsafe { self.transform.ProcessInput(0, &sample, 0) }
            .map_err(failed("the encoder took no picture"))?;
        let since = *self.waiting_since.get_or_insert(started);
        while out.is_empty() && started.elapsed() < PATIENCE {
            self.listen(PATIENCE.saturating_sub(started.elapsed()), &mut out)?;
        }
        while self.listen(Duration::ZERO, &mut out)? {}
        if !out.is_empty() {
            self.waiting_since = None;
        } else if since.elapsed() > STUCK {
            return Err("nothing comes out of the encoder".into());
        }
        Ok(out)
    }

    /// Deal with one signal of a hardware encoder. False when there was none.
    fn listen(&mut self, longest: Duration, out: &mut Vec<Encoded>) -> Result<bool, String> {
        let signal = match &self.signals {
            Some(signals) => signals.recv_timeout(longest),
            None => return Ok(false),
        };
        match signal {
            Ok(Signal::NeedInput) => self.wanted += 1,
            Ok(Signal::HaveOutput) => {
                self.take(out)?;
            }
            Err(RecvTimeoutError::Timeout) => return Ok(false),
            Err(RecvTimeoutError::Disconnected) => return Err("the encoder is gone".into()),
        }
        Ok(true)
    }

    fn put(&mut self, sample: &IMFSample, out: &mut Vec<Encoded>) -> Result<(), String> {
        match unsafe { self.transform.ProcessInput(0, sample, 0) } {
            Err(error) if error.code() == MF_E_NOTACCEPTING => {
                while self.take(out)? {}
                unsafe { self.transform.ProcessInput(0, sample, 0) }
            }
            other => other,
        }
        .map_err(failed("the encoder took no picture"))
    }

    fn sample(&mut self, frame: Frame) -> windows::core::Result<IMFSample> {
        let buffer = match frame {
            Frame::Memory(picture) => {
                let length = picture.data.len() as u32;
                let buffer = self.pictures.buffer(&self.mf, length)?;
                let mut data = std::ptr::null_mut();
                unsafe {
                    buffer.Lock(&mut data, None, None)?;
                    data.copy_from_nonoverlapping(picture.data.as_ptr(), picture.data.len());
                    buffer.Unlock()?;
                    buffer.SetCurrentLength(length)?;
                }
                buffer
            }
            Frame::Card(texture) => {
                let buffer = self.mf.surface(&texture)?;
                unsafe {
                    let length = buffer.cast::<IMF2DBuffer>()?.GetContiguousLength()?;
                    buffer.SetCurrentLength(length)?;
                }
                buffer
            }
        };
        self.mf.sample(&buffer)
    }

    /// Take one compressed picture out. False when there is none.
    fn take(&mut self, out: &mut Vec<Encoded>) -> Result<bool, String> {
        let what = "the encoder gave no picture";
        let info = unsafe { self.transform.GetOutputStreamInfo(0) }.map_err(failed(what))?;
        let provides =
            (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0) as u32;
        let sample = if info.dwFlags & provides == 0 {
            let size = info.cbSize.max(self.size.0 * self.size.1 * 3 / 2);
            let buffer = self.results.buffer(&self.mf, size).map_err(failed(what))?;
            Some(self.mf.sample(&buffer).map_err(failed(what))?)
        } else {
            None
        };
        let mut output = [MFT_OUTPUT_DATA_BUFFER {
            pSample: ManuallyDrop::new(sample),
            ..Default::default()
        }];
        let mut status = 0;
        let result = unsafe { self.transform.ProcessOutput(0, &mut output, &mut status) };
        let [mut output] = output;
        let sample = unsafe {
            ManuallyDrop::drop(&mut output.pEvents);
            ManuallyDrop::take(&mut output.pSample)
        };
        match result {
            Ok(()) => {}
            Err(error) if error.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(false),
            Err(error) if error.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                unsafe {
                    self.transform
                        .GetOutputAvailableType(0, 0)
                        .and_then(|kind| self.transform.SetOutputType(0, &kind, 0))
                }
                .map_err(failed(what))?;
                self.read_header();
                return Ok(true);
            }
            Err(error) => return Err(failed(what)(error)),
        }
        let Some(sample) = sample else {
            return Ok(false);
        };
        let micros = unsafe { sample.GetSampleTime() }.unwrap_or(0) as u64 / 10;
        let data = read(&sample).map_err(failed(what))?;
        let unit = self.assembler.unit(&data);
        if !unit.data.is_empty() {
            out.push(Encoded { unit, micros });
        }
        Ok(true)
    }
}

fn read(sample: &IMFSample) -> windows::core::Result<Vec<u8>> {
    unsafe {
        let buffer = sample.ConvertToContiguousBuffer()?;
        let (mut data, mut length) = (std::ptr::null_mut(), 0);
        buffer.Lock(&mut data, None, Some(&mut length))?;
        let copy = std::slice::from_raw_parts(data, length as usize).to_vec();
        buffer.Unlock()?;
        Ok(copy)
    }
}

/// The encoders on this graphics card.
fn hardware(mf: &MediaFoundation, card: &Card) -> Vec<IMFActivate> {
    let kind = |format| MFT_REGISTER_TYPE_INFO {
        guidMajorType: MFMediaType_Video,
        guidSubtype: format,
    };
    let luid = card.luid;
    let mut bytes = [0u8; 8];
    bytes[..4].copy_from_slice(&luid.LowPart.to_ne_bytes());
    bytes[4..].copy_from_slice(&luid.HighPart.to_ne_bytes());
    let Ok(attributes) = mf.attributes() else {
        return Vec::new();
    };
    if unsafe { attributes.SetBlob(&MFT_ENUM_ADAPTER_LUID, &bytes) }.is_err() {
        return Vec::new();
    }
    mf.encoders(
        MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
        kind(MFVideoFormat_NV12),
        kind(MFVideoFormat_H264),
        Some(&attributes),
    )
}

/// What the encoders on a card call themselves, for the probe.
pub fn hardware_names(mf: &MediaFoundation, card: &Card) -> Vec<String> {
    hardware(mf, card)
        .iter()
        .filter_map(friendly_name)
        .collect()
}

fn friendly_name(activate: &IMFActivate) -> Option<String> {
    let (mut text, mut length) = (PWSTR::null(), 0);
    unsafe {
        activate
            .GetAllocatedString(&MFT_FRIENDLY_NAME_Attribute, &mut text, &mut length)
            .ok()?;
        let name = dxgi::text(std::slice::from_raw_parts(text.0, length as usize));
        CoTaskMemFree(Some(text.0.cast()));
        Some(name).filter(|name| !name.is_empty())
    }
}

/// A hardware encoder's signals come from a call that waits without end, so that
/// gets a thread of its own. It ends when the encoder does.
fn listen(transform: &IMFTransform) -> Result<Receiver<Signal>, String> {
    struct Generator(IMFMediaEventGenerator);
    // Media Foundation's objects may be used from any thread.
    unsafe impl Send for Generator {}

    let generator = Generator(
        transform
            .cast()
            .map_err(failed("it does not work by itself"))?,
    );
    let (sender, receiver) = channel();
    std::thread::spawn(move || {
        let generator = generator;
        while let Ok(event) = unsafe { generator.0.GetEvent(MF_EVENT_FLAG_NONE) } {
            let signal = match unsafe { event.GetType() } {
                Ok(kind) if kind == METransformNeedInput.0 as u32 => Signal::NeedInput,
                Ok(kind) if kind == METransformHaveOutput.0 as u32 => Signal::HaveOutput,
                Ok(_) => continue,
                Err(_) => return,
            };
            if sender.send(signal).is_err() {
                return;
            }
        }
    });
    Ok(receiver)
}

impl Drop for Encoder {
    fn drop(&mut self) {
        // Ends the thread above, which holds on to the encoder.
        if self.hardware
            && let Ok(shutdown) = self
                .transform
                .cast::<windows::Win32::Media::MediaFoundation::IMFShutdown>()
        {
            unsafe {
                let _ = shutdown.Shutdown();
            }
        }
    }
}
