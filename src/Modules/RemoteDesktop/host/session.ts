// One Remote Desktop session in the capture host: the connection to the server,
// and everything that is said on it (docs/remote-desktop.md, ShowTrak-Protocol).
// Where the pictures come from (./picture) and what replays input are handed in,
// so what this decides can be tested without a screen.
//
// It ends once, for whichever reason comes first: the server, the client, the
// connection, or the pictures.
import type { Socket as Connection } from 'net';
import WebSocket from 'ws';

import type {
  RemoteDesktopControlBlock,
  RemoteDesktopPreset,
  RemoteDesktopSourceMessage,
} from '@showtrak/protocol';
import type {
  CaptureConfigured,
  CaptureFrame,
  CaptureStats,
  FromCapturePage,
  ToCapturePage,
} from '../../../UI/types/remote-desktop-capture';
import { PinnedTls } from '../../ServerTrust/pinned-tls';
import type { FromSource, StartMessage } from '../wire';
import type { Control } from './input';
import { IsPreset, SettingsFor, type PixelSize } from './presets';

const MAX_TEXT_BYTES = 256 * 1024;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const FRAME_HEADER_BYTES = 16;
const FRAME_KIND = 1;

export interface Limits {
  /** Until the server has answered. */
  ConnectMs: number;
  /** Until the first picture. */
  FirstPictureMs: number;
  PingEveryMs: number;
  /** Without hearing anything, the server is taken to be gone. */
  SilenceMs: number;
  /** For the last words to leave. */
  GoodbyeMs: number;
  /** How often the client hears what the connection has carried. */
  TrafficEveryMs: number;
}

const LIMITS: Limits = {
  ConnectMs: 10_000,
  FirstPictureMs: 10_000,
  PingEveryMs: 5_000,
  SilenceMs: 15_000,
  GoodbyeMs: 700,
  TrafficEveryMs: 1_000,
};

/** Where the pictures come from: a page that is told things and answers. */
export interface Picture {
  Send(Message: ToCapturePage): void;
  Close(): void;
}

/** Told whether input is replayed now, and why not. */
export type TellControl = (On: boolean, Reason: RemoteDesktopControlBlock | null) => void;

export interface SessionOptions {
  Start: StartMessage;
  /** The monitor in pixels. */
  Screen: PixelSize;
  OpenPicture: (OnMessage: (Message: FromCapturePage) => void) => Picture;
  OpenControl: (Tell: TellControl) => Control;
  /** To the client that started this. */
  Tell: (Message: FromSource) => void;
  /** Everything is over and let go of. */
  Done: () => void;
  Limits?: Partial<Limits>;
}

/** One frame as it is sent: 16 bytes about it, then the H.264. */
export function PackFrame(Frame: CaptureFrame): Buffer {
  const Packed = Buffer.allocUnsafe(FRAME_HEADER_BYTES + Frame.Data.byteLength);
  Packed.writeUInt8(FRAME_KIND, 0);
  Packed.writeUInt8(Frame.Key ? 1 : 0, 1);
  Packed.writeUInt16BE(0, 2);
  Packed.writeUInt32BE(Frame.Seq >>> 0, 4);
  Packed.writeBigUInt64BE(BigInt(Math.max(0, Math.round(Frame.Timestamp))), 8);
  Packed.set(Frame.Data, FRAME_HEADER_BYTES);
  return Packed;
}

export class HostSession {
  private readonly Options: SessionOptions;
  private readonly Limits: Limits;
  private readonly Socket: WebSocket;
  private readonly Picture: Picture;
  private readonly Control: Control;

  private Ended = false;
  private PageReady = false;
  private Preset: RemoteDesktopPreset;
  /** No more pictures a second than this for now, or as many as the preset has. */
  private Rate: number | null = null;
  /** What the page last said it makes, also from before the server was there. */
  private Configured: CaptureConfigured | null = null;
  private LastSent = 0;
  private Acknowledged = 0;
  private Written = 0;
  private HeardAt = Date.now();
  private readonly Connecting: NodeJS.Timeout;
  private Silence: NodeJS.Timeout | null = null;
  private FirstPicture: NodeJS.Timeout | null = null;
  private Connection: Connection | null = null;
  private Traffic: NodeJS.Timeout | null = null;
  private Told = { received: 0, sent: 0 };

  constructor(Options: SessionOptions) {
    const { Start } = Options;
    this.Options = Options;
    this.Limits = { ...LIMITS, ...Options.Limits };
    this.Preset = IsPreset(Start.preset) ? Start.preset : 'balanced';
    this.Socket = new WebSocket(Start.url, {
      ...PinnedTls(Start.certificate),
      headers: { Authorization: `Bearer ${Start.token}` },
      perMessageDeflate: false,
      maxPayload: MAX_TEXT_BYTES,
      followRedirects: false,
    });
    this.Listen();
    // Not `handshakeTimeout`: that one starts again once there is a connection, and
    // the screen is being captured all this time.
    this.Connecting = setTimeout(
      () => this.End('failed', 'The server did not answer'),
      this.Limits.ConnectMs
    );
    this.Control = Options.OpenControl((On, Reason) =>
      this.Say({ type: 'control', on: On, reason: Reason })
    );
    // Opened while the connection is still being made: it takes about as long.
    this.Picture = Options.OpenPicture((Message) => this.OnPicture(Message));
  }

  AllowControl(On: boolean): void {
    this.Control.Allow(On);
  }

  End(Reason: string, Why: string | null = null): void {
    if (this.Ended) return;
    this.Ended = true;
    clearTimeout(this.Connecting);
    if (this.Silence) clearInterval(this.Silence);
    if (this.FirstPicture) clearTimeout(this.FirstPicture);
    if (this.Traffic) clearInterval(this.Traffic);
    const LetGo = this.Control.End();
    this.Picture.Close();
    let Finished = false;
    const Finish = (): void => {
      if (Finished) return;
      Finished = true;
      clearTimeout(Goodbye);
      this.TellTraffic();
      this.Socket.terminate();
      this.Options.Tell({ t: 'exit', reason: Reason, error: Why });
      // Not before: with this process gone, nobody could stop that one any more.
      void LetGo.then(() => this.Options.Done());
    };
    const Goodbye = setTimeout(Finish, this.Limits.GoodbyeMs);
    if (this.Socket.readyState !== WebSocket.OPEN) {
      Finish();
      return;
    }
    this.Say({ type: 'bye', reason: Reason, error: Why });
    this.Socket.once('close', Finish);
    this.Socket.close(1000);
  }

  private Say(Message: RemoteDesktopSourceMessage): void {
    if (this.Socket.readyState === WebSocket.OPEN) this.Socket.send(JSON.stringify(Message));
  }

  /** What the connection has carried, if that is more than was last told. */
  private TellTraffic(): void {
    if (!this.Connection) return;
    const received = Math.max(this.Told.received, this.Connection.bytesRead);
    const sent = Math.max(this.Told.sent, this.Connection.bytesWritten);
    if (received === this.Told.received && sent === this.Told.sent) return;
    this.Told = { received, sent };
    this.Options.Tell({ t: 'traffic', received, sent });
  }

  // --- The connection ------------------------------------------------------------

  private Listen(): void {
    const { Socket } = this;
    const Heard = (): void => {
      this.HeardAt = Date.now();
    };
    Socket.on('ping', Heard);
    Socket.on('pong', Heard);
    Socket.on('upgrade', (Response) => (this.Connection = Response.socket));
    Socket.on('open', () => this.OnOpen());
    Socket.on('message', (Data, IsBinary) => {
      Heard();
      if (IsBinary || this.Ended) return;
      try {
        const Parsed: unknown = JSON.parse((Data as Buffer).toString('utf8'));
        if (Parsed && typeof Parsed === 'object') this.OnServer(Parsed as Record<string, unknown>);
      } catch {
        // Not a message.
      }
    });
    Socket.on('unexpected-response', (_Request, Response) =>
      this.End('failed', `The server refused the picture connection (${Response.statusCode})`)
    );
    Socket.on('error', (Err) =>
      this.End('failed', `The picture connection failed: ${Err.message}`)
    );
    Socket.on('close', (Code) => {
      if (Code === 1000 || Code === 1001) this.End('closed');
      else this.End('failed', 'The picture connection was lost');
    });
  }

  private OnOpen(): void {
    if (this.Ended) return;
    clearTimeout(this.Connecting);
    this.HeardAt = Date.now();
    this.Options.Tell({ t: 'connected' });
    this.Traffic = setInterval(() => this.TellTraffic(), this.Limits.TrafficEveryMs);
    this.ShowOpen();
    this.FirstPicture = setTimeout(
      () => this.End('failed', 'The screen gave no picture'),
      this.Limits.FirstPictureMs
    );
    this.Silence = setInterval(() => {
      if (Date.now() - this.HeardAt > this.Limits.SilenceMs) {
        this.End('failed', 'The server stopped answering');
      } else {
        this.Socket.ping();
      }
    }, this.Limits.PingEveryMs);
  }

  private OnServer(Message: Record<string, unknown>): void {
    const { type, seq, preset, fps } = Message;
    if (type === 'ack') {
      if (typeof seq !== 'number' || !(seq > this.Acknowledged)) return;
      // Never more than was sent: that would let later frames through unasked.
      this.Acknowledged = Math.min(seq, this.LastSent);
      this.ShowProgress();
    } else if (type === 'preset') {
      if (!IsPreset(preset) || preset === this.Preset) return;
      this.Preset = preset;
      if (this.PageReady) this.ShowSettings();
    } else if (type === 'rate') {
      const Known = fps === null || (typeof fps === 'number' && fps > 0);
      if (!Known || fps === this.Rate) return;
      this.Rate = fps;
      if (this.PageReady) this.Picture.Send({ t: 'rate', Fps: fps });
    } else if (type === 'keyframe') {
      this.Picture.Send({ t: 'keyframe' });
    } else if (type === 'control') {
      this.Control.Set(Message.on === true);
    } else if (type === 'input') {
      this.Control.Input(Message.events);
    } else if (type === 'stop') {
      this.End('closed');
    }
    // `sas` is for Windows. Anything else is from a server newer than this.
  }

  // --- The pictures ----------------------------------------------------------------

  private ShowSettings(): void {
    this.Picture.Send({
      t: 'settings',
      Settings: SettingsFor(this.Options.Screen, this.Preset),
    });
  }

  /** Once both are there: what will be sent, and that it may be. */
  private ShowOpen(): void {
    if (!this.PageReady || this.Socket.readyState !== WebSocket.OPEN) return;
    if (this.Configured) this.SayConfig(this.Configured);
    this.Picture.Send({ t: 'open' });
  }

  private ShowProgress(): void {
    this.Picture.Send({
      t: 'progress',
      Acknowledged: this.Acknowledged,
      Written: this.Written,
    });
  }

  private OnPicture(Message: FromCapturePage): void {
    if (this.Ended) return;
    if (Message.t === 'frame') this.SendFrame(Message.Frame);
    else if (Message.t === 'stats') this.SendStats(Message.Stats);
    else if (Message.t === 'failed') this.End('failed', Message.Error);
    else if (Message.t === 'ready') {
      this.PageReady = true;
      // Not only once the server is there: starting to capture takes as long.
      this.ShowSettings();
      if (this.Rate !== null) this.Picture.Send({ t: 'rate', Fps: this.Rate });
      this.ShowOpen();
    } else if (Message.t === 'configured') {
      this.Configured = Message.Configured;
      this.SayConfig(Message.Configured);
    }
  }

  private SayConfig({ Codec, Width, Height, Encoder, Hardware }: CaptureConfigured): void {
    this.Say({
      type: 'config',
      codec: Codec,
      width: Width,
      height: Height,
      screenWidth: this.Options.Screen.Width,
      screenHeight: this.Options.Screen.Height,
      encoder: Encoder,
      hardware: Hardware,
    });
  }

  private SendFrame(Frame: CaptureFrame): void {
    if (Frame.Data.byteLength > MAX_FRAME_BYTES) {
      this.End('failed', 'The compressed picture was too large to send');
      return;
    }
    if (this.FirstPicture) clearTimeout(this.FirstPicture);
    this.FirstPicture = null;
    if (this.Socket.readyState !== WebSocket.OPEN) return;
    this.LastSent = Frame.Seq;
    this.Socket.send(PackFrame(Frame), { binary: true }, (Err) => {
      if (Err || this.Ended) return;
      this.Written = Math.max(this.Written, Frame.Seq);
      this.ShowProgress();
    });
  }

  private SendStats({ Sent, Skipped, EncodeMs }: CaptureStats): void {
    this.Say({ type: 'stats', sent: Sent, skipped: Skipped, encodeMs: EncodeMs });
  }
}
