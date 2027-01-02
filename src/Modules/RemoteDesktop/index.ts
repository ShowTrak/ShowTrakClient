// Remote Desktop: lets the adopted ShowTrak Server see one monitor of this
// machine, and control it when its owner allows that (Server 3.38.1+).
//
// The server drives it over the main client connection (MainClient wires the
// events to this module). What this module owns:
//   - the preference (RemoteDesktop.json): control, view only, or off;
//   - turning it on, which on macOS and Windows takes an approval at the machine
//     (the guided setup in the config window; ./setup, ./setup-note, ./service);
//   - what this machine can offer, and why not: nothing on an unencrypted
//     connection, because the screen and everything typed cross that wire;
//   - the session. One at a time: opening another ends the first. Its pictures
//     come from a process of its own (./source), which connects to the server by
//     itself and is gone when the session is;
//   - stills, the small pictures a wall of screens is made of (./still-program,
//     and ./still where that cannot take them).
//
// Loaded when the client starts, so it is kept light: the preference is one small
// file, and everything a session or a still needs is loaded when the first one is
// asked for. Switched off, or on and not in use, there is no process, no window,
// no timer and no call to the capture system. test/remote-desktop-idle.test.js
// holds it to that.
//
// Nothing about any of this is shown on this machine's screen, which may be in
// front of an audience: only the tray menu says so.
import fs from 'fs';
import path from 'path';

import type {
  RemoteDesktopAvailability,
  RemoteDesktopExitInfo,
  RemoteDesktopMode,
  RemoteDesktopOpenRequest,
  RemoteDesktopOpenResult,
  RemoteDesktopStillRequest,
  RemoteDesktopStillResult,
} from '@showtrak/protocol';
import type {
  RemoteDesktopPermission,
  RemoteDesktopPreferenceState,
  RemoteDesktopSetup,
  RemoteDesktopStatus,
} from '@showtrak/protocol/client';
import { Manager as AppDataManager } from '../AppData';
import { Manager as BroadcastManager } from '../Broadcast';
import { FindDisplay, SessionIDOf } from '../DisplayMonitor/screen-number';
import { CreateLogger } from '../Logger';
import { Manager as NetworkUsage } from '../NetworkUsage';
import { Manager as ServerTrust } from '../ServerTrust';
import { ErrorMessage, type Unverified } from '../Utils';
import { ReadTextFileSync, ReplaceFileSync } from '../Utils/held-files';
import {
  DecideAvailability,
  DefaultMode,
  DescribeStatus,
  IsSupported,
  MissingFor,
  RefusalFor,
} from './availability';
import { InputBounds, ListDisplays, ReadMachine, WatchDisplays } from './machine';
import { RemoveNote, TakeNote, WriteNote } from './setup-note';
import type { Source, SourceEnd } from './source';
import type { StillProgram } from './still-program';
import type { StartMessage } from './wire';

const Logger = CreateLogger('RemoteDesktop');

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TOKEN = /^[0-9a-f]{64}$/i;
const PRESETS = ['sharp', 'balanced', 'low', 'minimal'] as const;
const MODES = ['control', 'view', 'off'] as const;
export const STREAM_PATH = '/remote-desktop/stream';

/** The connection a request arrived on: where the pictures are to go. */
export interface Endpoint {
  Address: string;
  Port: number;
  /** The certificate that connection is held to, or null when it is not encrypted. */
  Certificate: string | null;
}

export interface RemoteDesktopSink {
  Exit(SessionID: string, Info: RemoteDesktopExitInfo): void;
}

interface ActiveSession {
  ID: string;
  StartedAt: number;
  Source: Source;
  Sink: RemoteDesktopSink;
  Unwatch: () => void;
  /** Whether the monitor is still there, as the source can go on showing it. */
  IsInPlace: () => boolean;
}

let active: ActiveSession | null = null;
let serviceBusy = false;
// The guided setup that was under way when this app was restarted for it.
let resume: RemoteDesktopSetup | null = null;
// What was last said about this machine: said again only when it differs.
let lastSaid: string | null = null;
let still:
  ((Work: () => Promise<RemoteDesktopStillResult>) => Promise<RemoteDesktopStillResult>) | null =
  null;
// What takes them, while they are asked for.
let stillProgram: StillProgram | null = null;

function PreferencePath(): string {
  return path.join(AppDataManager.GetProfileDirectory(), 'RemoteDesktop.json');
}

/** Beside the preference: where the guided setup was, see ./setup-note. */
function NotePath(): string {
  return path.join(AppDataManager.GetProfileDirectory(), 'RemoteDesktopSetup.json');
}

/** The guided setup's own work on this machine. macOS only, and loaded on first use. */
function MacSetup(): typeof import('./setup') {
  if (ReadMachine().Platform !== 'darwin') throw new Error('Only macOS has these permissions.');
  return require('./setup') as typeof import('./setup');
}

function IsMode(Value: unknown): Value is RemoteDesktopMode {
  return (MODES as readonly unknown[]).includes(Value);
}

function NoteSessions(): void {
  BroadcastManager.emit('RemoteDesktopSessionsChanged', active ? 1 : 0);
}

/** Tell the server and the config window, if how things stand has changed. */
function NoteChanged(Always = false): void {
  const Now = JSON.stringify(Manager.Status());
  if (!Always && Now === lastSaid) return;
  lastSaid = Now;
  BroadcastManager.emit('RemoteDesktopChanged');
}

function StreamUrl(To: Endpoint): string {
  const Host = To.Address.includes(':') ? `[${To.Address.replace(/^\[|\]$/g, '')}]` : To.Address;
  return `wss://${Host}:${To.Port}${STREAM_PATH}`;
}

/** The session is over: forgotten first, so that another can open meanwhile. */
function Finish(Entry: ActiveSession, Info: RemoteDesktopExitInfo): void {
  if (active !== Entry) return;
  active = null;
  Entry.Unwatch();
  NoteSessions();
  const Seconds = Math.round((Date.now() - Entry.StartedAt) / 1000);
  Logger.log(
    `Remote Desktop session ended after ${Seconds}s (${Info.Reason})` +
      (Info.Error ? `: ${Info.Error}` : '')
  );
  Entry.Sink.Exit(Entry.ID, Info);
}

/** End a session from this side. */
function End(Entry: ActiveSession, Reason: string): void {
  Entry.Source.Stop(Reason);
  Finish(Entry, { Reason, Error: null });
}

/** Start what makes the pictures. Throws when there is nothing to start. */
function Launch(Start: StartMessage, OnEnded: (End: SourceEnd) => void): Source {
  // Loaded here, on first use: see the top of this file.
  const { CommandFor, StartSource } = require('./source') as typeof import('./source');
  const { FindProgram } = require('./program') as typeof import('./program');
  const { ServiceIsUsable } = require('./service-record') as typeof import('./service-record');
  const { SourceFolder } =
    require('../Utils/source-folder') as typeof import('../Utils/source-folder');

  const Command = CommandFor({
    Platform: process.platform,
    Program: FindProgram(),
    // It goes on without the service by itself when that does not answer.
    UseService: process.platform === 'win32' && ServiceIsUsable(Start.certificate),
    ExecPath: process.execPath,
    AppPath: SourceFolder(),
    NoSandbox: process.argv.includes('--no-sandbox'),
  });
  if (!Command) throw new Error('The program that shows the screen is missing');
  return StartSource({
    Command,
    Start,
    OnEnded,
    // Its connection is its own: the config window's Network tab would not see it.
    OnTraffic: (Traffic) => NetworkUsage.Add(Traffic),
    Log: (Message) => Logger.log(Message),
  });
}

/** One small picture of this monitor, by the native program where that can take it. */
async function TakePicture(
  Asked: Unverified<RemoteDesktopStillRequest>,
  Shown: ReturnType<typeof ListDisplays>[number]
): Promise<RemoteDesktopStillResult> {
  const { ReadSize, TakeStill } = require('./still') as typeof import('./still');
  stillProgram ??= (
    require('./still-program') as typeof import('./still-program')
  ).CreateStillProgram({
    FindProgram: (require('./program') as typeof import('./program')).FindProgram,
    Spawn: (require('child_process') as typeof import('child_process')).spawn,
    Log: (Message) => Logger.log(Message),
  });
  const Taken = await stillProgram.Take({
    ...ReadSize(Asked),
    Bounds: InputBounds(Shown),
    Since: typeof Asked.Since === 'string' ? Asked.Since : null,
  });
  if (Taken) return { Ok: true, ...Taken };
  // Switched off while it was being taken.
  if (Manager.GetMode() === 'off') return { Ok: false, Error: RefusalFor('disabled') };
  const { desktopCapturer } = require('electron') as typeof import('electron');
  return TakeStill(Asked, SessionIDOf(Shown), (Options) => desktopCapturer.getSources(Options));
}

async function ChangeService(Step: () => Promise<void>): Promise<RemoteDesktopStatus> {
  if (ReadMachine().Platform !== 'win32') {
    throw new Error('The desktop service is for Windows only.');
  }
  if (serviceBusy) throw new Error('Something is already waiting for approval.');
  serviceBusy = true;
  NoteChanged();
  try {
    await Step();
  } finally {
    serviceBusy = false;
    NoteChanged();
  }
  return Manager.Status();
}

export const Manager = {
  /** What the server may do with this screen: as chosen, or this system's default. */
  GetMode(): RemoteDesktopMode {
    try {
      const Raw = JSON.parse(
        ReadTextFileSync(PreferencePath())
      ) as Unverified<RemoteDesktopPreferenceState> | null;
      if (Raw && IsMode(Raw.Mode)) return Raw.Mode;
    } catch {
      // Nobody has chosen yet.
    }
    return DefaultMode(process.platform);
  },

  /**
   * Applies at once: `view` lets go of control, `off` ends the session. Only turned
   * on where it can work; the config window sees to what is missing first.
   */
  SetMode(Mode: RemoteDesktopMode): RemoteDesktopStatus {
    if (!IsMode(Mode)) throw new Error('Remote Desktop must be control, view or off.');
    if (Mode !== 'off') {
      const Facts = ReadMachine();
      if (!IsSupported(Facts)) throw new Error(DescribeStatus(Mode, Facts));
      // Without the Windows service it works, only not everywhere.
      if (MissingFor(Mode, Facts).some((Step) => Step !== 'service')) {
        throw new Error('macOS has not given ShowTrak Client the permission this takes.');
      }
    }
    const State: RemoteDesktopPreferenceState = { Mode };
    ReplaceFileSync(PreferencePath(), JSON.stringify(State, null, 2));
    Logger.log(`Remote Desktop set to "${Mode}" on this machine`);
    if (Mode === 'off') Manager.CloseAll('disabled');
    else active?.Source.AllowControl(Mode === 'control');
    NoteChanged(true);
    return Manager.Status();
  },

  /** Back to this system's default (factory reset). */
  ResetPreference(): void {
    try {
      fs.rmSync(PreferencePath(), { force: true });
    } catch (Err) {
      Logger.warn('Failed to reset the Remote Desktop preference', Err);
    }
    Manager.EndSetup();
    NoteChanged(true);
  },

  /** How things stand, for the config window. Only reads. */
  Status(): RemoteDesktopStatus {
    const Mode = Manager.GetMode();
    const Facts = ReadMachine();
    return {
      Mode,
      Detail: DescribeStatus(Mode, Facts),
      Supported: IsSupported(Facts),
      Missing: { control: MissingFor('control', Facts), view: MissingFor('view', Facts) },
      MacVersion: Facts.MacVersion ?? null,
      Resume: resume,
      Service: Facts.Service && {
        State: Facts.Service === 'available' ? 'installed' : Facts.Service,
        Busy: serviceBusy,
      },
    };
  },

  /**
   * Look again, because something may have changed outside this app: a macOS
   * permission is given in System Settings, which tells nobody. Called when the
   * config window is opened or comes to the front, so nothing has to keep looking.
   */
  Refresh(): void {
    NoteChanged();
  },

  /** What to tell the server this machine offers on this connection. */
  Availability(Encrypted: boolean): RemoteDesktopAvailability {
    return DecideAvailability(Manager.GetMode(), Encrypted, ReadMachine());
  },

  /**
   * Start showing a monitor. `To` is the connection the request arrived on: asked
   * about again here, so a request is refused on its own merits whatever the
   * server was told earlier. Answers at once; the pictures follow on a connection
   * of their own.
   */
  Open(
    Request: RemoteDesktopOpenRequest,
    To: Endpoint,
    Sink: RemoteDesktopSink
  ): RemoteDesktopOpenResult {
    const Asked = (
      Request && typeof Request === 'object' ? Request : {}
    ) as Unverified<RemoteDesktopOpenRequest>;
    const { SessionID, Token } = Asked;
    if (typeof SessionID !== 'string' || !SESSION_ID.test(SessionID)) {
      return { Ok: false, Error: 'The request did not name a session' };
    }
    if (typeof Token !== 'string' || !TOKEN.test(Token)) {
      return { Ok: false, Error: 'The request carried no token' };
    }
    const Offer = Manager.Availability(To.Certificate !== null);
    if (!Offer.Available || To.Certificate === null) {
      // The server was told something else: a permission taken away, say.
      NoteChanged();
      return { Ok: false, Error: RefusalFor(Offer.Reason) };
    }
    const Shown = FindDisplay(ListDisplays(), Asked.Display as object);
    if (!Shown) return { Ok: false, Error: 'That screen is not connected to this client' };

    // One at a time: whatever is open makes way.
    Manager.CloseAll('replaced');

    const { x, y, width, height } = Shown.bounds;
    const IsInPlace = (): boolean => {
      const Now = FindDisplay(ListDisplays(), { SessionID: SessionIDOf(Shown) });
      // The program on Windows goes along with a new resolution or place by itself:
      // changing the resolution over the session must not end it.
      if (process.platform === 'win32') return !!Now;
      return (
        !!Now &&
        Now.bounds.x === x &&
        Now.bounds.y === y &&
        Now.bounds.width === width &&
        Now.bounds.height === height &&
        Now.scaleFactor === Shown.scaleFactor &&
        Now.rotation === Shown.rotation
      );
    };
    let Entry: ActiveSession | null = null;
    const Start: StartMessage = {
      t: 'start',
      url: StreamUrl(To),
      token: Token,
      certificate: To.Certificate,
      bounds: InputBounds(Shown),
      preset: PRESETS.find((Name) => Name === Asked.Preset) ?? 'balanced',
      allowControl: Manager.GetMode() === 'control',
      ...(process.platform === 'win32' ? {} : { display: SessionIDOf(Shown) }),
    };
    let Source: Source;
    try {
      Source = Launch(Start, (End) => {
        if (!Entry) return;
        // Losing the monitor ends the capture too, and may be heard of there first.
        const Moved = End.Reason === 'failed' && !IsInPlace();
        Finish(
          Entry,
          Moved
            ? { Reason: 'display-changed', Error: null }
            : { Reason: End.Reason, Error: End.Error }
        );
      });
    } catch (Err) {
      return { Ok: false, Error: ErrorMessage(Err, 'The screen could not be shown') };
    }
    const Mine: ActiveSession = {
      ID: SessionID,
      StartedAt: Date.now(),
      Source,
      Sink,
      IsInPlace,
      Unwatch: WatchDisplays(() => {
        if (active === Mine && !IsInPlace()) End(Mine, 'display-changed');
      }),
    };
    Entry = Mine;
    active = Mine;
    NoteSessions();
    Logger.log(`Remote Desktop session opened by the server (${width}x${height} at ${x},${y})`);
    return { Ok: true };
  },

  Close(SessionID: unknown, Reason = 'closed'): void {
    if (active && active.ID === SessionID) End(active, Reason);
  },

  /** End whatever is open: the connection dropped, or the feature was switched off. */
  CloseAll(Reason: string): void {
    // Only the session makes way for another one: the wall goes on.
    if (Reason !== 'replaced') stillProgram?.End();
    if (active) End(active, Reason);
  },

  /**
   * The app is quitting, or being replaced by its update. What makes the pictures
   * is told now, and ends by itself at the latest when this app's end of its input
   * closes, which it does however this app ends.
   */
  EndForQuit(): void {
    Manager.CloseAll('client-disconnected');
  },

  ActiveCount(): number {
    return active ? 1 : 0;
  },

  /** One small picture of one monitor. Refused wherever a session would be. */
  async Still(
    Request: RemoteDesktopStillRequest,
    Encrypted: boolean
  ): Promise<RemoteDesktopStillResult> {
    const Take = async (): Promise<RemoteDesktopStillResult> => {
      // Asked as its turn comes: it may have been switched off meanwhile. Before
      // anything is loaded or captured, which on macOS would ask for permission.
      const Offer = Manager.Availability(Encrypted);
      if (!Offer.Available) {
        NoteChanged();
        return { Ok: false, Error: RefusalFor(Offer.Reason) };
      }
      const Asked = (
        Request && typeof Request === 'object' ? Request : {}
      ) as Unverified<RemoteDesktopStillRequest>;
      const Shown = FindDisplay(ListDisplays(), Asked.Display as object);
      if (!Shown) return { Ok: false, Error: 'That screen is not connected to this client' };
      return TakePicture(Asked, Shown);
    };
    const Offer = Manager.Availability(Encrypted);
    if (!Offer.Available) return Take();
    still ??= (require('./still') as typeof import('./still')).CreateQueue();
    try {
      return await still(Take);
    } catch (Err) {
      return { Ok: false, Error: ErrorMessage(Err, 'The screen could not be captured') };
    }
  },

  // ---- The guided setup, all of it on a click in the config window ----

  /**
   * macOS: ask for a permission and open the page where it is given. From here on
   * macOS may restart this app, so where the setup was is kept.
   */
  async OpenPermission(
    Permission: RemoteDesktopPermission,
    Setup: RemoteDesktopSetup
  ): Promise<void> {
    const { OpenPermission } = MacSetup();
    WriteNote(NotePath(), Setup);
    await OpenPermission(Permission);
  },

  /** macOS: take one picture and throw it away. Never where macOS would ask for permission. */
  async TestPicture(): Promise<void> {
    const { TestPicture } = MacSetup();
    const [Shown] = ListDisplays();
    if (!Shown) throw new Error('There is no screen');
    if (!ReadMachine().Permissions?.ScreenRecording) throw new Error(RefusalFor('permission'));
    await TestPicture(SessionIDOf(Shown));
  },

  RestartForSetup(Setup: RemoteDesktopSetup): void {
    const { Restart } = MacSetup();
    WriteNote(NotePath(), Setup);
    Restart();
  },

  /**
   * As this app starts: whether the setup was under way when it was restarted, and
   * the config window is to open and go on with it.
   */
  ResumeSetup(): boolean {
    if (ReadMachine().Platform === 'darwin') resume = TakeNote(NotePath());
    return resume !== null;
  },

  /** The setup is over, or its window was closed: nothing is to be gone on with. */
  EndSetup(): void {
    resume = null;
    if (ReadMachine().Platform !== 'darwin') return;
    try {
      RemoveNote(NotePath());
    } catch (Err) {
      Logger.warn('Failed to forget the Remote Desktop setup', Err);
    }
  },

  /** Windows: install or update the desktop service. Somebody here may be asked to approve. */
  InstallService(): Promise<RemoteDesktopStatus> {
    return ChangeService(() =>
      (require('./service') as typeof import('./service')).InstallService(
        ServerTrust.Get()?.Certificate ?? null
      )
    );
  },

  RemoveService(): Promise<RemoteDesktopStatus> {
    return ChangeService(() =>
      (require('./service') as typeof import('./service')).RemoveService()
    );
  },

  /**
   * Windows, as the client is uninstalled: take the service with it. Does nothing
   * where there is none.
   */
  async RemoveServiceForUninstall(LimitMs: number): Promise<void> {
    if (process.platform !== 'win32') return;
    const { ReadRecord } = require('./service-record') as typeof import('./service-record');
    if (!ReadRecord()) return;
    const { RemoveServiceForUninstall } = require('./service') as typeof import('./service');
    if (!(await RemoveServiceForUninstall(LimitMs))) {
      throw new Error('The desktop service could not be removed without administrator rights');
    }
  },
};
