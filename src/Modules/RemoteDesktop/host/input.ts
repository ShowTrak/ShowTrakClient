// Control, in the capture host: whether this session has it, and the native
// program that replays the mouse and keyboard while it does.
//
// The program is started when control is taken and ended when it is let go, so a
// session that only watches never has one. Input that arrives without control is
// dropped here, before anything that could act on it: it is this client's own
// preference that decides, whatever the server sends.
import type { spawn as SpawnFunction } from 'child_process';

import type { RemoteDesktopControlBlock, RemoteDesktopInputEvent } from '@showtrak/protocol';
import { EncodeLine, type Bounds, type ToInput } from '../wire';

const MAX_EVENTS = 256;
const MAX_TEXT_CHARS = 64 * 1024;
const CODE = /^[A-Za-z0-9]{1,32}$/;

const IsNumber = (Value: unknown): Value is number =>
  typeof Value === 'number' && Number.isFinite(Value);
const Fraction = (Value: number): number => Math.min(1, Math.max(0, Value));
const Notches = (Value: number): number => Math.min(100, Math.max(-100, Value));

/** One event as it may be replayed, or null when it is not one. */
export function CleanEvent(Raw: unknown): RemoteDesktopInputEvent | null {
  if (!Raw || typeof Raw !== 'object') return null;
  const Event = Raw as Record<string, unknown>;
  const { x, y } = Event;
  switch (Event.t) {
    case 'm':
      if (!IsNumber(x) || !IsNumber(y)) return null;
      return { t: 'm', x: Fraction(x), y: Fraction(y) };
    case 'b': {
      const Button = Event.b;
      if (!IsNumber(x) || !IsNumber(y) || !IsNumber(Button)) return null;
      if (!Number.isInteger(Button) || Button < 0 || Button > 4) return null;
      return { t: 'b', b: Button, d: Event.d === true, x: Fraction(x), y: Fraction(y) };
    }
    case 'w':
      if (!IsNumber(Event.dx) || !IsNumber(Event.dy)) return null;
      return { t: 'w', dx: Notches(Event.dx), dy: Notches(Event.dy) };
    case 'k':
      if (typeof Event.c !== 'string' || !CODE.test(Event.c)) return null;
      return { t: 'k', c: Event.c, d: Event.d === true };
    case 'x':
      if (typeof Event.s !== 'string' || !Event.s || Event.s.length > MAX_TEXT_CHARS) return null;
      return { t: 'x', s: Event.s };
    default:
      return null;
  }
}

/** The part of a child process this uses. */
interface InputProcess {
  stdin: {
    write(Text: string): unknown;
    end(): void;
    on(Event: 'error', Listener: () => void): unknown;
    destroyed: boolean;
  } | null;
  pid?: number | undefined;
  kill(Signal?: NodeJS.Signals): boolean;
  once(Event: 'spawn' | 'error' | 'close', Listener: (...Args: unknown[]) => void): unknown;
}

export interface ControlOptions {
  Bounds: Bounds;
  /** Whether this client's preference allows control. */
  Allowed: boolean;
  /** Looked for when control is taken: the program, or null when it is not there. */
  FindProgram: () => string | null;
  /** macOS: whether Accessibility has been allowed. Only reads. */
  MayControl: () => boolean;
  Spawn: typeof SpawnFunction;
  /** Whether input is replayed now has changed, or was asked about. */
  Tell: (On: boolean, Reason: RemoteDesktopControlBlock | null) => void;
  Log: (Message: string) => void;
}

export interface Control {
  /** The server asks for control, or lets go of it. */
  Set(On: boolean): void;
  /** This client's preference changed. */
  Allow(On: boolean): void;
  Input(Events: unknown): void;
  /** The session is over: let go of everything. Settles once the program is gone. */
  End(): Promise<void>;
}

const END_LIMIT_MS = 500;

export function CreateControl(Options: ControlOptions): Control {
  let Allowed = Options.Allowed;
  let Child: InputProcess | null = null;
  let Running = false;

  const Say = (Message: ToInput): void => {
    if (Child?.stdin && !Child.stdin.destroyed) Child.stdin.write(EncodeLine(Message));
  };

  // It lets go of every key and button at `release`, and again as its input ends.
  // Settles once every program that was let go of has ended.
  let AllGone = Promise.resolve();
  const LetGo = (): Promise<void> => {
    if (!Child) return AllGone;
    const Leaving = Child;
    Say({ t: 'release' });
    Leaving.stdin?.end();
    Child = null;
    Running = false;
    const Gone = new Promise<void>((Resolve) => {
      const Limit = setTimeout(() => {
        Leaving.kill('SIGKILL');
        Resolve();
      }, END_LIMIT_MS);
      Leaving.once('close', () => {
        clearTimeout(Limit);
        Resolve();
      });
    });
    AllGone = AllGone.then(() => Gone);
    return AllGone;
  };

  const Refusal = (): RemoteDesktopControlBlock | null => {
    if (!Allowed) return 'view-only';
    if (!Options.MayControl()) return 'permission';
    return Options.FindProgram() ? null : 'unsupported';
  };

  const Take = (): void => {
    const Program = Options.FindProgram();
    if (!Program) return;
    const Mine = Options.Spawn(Program, ['input'], {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    });
    Child = Mine;
    Mine.stdin?.on('error', () => {});
    Mine.stderr?.on('data', (Chunk: Buffer) => {
      for (const Line of Chunk.toString('utf8').split('\n')) {
        if (Line.trim()) Options.Log(`input: ${Line.trim().slice(0, 300)}`);
      }
    });
    const Lost = (Why: string): void => {
      if (Child !== Mine) return;
      Options.Log(`Control was lost: the program that replays input ${Why}`);
      Child = null;
      Running = false;
      // On macOS it refuses to go on without Accessibility, which can be taken away
      // at any time: then that is what is missing.
      Options.Tell(false, Refusal() ?? 'unsupported');
    };
    Mine.once('error', (Err: Error) => Lost(`did not start (${Err.message})`));
    Mine.once('close', (Code: number | null) => Lost(`stopped (exit code ${Code})`));
    Mine.once('spawn', () => {
      if (Child !== Mine) return;
      Running = true;
      Options.Tell(true, null);
    });
    Say({ t: 'init', bounds: Options.Bounds });
  };

  return {
    Set(On) {
      if (!On) {
        void LetGo();
        Options.Tell(false, null);
        return;
      }
      if (Child) {
        // Still starting: answered once it has.
        if (Running) Options.Tell(true, null);
        return;
      }
      const Reason = Refusal();
      if (Reason) Options.Tell(false, Reason);
      else Take();
    },
    Allow(On) {
      if (Allowed === On) return;
      Allowed = On;
      if (On || !Child) return;
      void LetGo();
      Options.Tell(false, 'view-only');
    },
    Input(Events) {
      if (!Allowed || !Running || !Array.isArray(Events)) return;
      const Clean = Events.slice(0, MAX_EVENTS)
        .map(CleanEvent)
        .filter((Event) => Event !== null);
      if (Clean.length) Say({ t: 'input', events: Clean });
    },
    End: LetGo,
  };
}
