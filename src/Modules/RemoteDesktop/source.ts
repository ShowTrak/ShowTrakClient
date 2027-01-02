// The source of a session's pictures, as the client sees it: a process of its
// own that is told what to show, connects to the server by itself, and is gone
// when the session is. Which program that is differs per system (see
// CommandFor); how it is spoken to does not (./wire).
//
// Loaded when the first session opens, never at startup.
import { spawn, type ChildProcess } from 'child_process';
import path from 'path';

import { LowerChildPriority } from '../Utils/process-priority';
import { HOST_FLAG } from './launch';
import { CreateLineReader, EncodeLine, LOG_PREFIX, type StartMessage, type ToSource } from './wire';

export interface SourceCommand {
  File: string;
  Args: string[];
  /**
   * What to run when it was cut off: keys and buttons it held down for the server
   * would stay down. (The capture host's input helper lets go by itself.)
   */
  AfterCrash?: string[];
}

export interface CommandOptions {
  Platform: NodeJS.Platform;
  /** The native program, or null when it is not there. */
  Program: string | null;
  /** Windows: have the desktop service run the session. */
  UseService: boolean;
  /** The program this app is running as, and its folder when run from source. */
  ExecPath: string;
  AppPath: string | null;
  /** Whether this app was itself started without Chromium's sandbox. */
  NoSandbox: boolean;
}

/** What to start for a session on this system. */
export function CommandFor(Options: CommandOptions): SourceCommand | null {
  // On Linux the program only replays input.
  if (Options.Platform !== 'linux' && Options.Program) {
    return {
      File: Options.Program,
      Args: ['session', ...(Options.UseService ? ['--service'] : [])],
      AfterCrash: ['release'],
    };
  }
  if (Options.Platform === 'win32') return null;
  return {
    File: Options.ExecPath,
    Args: [
      // A machine this app only starts on without the sandbox is no different
      // for a second copy of it.
      ...(Options.NoSandbox ? ['--no-sandbox'] : []),
      ...(Options.AppPath ? [Options.AppPath] : []),
      HOST_FLAG,
    ],
  };
}

/** How it ended: a `RemoteDesktopExitInfo`, as far as the source itself knows. */
export interface SourceEnd {
  Reason: string;
  Error: string | null;
}

export interface Source {
  AllowControl(On: boolean): void;
  /** End it: it is told why, and has a moment to say so to the server. */
  Stop(Reason: string): void;
}

export interface SourceOptions {
  Command: SourceCommand;
  Start: StartMessage;
  /** Called once, when the process has gone or was never started. */
  OnEnded: (End: SourceEnd) => void;
  /** Bytes its connection has carried since this was last called. */
  OnTraffic?: (Traffic: { Received: number; Sent: number }) => void;
  Log: (Message: string) => void;
  /** How long it has to end by itself once told to. */
  StopLimitMs?: number;
  /** Tests start something else. */
  Spawn?: typeof spawn;
}

const REASON = /^[a-z][a-z-]{0,40}$/;
const MAX_ERROR_CHARS = 300;
/** What Windows ends every program with when somebody signs out or it shuts down. */
const SIGNED_OUT = 0x40010004;

function ReadEnd(Message: { reason?: unknown; error?: unknown }): SourceEnd {
  const { reason, error } = Message;
  return {
    Reason: typeof reason === 'string' && REASON.test(reason) ? reason : 'failed',
    Error: typeof error === 'string' && error ? error.slice(0, MAX_ERROR_CHARS) : null,
  };
}

/** Turns the running totals a source reports into what is new since the last ones. */
function CountTraffic(OnTraffic: NonNullable<SourceOptions['OnTraffic']>) {
  let Received = 0;
  let Sent = 0;
  return (Message: { received?: unknown; sent?: unknown }): void => {
    const { received, sent } = Message;
    if (!Number.isSafeInteger(received) || !Number.isSafeInteger(sent)) return;
    const In = Math.max(Received, received as number);
    const Out = Math.max(Sent, sent as number);
    OnTraffic({ Received: In - Received, Sent: Out - Sent });
    Received = In;
    Sent = Out;
  };
}

/** Pass what the process says about itself on to the log, a line at a time. */
function ForwardLog(Child: ChildProcess, Log: (Message: string) => void, OwnWordsOnly: boolean) {
  let Pending = '';
  Child.stderr?.on('data', (Chunk: Buffer) => {
    Pending += Chunk.toString('utf8');
    const Lines = Pending.split('\n');
    Pending = (Lines.pop() ?? '').slice(-2000);
    for (const Line of Lines) {
      const Text = Line.trim();
      if (!Text) continue;
      if (Text.startsWith(LOG_PREFIX)) Log(Text.slice(LOG_PREFIX.length));
      else if (!OwnWordsOnly) Log(Text);
    }
  });
}

export function StartSource(Options: SourceOptions): Source {
  const { Command, OnEnded, Log } = Options;
  let Ended = false;
  let Said: SourceEnd | null = null;
  let StopTimer: NodeJS.Timeout | null = null;

  const Finish = (End: SourceEnd): void => {
    if (Ended) return;
    Ended = true;
    if (StopTimer) clearTimeout(StopTimer);
    OnEnded(End);
  };

  const Child = (Options.Spawn ?? spawn)(Command.File, Command.Args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    // Never the folder of whatever started the client, which could then not be
    // removed for as long as a session is open.
    cwd: path.dirname(Command.File),
  });
  // The show goes first. What it starts itself takes the same priority.
  LowerChildPriority(Child);

  Child.on('error', (Err) =>
    Finish({ Reason: 'failed', Error: `It did not start: ${Err.message}` })
  );
  Child.on('close', (Code, Signal) => {
    if (!Said && Code === SIGNED_OUT) {
      // Nothing is held down any more, and nothing new can be started.
      Finish({ Reason: 'failed', Error: 'Windows signed the user out, or is shutting down.' });
      return;
    }
    if (!Said && Command.AfterCrash) {
      const Cleanup = (Options.Spawn ?? spawn)(Command.File, Command.AfterCrash, {
        stdio: 'ignore',
        windowsHide: true,
        cwd: path.dirname(Command.File),
      });
      Cleanup.on('error', () => {});
    }
    Finish(
      Said ?? {
        Reason: 'failed',
        Error: `The program that shows the screen stopped (${Signal ?? `exit code ${Code}`})`,
      }
    );
  });
  // It can be gone before what was last said to it has arrived.
  Child.stdin?.on('error', () => {});
  const Count = CountTraffic(Options.OnTraffic ?? (() => {}));
  Child.stdout?.on(
    'data',
    CreateLineReader((Message) => {
      if (Message.t === 'traffic') Count(Message as { received?: unknown; sent?: unknown });
      if (Message.t !== 'exit') return;
      Said = ReadEnd(Message as { reason?: unknown; error?: unknown });
    })
  );
  ForwardLog(Child, Log, Command.Args.includes(HOST_FLAG));

  const Say = (Message: ToSource): void => {
    if (Ended || !Child.stdin || Child.stdin.destroyed || Child.stdin.writableEnded) return;
    Child.stdin.write(EncodeLine(Message));
  };
  Say(Options.Start);

  return {
    AllowControl: (On) => Say({ t: 'allow-control', on: On }),
    Stop(Reason) {
      if (Ended || StopTimer) return;
      Say({ t: 'stop', reason: Reason });
      // It ends when its input does, whatever it made of the message.
      Child.stdin?.end();
      StopTimer = setTimeout(() => {
        Child.kill('SIGKILL');
      }, Options.StopLimitMs ?? 3000);
      if (typeof StopTimer.unref === 'function') StopTimer.unref();
    },
  };
}
