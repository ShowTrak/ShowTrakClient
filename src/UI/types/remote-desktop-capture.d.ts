// What the Remote Desktop capture host's main process and its hidden page say to
// each other. The page (js/app/remote-desktop-capture.ts) captures and
// compresses; the main process (src/Modules/RemoteDesktop/host) holds the
// connection to the server.

export interface CaptureSettings {
  Width: number;
  Height: number;
  /** WebCodecs name, e.g. `avc1.640028`. */
  Codec: string;
  Fps: number;
  /** The ceiling, in bits per second. */
  Bitrate: number;
  /** Frames that may be on their way to the operator's window at once. */
  MaxUnacknowledged: number;
}

/** What the page has settled on; the server hears it before the frames it is about. */
export interface CaptureConfigured {
  Codec: string;
  Width: number;
  Height: number;
  Encoder: string;
  Hardware: boolean;
}

export interface CaptureFrame {
  /** From 1, one up per frame. */
  Seq: number;
  Key: boolean;
  /** Microseconds since 1970. */
  Timestamp: number;
  Data: Uint8Array;
}

export interface CaptureStats {
  Sent: number;
  Skipped: number;
  EncodeMs: number;
}

/** From the main process to the page. */
export type ToCapturePage =
  /** Start, or carry on with other settings. */
  | { t: 'settings'; Settings: CaptureSettings }
  /** The server is there: frames may come. Said once, before or after the settings. */
  | { t: 'open' }
  /** The last frame drawn, and the last one that has left this machine's queue. */
  | { t: 'progress'; Acknowledged: number; Written: number }
  | { t: 'keyframe' }
  /** No more pictures a second than this for now; null: as the settings say. */
  | { t: 'rate'; Fps: number | null }
  /** Answers to `watch`: the next change is announced, and there it is. */
  | { t: 'watching' }
  | { t: 'changed' }
  | { t: 'stop' };

/** From the page to the main process. */
export type FromCapturePage =
  | { t: 'ready' }
  | { t: 'configured'; Configured: CaptureConfigured }
  | { t: 'frame'; Frame: CaptureFrame }
  | { t: 'stats'; Stats: CaptureStats }
  /** The screen is still: say when that is over (Linux). */
  | { t: 'watch' }
  | { t: 'failed'; Error: string };

/** What the page's preload hands it (src/remote-desktop-preload.ts). */
export interface RemoteDesktopCaptureAPI {
  Send(Message: FromCapturePage): void;
  OnMessage(Callback: (Message: ToCapturePage) => void): void;
}
