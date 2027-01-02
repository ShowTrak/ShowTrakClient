/**
 * @fileoverview
 * The hidden page of the Remote Desktop capture host (Linux on X11, and macOS where
 * the native program is missing):
 * captures one monitor and compresses it, and hands each frame to the main
 * process, which holds the connection to the server.
 *
 * Which monitor is not decided here: the page asks for a screen, and the main
 * process answers with the one the session is for
 * (src/Modules/RemoteDesktop/host/picture.ts). When a frame may be compressed is
 * decided by ./lib/remote-desktop-pacer.
 *
 * On Linux the capture delivers every frame whether or not anything changed, so
 * each is compared with the one before it, and a screen that stays still is soon
 * looked at less often (./lib/remote-desktop-rest).
 */
import type { CaptureSettings, ToCapturePage } from '../../types/remote-desktop-capture';
import { Pacer, SamePixels } from './lib/remote-desktop-pacer';
import { Comparing } from './lib/remote-desktop-compare';
import { Content } from './lib/remote-desktop-content';
import { Rest, REST_FPS, type RestStep } from './lib/remote-desktop-rest';

const API = window.RemoteDesktopCaptureAPI!;
const Pace = new Pacer();
const Resting = new Rest();
const Shown = new Content();
const IsMac = navigator.userAgent.includes('Macintosh');

let Settings: CaptureSettings | null = null;
let Track: MediaStreamTrack | null = null;
let Encoder: VideoEncoder | null = null;
let Hardware = false;
/**
 * Set once hardware compression has failed here: not tried again in this session.
 * From the start on Linux, where Chromium offers none and takes as long to say so
 * as it takes to start.
 */
let SoftwareOnly = !IsMac;
/** Whether the server is there to send to: everything before a frame may come before that. */
let Open = false;
/** The newest picture, kept for when there is room for it and to send again. */
let Latest: VideoFrame | null = null;
/** While the encoder is being replaced or set differently. */
let Changing = false;
/**
 * Until when a picture of the size before the last change is left alone: one of
 * the new size is on its way, and each of the two would be sent in full.
 */
let NewSizeUntil = 0;
const NEW_SIZE_MS = 500;
/** A hardware encoder has had a frame this long: time to ask whether it is coming. */
const LEFT_OUT_MS = 100;
let Stopped = false;
/** What was last said about the stream (SayConfigured). */
let Said = '';
let LastTimestamp = 0;
/** No more pictures a second than this for now, if anything. */
let Limit: number | null = null;
/**
 * Before the first frame the capture runs at least this fast, whatever the preset
 * says: some systems take one or two of its intervals to deliver a picture.
 */
const START_FPS = 20;
let Started = false;
let Timer: number | undefined;

/** When each frame in the encoder was handed to it. */
const SubmittedAt = new Map<number, number>();
let LeftOutTimer: number | undefined;
let Counted = { Sent: 0, Skipped: 0, EncodeMs: 0 };
let StatsTimer: number | undefined;

function Fail(What: string, Err: unknown): void {
  if (Stopped) return;
  const Reason = Err instanceof Error ? Err.message : String(Err);
  API.Send({ t: 'failed', Error: `${What}: ${Reason}` });
  Stop();
}

function Stop(): void {
  Stopped = true;
  clearTimeout(Timer);
  clearTimeout(StatsTimer);
  clearTimeout(LeftOutTimer);
  Track?.stop();
  if (Encoder && Encoder.state !== 'closed') Encoder.close();
  Latest?.close();
  Latest = null;
}

// ---- Figures --------------------------------------------------------------------

/** Once a second while there is something to count, and no timer otherwise. */
function Count(What: Partial<typeof Counted>): void {
  Counted.Sent += What.Sent ?? 0;
  Counted.Skipped += What.Skipped ?? 0;
  Counted.EncodeMs += What.EncodeMs ?? 0;
  StatsTimer ??= window.setTimeout(() => {
    StatsTimer = undefined;
    const { Sent, Skipped, EncodeMs } = Counted;
    Counted = { Sent: 0, Skipped: 0, EncodeMs: 0 };
    API.Send({
      t: 'stats',
      Stats: { Sent, Skipped, EncodeMs: Sent ? Math.round((EncodeMs / Sent) * 10) / 10 : 0 },
    });
  }, 1000);
}

// ---- Compression ----------------------------------------------------------------

function ConfigFor(For: CaptureSettings, Acceleration: HardwareAcceleration): VideoEncoderConfig {
  return {
    codec: For.Codec,
    width: For.Width,
    height: For.Height,
    framerate: For.Fps,
    bitrate: For.Bitrate,
    // A ceiling that is kept: the variable mode puts quality before it.
    bitrateMode: 'constant',
    latencyMode: 'realtime',
    contentHint: Shown.Hint,
    hardwareAcceleration: Acceleration,
    // Annex B: every key frame then carries what decoding needs to start.
    avc: { format: 'annexb' },
  };
}

async function PickConfig(For: CaptureSettings): Promise<VideoEncoderConfig> {
  // Nothing to choose between, and asking builds a whole compressor to find out
  // (75 ms at 1080p): one that cannot do it says so to OnEncoderError.
  if (SoftwareOnly) {
    Hardware = false;
    return ConfigFor(For, 'no-preference');
  }
  for (const Acceleration of ['prefer-hardware', 'no-preference'] as const) {
    const Config = ConfigFor(For, Acceleration);
    const { supported } = await VideoEncoder.isConfigSupported(Config);
    if (!supported) continue;
    Hardware = Acceleration === 'prefer-hardware';
    return Config;
  }
  throw new Error('this machine cannot compress H.264');
}

function OnChunk(Chunk: EncodedVideoChunk): void {
  const At = SubmittedAt.get(Chunk.timestamp) ?? performance.now();
  for (const Earlier of SubmittedAt.keys()) {
    if (Earlier <= Chunk.timestamp) SubmittedAt.delete(Earlier);
  }
  const Data = new Uint8Array(Chunk.byteLength);
  Chunk.copyTo(Data);
  const Seq = Pace.NoteOutput(Chunk.timestamp, Data.byteLength, performance.now());
  API.Send({
    t: 'frame',
    Frame: { Seq, Key: Chunk.type === 'key', Timestamp: Chunk.timestamp, Data },
  });
  Count({ Sent: 1, EncodeMs: performance.now() - At });
  if (!Hardware && Shown.NoteOutput(Data.byteLength, Chunk.type === 'key')) Reconfigure();
  if (!Started) {
    Started = true;
    if (Settings && (Limit !== null || Settings.Fps < START_FPS)) SetRate(Settings);
  }
  Pump();
}

/**
 * VideoToolbox leaves frames out when they would go over the bandwidth, and says
 * nothing: waiting for them would be the end of the picture. Once everything has
 * been asked for, what did not come out is not coming.
 */
function WatchLeftOut(): void {
  if (!Hardware || LeftOutTimer !== undefined) return;
  LeftOutTimer = window.setTimeout(() => {
    LeftOutTimer = undefined;
    const [Oldest] = SubmittedAt.values();
    if (Oldest === undefined || Stopped || Changing || Encoder?.state !== 'configured') return;
    if (performance.now() - Oldest < LEFT_OUT_MS) {
      WatchLeftOut();
      return;
    }
    const Asked = Encoder;
    const Newest = LastTimestamp;
    const Settle = (): void => {
      // A new one starts with a clean slate (Apply).
      if (Stopped || Changing || Encoder !== Asked) return;
      for (const Timestamp of SubmittedAt.keys()) {
        if (Timestamp <= Newest) SubmittedAt.delete(Timestamp);
      }
      const Skipped = Pace.NoteLeftOut(Newest);
      if (Skipped) Count({ Skipped });
      if (SubmittedAt.size) WatchLeftOut();
      Pump();
    };
    // One that cannot any more says so to OnEncoderError.
    Asked.flush().then(Settle, () => {});
  }, LEFT_OUT_MS);
}

function OnEncoderError(Err: DOMException): void {
  Encoder = null;
  if (!Hardware || Stopped) {
    Fail('The picture could not be compressed', Err);
    return;
  }
  // The graphics card gave up (reset, or out of sessions): carry on without it.
  SoftwareOnly = true;
  if (Settings) void Apply(Settings);
}

/** The same settings, with what has changed beside them. */
function Reconfigure(): void {
  if (Settings) void Apply({ ...Settings });
}

/** Set the encoder for these settings, and say so before its first frame. */
async function Apply(Next: CaptureSettings): Promise<void> {
  Settings = Next;
  // One at a time. The one under way sees that the settings are not its own any more.
  if (Changing) return;
  Changing = true;
  try {
    let Done: CaptureSettings | null = null;
    while (!Stopped && (Done !== Settings || !Encoder)) {
      const Wanted: CaptureSettings = Settings;
      // Side by side: starting the capture and the compressor each take a while.
      Resting.Reset(performance.now());
      const Capturing = CaptureAs(Wanted);
      Capturing.catch(() => {});
      Shown.Configure(Wanted.Bitrate, Wanted.Fps);
      const Config = await PickConfig(Wanted);
      if (Encoder?.state === 'configured') await Encoder.flush().catch(() => {});
      Encoder ??= new VideoEncoder({ output: OnChunk, error: OnEncoderError });
      Encoder.configure(Config);
      await Capturing;
      // It gave up in the meantime (OnEncoderError): again, with what it is now.
      if (Encoder?.state !== 'configured') continue;
      SubmittedAt.clear();
      Pace.Configure(Wanted.MaxUnacknowledged, Wanted.Fps, Wanted.Bitrate);
      NewSizeUntil = performance.now() + NEW_SIZE_MS;
      SayConfigured(Wanted);
      Done = Wanted;
    }
  } catch (Err) {
    Fail('The screen could not be captured', Err);
  }
  Changing = false;
  Pump();
}

/** What is sent from here on, if that is not what was said last. */
function SayConfigured({ Codec, Width, Height }: CaptureSettings): void {
  const Configured = { Codec, Width, Height, Encoder: EncoderName(), Hardware };
  const Words = JSON.stringify(Configured);
  if (Words === Said) return;
  Said = Words;
  API.Send({ t: 'configured', Configured });
}

function EncoderName(): string {
  if (!Hardware) return 'OpenH264';
  return 'VideoToolbox';
}

function HasSize(Picture: VideoFrame, For: CaptureSettings): boolean {
  // The capture rounds its own way.
  return (
    Math.abs(Picture.displayWidth - For.Width) <= 2 &&
    Math.abs(Picture.displayHeight - For.Height) <= 2
  );
}

/** Compress the newest picture if there is reason and room to, or wait until there is. */
function Pump(): void {
  clearTimeout(Timer);
  if (Stopped || Changing || !Open || !Latest || Encoder?.state !== 'configured') return;
  const Now = performance.now();
  if (Now < NewSizeUntil && Settings && !HasSize(Latest, Settings)) {
    Timer = window.setTimeout(Pump, NewSizeUntil - Now);
    return;
  }
  const Next = Pace.Next(Now);
  if (Next) {
    // On the clock, and always later than the one before it, also for a picture
    // that is sent again.
    const Timestamp = Math.max(
      LastTimestamp + 1,
      Math.round((performance.timeOrigin + Now) * 1000)
    );
    LastTimestamp = Timestamp;
    const Picture = new VideoFrame(Latest, { timestamp: Timestamp });
    SubmittedAt.set(Timestamp, Now);
    Pace.NoteSubmitted(Timestamp, Next.Key);
    Encoder.encode(Picture, { keyFrame: Next.Key });
    Picture.close();
    WatchLeftOut();
  }
  const Wait = Pace.WaitMs(Now);
  if (Wait !== null) Timer = window.setTimeout(Pump, Wait);
}

// ---- Capture --------------------------------------------------------------------

function ConstraintsFor(For: CaptureSettings, Wanted = For.Fps): MediaTrackConstraints {
  // Looking less often than that saves nothing more, and a change would be seen late.
  const Most = Limit === null ? Wanted : Math.min(Wanted, Math.max(Limit, REST_FPS));
  const Fps = Started ? Most : Math.max(Wanted, START_FPS);
  return {
    width: { max: For.Width },
    height: { max: For.Height },
    frameRate: { max: Fps },
  };
}

/** Have the pictures come as these settings want them. */
async function CaptureAs(For: CaptureSettings): Promise<void> {
  Track ??= await StartCapture(For);
  await Track.applyConstraints(ConstraintsFor(For));
}

function TakeRest(Step: RestStep): void {
  // While settings change the capture is on its way to the full rate by itself.
  if (!Step || IsMac || Stopped || Changing || !Track || !Settings) return;
  if (Step === 'watch') {
    API.Send({ t: 'watch' });
    return;
  }
  SetRate(Settings, Step === 'rest' ? REST_FPS : Settings.Fps);
}

/** Capture this often from now on. The last one to ask is the one that counts. */
function SetRate(For: CaptureSettings, Fps = For.Fps): void {
  Track?.applyConstraints(ConstraintsFor(For, Fps)).catch((Err: unknown) =>
    Fail('The screen could not be captured', Err)
  );
}

async function StartCapture(For: CaptureSettings): Promise<MediaStreamTrack> {
  const Stream = await navigator.mediaDevices.getDisplayMedia({
    video: ConstraintsFor(For),
    audio: false,
  });
  const Captured = Stream.getVideoTracks()[0]!;
  Captured.addEventListener('ended', () => Fail('The capture ended', 'the system stopped it'));
  void ReadPictures(Captured);
  return Captured;
}

async function ReadPictures(Captured: MediaStreamTrack): Promise<void> {
  // One, so that what is read is always the newest.
  const Reader = new MediaStreamTrackProcessor({
    track: Captured,
    maxBufferSize: 1,
  }).readable.getReader();
  const Compared = new Comparing();
  let Seen = new Uint8Array(0);
  let Spare = new Uint8Array(0);
  try {
    for (;;) {
      const { value: Picture, done } = await Reader.read();
      if (done || Stopped) {
        Picture?.close();
        return;
      }
      const Look = Compared.Next();
      let Same = false;
      if (Look !== 'skip') {
        const Size = Picture.allocationSize();
        if (Spare.byteLength !== Size) Spare = new Uint8Array(Size);
        await Picture.copyTo(Spare);
      }
      if (Look === 'compare') {
        Same = SamePixels(Spare, Seen);
        Compared.Note(Same);
      }
      if (Stopped || (Same && Latest)) {
        Picture.close();
        const Now = performance.now();
        TakeRest(Resting.NoteSame(Now));
        if (Shown.NoteSame(Now)) {
          // Once more from the start, and made crisp.
          Pace.NoteChange(Now);
          Reconfigure();
        }
        continue;
      }
      Shown.NoteChange();
      TakeRest(Resting.NoteChange(performance.now()));
      if (Look !== 'skip') [Seen, Spare] = [Spare, Seen];
      Latest?.close();
      Latest = Picture;
      if (Pace.NoteChange(performance.now())) Count({ Skipped: 1 });
      Pump();
    }
  } catch (Err) {
    Fail('The screen could not be captured', Err);
  }
}

/** Somebody is watching less closely, or again: the capture and the compressor follow. */
function SetLimit(Fps: number | null): void {
  if (Fps === Limit || Stopped) return;
  Limit = Fps;
  Pace.Limit(Fps, performance.now());
  if (!Started || !Track || !Settings) return;
  // At its full rate again, and at rest again when there is still nothing to see.
  Resting.Reset(performance.now());
  SetRate(Settings);
}

// ---- The main process -----------------------------------------------------------

function OnMessage(Message: ToCapturePage): void {
  if (Message.t === 'settings') {
    // Another preset is always answered, also when nothing it says is another.
    Said = '';
    void Apply(Message.Settings);
  } else if (Message.t === 'stop') Stop();
  else {
    if (Message.t === 'open') Open = true;
    else if (Message.t === 'keyframe') Pace.WantKey();
    else if (Message.t === 'rate') SetLimit(Message.Fps);
    else if (Message.t === 'watching') TakeRest(Resting.NoteWatching());
    else if (Message.t === 'changed') TakeRest(Resting.NoteAnnounced(performance.now()));
    else Pace.NoteProgress(Message.Acknowledged, Message.Written, performance.now());
    Pump();
  }
}

API.OnMessage(OnMessage);
API.Send({ t: 'ready' });
