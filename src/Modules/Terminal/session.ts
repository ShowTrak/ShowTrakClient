// One Live Terminal session: a shell on a pseudo-terminal, with its output
// batched for the wire and held back when the far end cannot keep up.
//
// Knows nothing about node-pty or the socket: it is handed something that
// behaves like a pty and somewhere to send output, so the batching, the flow
// control and the way a session ends can all be tested on their own.
import type { TerminalExitInfo } from '@showtrak/protocol';

/** The part of a node-pty terminal a session uses. */
export interface PtyLike {
  onData(Listener: (Data: string) => void): unknown;
  onExit(Listener: (Event: { exitCode: number; signal?: number }) => void): unknown;
  write(Data: string): void;
  resize(Cols: number, Rows: number): void;
  pause(): void;
  resume(): void;
  kill(Signal?: string): void;
  /** The shell's process id, where this app started it itself. */
  readonly pid?: number | null;
}

export interface SessionSink {
  Output(Data: string): void;
  Exit(Info: TerminalExitInfo): void;
}

export interface SessionOptions {
  /** False on Windows, where a pty takes no signals. */
  Signals?: boolean;
  FlushMs?: number;
  MaxChunkChars?: number;
  HighWaterChars?: number;
  LowWaterChars?: number;
  KillGraceMs?: number;
}

export interface Session {
  Write(Data: string): void;
  Resize(Cols: number, Rows: number): void;
  /** The far end has drawn this much more output. */
  Ack(Chars: number): void;
  /** End the session. `Reason` is reported with the exit. */
  Close(Reason: string): void;
  /** End the shell there and then, asked to go already or not (this app is quitting). */
  Kill(Reason: string): void;
  /** False once the shell has gone, which can be later than the session's end. */
  IsRunning(): boolean;
  IsOpen(): boolean;
}

// Output is gathered for one frame before it is sent, so a busy shell becomes
// tens of messages a second, not thousands.
const FLUSH_MS = 16;
// The most one message carries. Also the server's limit per message.
export const MAX_CHUNK_CHARS = 32 * 1024;
// How much output may be on its way (sent, not yet drawn) before the shell is
// held, and how far that must fall before it runs again. Without this, `yes`
// or a large `cat` fills every buffer between here and the operator's screen.
const HIGH_WATER_CHARS = 512 * 1024;
const LOW_WATER_CHARS = 128 * 1024;
// How long a shell gets to go after being asked, before it is killed outright.
const KILL_GRACE_MS = 3000;

export const MAX_COLS = 500;
export const MAX_ROWS = 300;

// Asked of the system: node-pty reports an end a moment after it happens, and not
// at all to an app that is itself on its way out.
function HasGone(Pid: number | null | undefined): boolean {
  if (typeof Pid !== 'number' || Pid <= 0) return false;
  try {
    process.kill(Pid, 0);
    return false;
  } catch (Err) {
    // Refused (somebody else's process) means it is there.
    return (Err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function Clamp(Value: unknown, Min: number, Max: number, Fallback: number): number {
  const Parsed = Math.floor(Number(Value));
  if (!Number.isFinite(Parsed)) return Fallback;
  return Math.min(Max, Math.max(Min, Parsed));
}

export function NormalizeSize(Cols: unknown, Rows: unknown): { Cols: number; Rows: number } {
  return { Cols: Clamp(Cols, 2, MAX_COLS, 80), Rows: Clamp(Rows, 1, MAX_ROWS, 24) };
}

export function CreateSession(
  Pty: PtyLike,
  Sink: SessionSink,
  Options: SessionOptions = {}
): Session {
  const FlushMs = Options.FlushMs ?? FLUSH_MS;
  const MaxChunk = Options.MaxChunkChars ?? MAX_CHUNK_CHARS;
  const HighWater = Options.HighWaterChars ?? HIGH_WATER_CHARS;
  const LowWater = Options.LowWaterChars ?? LOW_WATER_CHARS;
  const KillGraceMs = Options.KillGraceMs ?? KILL_GRACE_MS;
  const Signals = Options.Signals !== false;

  let Open = true;
  let Running = true;
  let Pending = '';
  let FlushTimer: NodeJS.Timeout | null = null;
  let KillTimer: NodeJS.Timeout | null = null;
  // Sent and not yet acknowledged as drawn.
  let InFlight = 0;
  let Held = false;
  let CloseReason: string | null = null;

  const Quietly = (Step: () => void): void => {
    try {
      Step();
    } catch {
      // A pty that has already gone throws on everything; there is nothing to do.
    }
  };

  const Flush = (): void => {
    if (FlushTimer) {
      clearTimeout(FlushTimer);
      FlushTimer = null;
    }
    while (Pending.length > 0) {
      const Chunk = Pending.slice(0, MaxChunk);
      Pending = Pending.slice(Chunk.length);
      InFlight += Chunk.length;
      Sink.Output(Chunk);
    }
    if (Open && !Held && InFlight > HighWater) {
      Held = true;
      Quietly(() => Pty.pause());
    }
  };

  const Finish = (Info: TerminalExitInfo): void => {
    if (!Open) return;
    Flush();
    Open = false;
    if (KillTimer) {
      clearTimeout(KillTimer);
      KillTimer = null;
    }
    Sink.Exit(Info);
  };

  Pty.onData((Data) => {
    // Once closing, nobody is watching: what the shell says on its way out is dropped.
    if (!Open || CloseReason !== null) return;
    if (typeof Data !== 'string' || Data.length === 0) return;
    Pending += Data;
    if (Pending.length >= MaxChunk) {
      Flush();
      return;
    }
    if (!FlushTimer) FlushTimer = setTimeout(Flush, FlushMs);
  });

  Pty.onExit((Event) => {
    Running = false;
    Finish({
      ExitCode: CloseReason === null && Number.isInteger(Event.exitCode) ? Event.exitCode : null,
      Signal: CloseReason === null && Event.signal ? Event.signal : null,
      Reason: CloseReason,
    });
  });

  return {
    Write(Data: string): void {
      if (!Open || CloseReason !== null) return;
      Quietly(() => Pty.write(Data));
    },

    Resize(Cols: number, Rows: number): void {
      if (!Open || CloseReason !== null) return;
      const Size = NormalizeSize(Cols, Rows);
      Quietly(() => Pty.resize(Size.Cols, Size.Rows));
    },

    Ack(Chars: number): void {
      if (!Open) return;
      const Drawn = Math.floor(Number(Chars));
      if (!Number.isFinite(Drawn) || Drawn <= 0) return;
      InFlight = Math.max(0, InFlight - Drawn);
      if (Held && InFlight <= LowWater) {
        Held = false;
        Quietly(() => Pty.resume());
      }
    },

    Close(Reason: string): void {
      if (!Open || CloseReason !== null) return;
      CloseReason = Reason;
      // Nothing more is wanted from it; let it run to its end unheld.
      Pending = '';
      if (Held) {
        Held = false;
        Quietly(() => Pty.resume());
      }
      Quietly(() => Pty.kill());
      // A shell that ignores the hang-up is killed, and the session is over
      // for the server whether or not the process ever reports its exit.
      KillTimer = setTimeout(() => {
        KillTimer = null;
        if (Signals) Quietly(() => Pty.kill('SIGKILL'));
        Finish({ ExitCode: null, Signal: null, Reason });
      }, KillGraceMs);
      if (typeof KillTimer.unref === 'function') KillTimer.unref();
    },

    Kill(Reason: string): void {
      if (!Running) return;
      if (CloseReason === null) CloseReason = Reason;
      Pending = '';
      Quietly(() => (Signals ? Pty.kill('SIGKILL') : Pty.kill()));
      Finish({ ExitCode: null, Signal: null, Reason: CloseReason });
    },

    IsRunning(): boolean {
      return Running && !HasGone(Pty.pid);
    },

    IsOpen(): boolean {
      return Open;
    },
  };
}
