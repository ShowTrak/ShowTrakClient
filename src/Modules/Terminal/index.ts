// Live Terminal: lets the adopted ShowTrak Server open an interactive shell on
// this machine (Server 3.38.0+).
//
// The server drives it over the main client connection (MainClient wires the
// events to this module). What this module owns:
//   - the preference that allows it (on unless switched off in the config
//     window; kept in its own small file, like the update channel);
//   - what this machine can offer: nothing on an unencrypted connection,
//     because everything typed - passwords included - crosses that wire;
//   - the session itself. One at a time: opening another ends the first.
//
// A session never outlives the connection it was opened on.
import fs from 'fs';
import os from 'os';
import path from 'path';

import type {
  TerminalAvailability,
  TerminalExitInfo,
  TerminalOpenRequest,
  TerminalOpenResult,
} from '@showtrak/protocol';
import type { TerminalPreferenceState } from '@showtrak/protocol/client';
import { ReadTextFileSync, ReplaceFileSync } from '../Utils/held-files';
import { Manager as AppDataManager } from '../AppData';
import { Manager as BroadcastManager } from '../Broadcast';
import { Config } from '../Config';
import { Manager as Elevation } from '../Elevation';
import { CreateLogger } from '../Logger';
import { ErrorMessage, type Unverified } from '../Utils';
import { GetMachineFacts } from './machine';
import { LoadPty } from './pty-loader';
import { CreateSession, NormalizeSize, type PtyLike, type Session } from './session';
import {
  DescribeShell,
  ListShells,
  ParseRegisteredShells,
  PickShell,
  ShellEnvironmentFor,
  type ShellSpec,
} from './shells';

const Logger = CreateLogger('Terminal');

// The most one input message may carry. A paste larger than this is split by
// the server's UI; anything bigger is not something a keyboard produced.
export const MAX_INPUT_CHARS = 64 * 1024;

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export interface TerminalSink {
  Output(SessionID: string, Data: string): void;
  Exit(SessionID: string, Info: TerminalExitInfo): void;
}

interface ActiveSession {
  ID: string;
  Shell: ShellSpec;
  StartedAt: number;
  Session: Session;
}

let active: ActiveSession | null = null;
// A session the administrator helper is still starting: the helper is an app
// of its own, and takes a moment to come up. Dropped (and what it started,
// ended) if the session is closed or replaced before it has.
let opening: { ID: string } | null = null;
// The shells this app started itself and has not seen the end of, closed
// sessions among them: a shell is given a few seconds to go.
const living = new Set<Session>();

function PreferencePath(): string {
  return path.join(AppDataManager.GetProfileDirectory(), 'Terminal.json');
}

// The account this app runs as, from the password database (POSIX). Empty
// where there is none to ask (Windows, or a user id with no entry).
function Account(): { Home: string | null; User: string | null; Shell: string | null } {
  try {
    const Info = os.userInfo();
    return {
      Home: Info.homedir || null,
      User: Info.username || null,
      Shell: Info.shell || null,
    };
  } catch {
    return { Home: null, User: null, Shell: null };
  }
}

function LoginShell(): string | null {
  return Account().Shell;
}

// The shells the system itself lists as ones a user may have (POSIX).
function RegisteredShells(): string[] {
  if (process.platform === 'win32') return [];
  try {
    return ParseRegisteredShells(fs.readFileSync('/etc/shells', 'utf8'));
  } catch {
    return [];
  }
}

function Exists(File: string): boolean {
  if (fs.existsSync(File)) return true;
  if (process.platform !== 'win32') return false;
  // A program installed from the Store is a launcher that cannot be opened
  // like a file, only started: it is there if it can be looked at.
  try {
    fs.lstatSync(File);
    return true;
  } catch {
    return false;
  }
}

// Whether this app is running as root (POSIX). On Windows the question takes
// asking the system, and is one of the machine's facts.
function IsRoot(): boolean {
  try {
    return typeof process.getuid === 'function' && process.getuid() === 0;
  } catch {
    return false;
  }
}

function Shells(): ShellSpec[] {
  // Something learnt later (a Linux under WSL, running elevated) changes what
  // is on offer.
  const Facts = GetMachineFacts(() => BroadcastManager.emit('TerminalAvailabilityChanged'));
  return ListShells({
    Platform: process.platform,
    Env: process.env,
    LoginShell: LoginShell(),
    Exists,
    Registered: RegisteredShells(),
    Resolve: (File) => fs.realpathSync(File),
    Wsl: Facts.Wsl,
    Elevated: process.platform === 'win32' ? Facts.Elevated : IsRoot(),
    SudoInline: Facts.SudoInline,
    Helper: Elevation.Mode() === 'helper',
  });
}

// Where a shell starts: the home directory, as a terminal window would.
function HomeDirectory(): string {
  for (const Candidate of [() => os.homedir(), () => Account().Home]) {
    try {
      const Home = Candidate();
      if (Home && fs.existsSync(Home)) return Home;
    } catch {
      // Try the next.
    }
  }
  return process.cwd();
}

function NoteSessions(): void {
  BroadcastManager.emit('TerminalSessionsChanged', active ? 1 : 0);
}

// A shell is running, here or in the administrator helper: it becomes the
// session, and the server is told what it got.
function Begin(
  SessionID: string,
  Shell: ShellSpec,
  Process: PtyLike,
  Sink: TerminalSink
): TerminalOpenResult {
  const Entry: ActiveSession = {
    ID: SessionID,
    Shell,
    StartedAt: Date.now(),
    Session: CreateSession(
      Process,
      {
        Output: (Data) => Sink.Output(SessionID, Data),
        Exit: (Info) => {
          if (active === Entry) {
            active = null;
            NoteSessions();
          }
          const Seconds = Math.round((Date.now() - Entry.StartedAt) / 1000);
          Logger.log(
            `Live Terminal session ended after ${Seconds}s` +
              (Info.Reason ? ` (${Info.Reason})` : '')
          );
          Sink.Exit(SessionID, Info);
        },
      },
      { Signals: process.platform !== 'win32' }
    ),
  };
  active = Entry;
  if (!Shell.Helper) {
    for (const Earlier of living) if (!Earlier.IsRunning()) living.delete(Earlier);
    living.add(Entry.Session);
  }
  NoteSessions();
  Logger.log(
    `Live Terminal session opened by the server (${Shell.Label})` +
      (Shell.Elevated ? ', with administrator rights' : '') +
      (Shell.Helper ? ', through the administrator helper' : '')
  );
  return { Ok: true, Shell: DescribeShell(Shell) };
}

export const Manager = {
  /** Whether the server may open a terminal here. On unless switched off. */
  IsAllowed(): boolean {
    try {
      const Raw = JSON.parse(
        ReadTextFileSync(PreferencePath())
      ) as Unverified<TerminalPreferenceState> | null;
      return !(Raw && Raw.Allowed === false);
    } catch {
      return true;
    }
  },

  /** Allow or refuse. Refusing ends the session that is open, if any. */
  SetAllowed(Value: boolean): boolean {
    const Allowed = Value === true;
    const State: TerminalPreferenceState = { Allowed };
    ReplaceFileSync(PreferencePath(), JSON.stringify(State, null, 2));
    Logger.log(`Live Terminal ${Allowed ? 'allowed' : 'switched off'} on this machine`);
    if (!Allowed) Manager.CloseAll('disabled');
    BroadcastManager.emit('TerminalPreferenceChanged', Allowed);
    return Allowed;
  },

  /** Back to allowed (factory reset). */
  ResetPreference(): void {
    try {
      fs.rmSync(PreferencePath(), { force: true });
    } catch (Err) {
      Logger.warn('Failed to reset the Live Terminal preference', Err);
    }
  },

  /** What to tell the server this machine can offer on this connection. */
  Availability(Encrypted: boolean): TerminalAvailability {
    if (!Manager.IsAllowed()) return { Available: false, Reason: 'disabled', Shells: [] };
    if (!Encrypted) return { Available: false, Reason: 'unencrypted', Shells: [] };
    const Offered = Shells();
    if (!LoadPty().Module || Offered.length === 0) {
      return { Available: false, Reason: 'unsupported', Shells: [] };
    }
    return {
      Available: true,
      Reason: null,
      Shells: Offered.map(DescribeShell),
    };
  },

  /**
   * Start a shell. `Encrypted` is the connection the request arrived on: asked
   * again here, so a request is refused on its own merits whatever the server
   * was told earlier.
   *
   * Answers at once, except for a shell the administrator helper starts: that
   * answer is a promise, kept once the helper has the shell running.
   */
  Open(
    Request: TerminalOpenRequest,
    Encrypted: boolean,
    Sink: TerminalSink
  ): TerminalOpenResult | Promise<TerminalOpenResult> {
    const SessionID = Request && typeof Request === 'object' ? Request.SessionID : null;
    if (typeof SessionID !== 'string' || !SESSION_ID.test(SessionID)) {
      return { Ok: false, Error: 'The request did not name a session' };
    }
    const Offer = Manager.Availability(Encrypted);
    if (!Offer.Available) {
      const Why =
        Offer.Reason === 'disabled'
          ? 'Live Terminal is switched off on this client'
          : Offer.Reason === 'unencrypted'
            ? 'Live Terminal needs an encrypted connection'
            : 'Live Terminal is not available on this client';
      return { Ok: false, Error: Why };
    }
    const Pty = LoadPty().Module;
    const Shell = PickShell(Shells(), Request.Shell);
    if (!Pty || !Shell) return { Ok: false, Error: 'That shell is not available on this client' };

    // One at a time: whatever is open, or still being started, makes way.
    Manager.CloseAll('replaced');

    const Size = NormalizeSize(Request.Cols, Request.Rows);
    const Environment = ShellEnvironmentFor(process.platform, process.env, {
      ...Account(),
      Version: Config.Application.Version,
    });
    const Failed = (Err: unknown): TerminalOpenResult => {
      const Message = ErrorMessage(Err, 'The shell did not start');
      Logger.warn(`Live Terminal could not start ${Shell.Label}: ${Message}`);
      return { Ok: false, Error: `Could not start ${Shell.Label}: ${Message}` };
    };

    if (Shell.Helper) {
      // Started by the administrator helper, in the home of the account it
      // runs as. The helper may have to be started first, so the answer comes
      // once the shell is known to be running.
      const Mine = { ID: SessionID };
      opening = Mine;
      const Process = Elevation.SpawnPty({
        File: Shell.Helper === 'login' ? null : Shell.File,
        Args: Shell.Helper === 'login' ? [] : Shell.Args,
        Cwd: null,
        Env: Environment,
        Cols: Size.Cols,
        Rows: Size.Rows,
      });
      return Process.Started.then(
        (): TerminalOpenResult => {
          if (opening !== Mine) {
            // Closed, or replaced, while it was starting.
            try {
              Process.kill();
            } catch {
              // Already gone.
            }
            return { Ok: false, Error: 'The session was closed before it started' };
          }
          opening = null;
          return Begin(SessionID, Shell, Process, Sink);
        },
        (Err: unknown): TerminalOpenResult => {
          if (opening === Mine) opening = null;
          return Failed(Err);
        }
      );
    }

    try {
      const Process = Pty.spawn(Shell.File, Shell.Args, {
        name: 'xterm-256color',
        cols: Size.Cols,
        rows: Size.Rows,
        cwd: HomeDirectory(),
        env: Environment,
      });
      return Begin(SessionID, Shell, Process, Sink);
    } catch (Err) {
      return Failed(Err);
    }
  },

  Input(SessionID: unknown, Data: unknown): void {
    if (!active || active.ID !== SessionID) return;
    if (typeof Data !== 'string' || Data.length === 0 || Data.length > MAX_INPUT_CHARS) return;
    active.Session.Write(Data);
  },

  Resize(SessionID: unknown, Cols: unknown, Rows: unknown): void {
    if (!active || active.ID !== SessionID) return;
    const Size = NormalizeSize(Cols, Rows);
    active.Session.Resize(Size.Cols, Size.Rows);
  },

  Ack(SessionID: unknown, Chars: unknown): void {
    if (!active || active.ID !== SessionID) return;
    active.Session.Ack(Number(Chars));
  },

  Close(SessionID: unknown, Reason = 'closed'): void {
    if (opening && opening.ID === SessionID) opening = null;
    if (!active || active.ID !== SessionID) return;
    active.Session.Close(Reason);
  },

  /** End whatever is open: the connection dropped, or the feature was switched off. */
  CloseAll(Reason: string): void {
    opening = null;
    if (!active) return;
    const Entry = active;
    // Forgotten at once, so a new session can start while this one winds down.
    active = null;
    NoteSessions();
    Entry.Session.Close(Reason);
  },

  /**
   * The app is quitting, or being replaced by its update: end every shell now.
   * True when there were any, and the app must then end outright (see main.ts).
   */
  EndForQuit(): boolean {
    const HadShells = Manager.HasLivingShells();
    Manager.CloseAll('client-disconnected');
    for (const Session of living) Session.Kill('client-disconnected');
    return HadShells;
  },

  /** Whether a shell started by this app has not ended. */
  HasLivingShells(): boolean {
    return [...living].some((Session) => Session.IsRunning());
  },

  ActiveCount(): number {
    return active ? 1 : 0;
  },
};
