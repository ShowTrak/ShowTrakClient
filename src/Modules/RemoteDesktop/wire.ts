// What the client says to whatever makes the pictures of a Remote Desktop
// session, and hears back: one JSON object per line, on standard input and
// output. The native program (`showtrak-desktop session`, Windows and macOS) and
// the capture host (./host, Linux) are spoken to in the same words; they
// are set out in docs/remote-desktop.md of ShowTrak-Protocol.
//
// Nothing here knows about processes, so it can be tested on its own.
import { StringDecoder } from 'string_decoder';

import type { RemoteDesktopInputEvent, RemoteDesktopPreset } from '@showtrak/protocol';

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The first line: everything a session needs. It carries the token, so it is never logged. */
export interface StartMessage {
  t: 'start';
  /** `wss://...` of the server's stream connection. */
  url: string;
  token: string;
  /** The pinned certificate, PEM. Nothing else is accepted. */
  certificate: string;
  /** The monitor, in the system's own input coordinates (Windows: physical pixels). */
  bounds: Bounds;
  preset: RemoteDesktopPreset;
  /** Whether this client's preference lets the server take control. */
  allowControl: boolean;
  /** For the capture host only: Electron's id of the monitor. */
  display?: string;
}

/** From the client to the source of the pictures. */
export type ToSource =
  | StartMessage
  | { t: 'allow-control'; on: boolean }
  /** `reason`: a `RemoteDesktopExitInfo.Reason`, for the server to hear. */
  | { t: 'stop'; reason?: string };

/** From the source of the pictures to the client. */
export type FromSource =
  | { t: 'connected' }
  /** What its connection has carried so far, in bytes. Once a second while that grows. */
  | { t: 'traffic'; received: number; sent: number }
  | { t: 'exit'; reason?: unknown; error?: unknown };

/** From the capture host to the native program that says when the screen changes. */
export type ToWatch = { t: 'watch'; bounds: Bounds };

/** From the client to the native program that takes small pictures. */
export interface ToStills {
  t: 'still';
  id: number;
  bounds: Bounds;
  width: number;
  height: number;
  quality: number;
  /** The `tag` of the picture that is already there: that one is not sent again. */
  since: string | null;
}

/** From the capture host to the native program that replays input. */
export type ToInput =
  | { t: 'init'; bounds: Bounds }
  | { t: 'input'; events: RemoteDesktopInputEvent[] }
  | { t: 'release' };

// The longest real line is a start message, a certificate among it.
const MAX_LINE_CHARS = 1024 * 1024;

export function EncodeLine(Message: ToSource | FromSource | ToInput | ToWatch | ToStills): string {
  return `${JSON.stringify(Message)}\n`;
}

/**
 * Turns the bytes of a pipe back into messages. A line that is not one is left
 * out: Chromium can have something to say on standard output as well.
 */
export function CreateLineReader(
  OnMessage: (Message: { t: string }) => void,
  MaxLineChars = MAX_LINE_CHARS
): (Chunk: Buffer) => void {
  const Decoder = new StringDecoder('utf8');
  let Pending = '';
  return (Chunk) => {
    Pending += Decoder.write(Chunk);
    for (let End = Pending.indexOf('\n'); End !== -1; End = Pending.indexOf('\n')) {
      const Line = Pending.slice(0, End).trim();
      Pending = Pending.slice(End + 1);
      if (!Line.startsWith('{')) continue;
      let Parsed: unknown;
      try {
        Parsed = JSON.parse(Line);
      } catch {
        continue;
      }
      if (Parsed && typeof (Parsed as { t?: unknown }).t === 'string') {
        OnMessage(Parsed as { t: string });
      }
    }
    if (Pending.length > MaxLineChars) Pending = '';
  };
}

/** On standard error, what the capture host itself says for the log; the rest is Chromium's. */
export const LOG_PREFIX = '[RemoteDesktop] ';
