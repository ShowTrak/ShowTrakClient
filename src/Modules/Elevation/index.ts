// Administrator rights: lets ShowTrak Server have a script, or a Live Terminal,
// run as root (macOS, Linux) or elevated (Windows) on this machine, and start and
// stop its services and applications, without anybody here being asked each time.
//
// Two ways this machine can do that:
//   native  this app itself already runs as root or elevated. Everything it
//           starts has those rights; there is nothing more to do.
//   helper  the administrator helper is installed: a second copy of this app
//           the system will start with administrator rights when asked (see
//           ./launcher for how, and what installing it means). It is started
//           when something needs it and stops when it has nothing to do.
//
// What this module owns: knowing which (asked of the system in the background,
// never guessed), installing and removing the helper, and handing the script
// runner and the Live Terminal a process or a pseudo-terminal that runs there.
//
// The system is asked when the app says so (Start, at launch; Refresh, each
// time the config window opens; and after every change made here), never
// simply because this module was loaded or somebody wanted to know: asking is
// running sudo or Task Scheduler. Until an answer is in, the helper counts as
// not there.
//
// A helper that is installed and will not start is found out the moment
// something needs it. The system is then asked again (the usual reason is
// that the helper was removed behind this app's back), the server is told
// what is now true, and while the helper is still installed this app keeps
// trying to start it in the background: starting it never asks anybody
// anything. Nothing about any of this is ever shown on this machine's screen,
// which may be in front of an audience; the operator sees it on the server.
//
// Only offered to the server over an encrypted connection, like the Live
// Terminal: what runs with these rights is whatever the server names.
import fs from 'fs';
import os from 'os';
import path from 'path';

import type { ElevationAvailability } from '@showtrak/protocol';
import type { ElevationStatus } from '@showtrak/protocol/client';
import { Manager as AppDataManager } from '../AppData';
import { Manager as BroadcastManager } from '../Broadcast';
import { CreateLogger } from '../Logger';
import { GetMachineFacts } from '../Terminal/machine';
import { ErrorMessage } from '../Utils';
import {
  CreateBroker,
  type Broker,
  type ElevatedProcess,
  type ElevatedPty,
  type PtyRequest,
  type SpawnRequest,
} from './broker';
import { StartWithSudo } from './start';
import {
  CommandFor,
  DeleteTaskAsAccount,
  FindSudo,
  InstallHelper,
  ProbeHelper,
  RealFacts,
  RemovalCommand,
  RendezvousFileFor,
  StartTask,
  type HelperProbe,
  type SystemFacts,
} from './system';
import type { Rendezvous } from './wire';

export { NO_PROMPT_ERROR } from './system';

const Logger = CreateLogger('Elevation');

/**
 * Run from source only (never in an installed copy): start the helper as this
 * account, without sudo or a scheduled task, and accept it without
 * administrator rights. Lets everything but the rights themselves be tried on
 * a machine where nobody can type an administrator's password.
 */
const TEST_DIRECT = 'SHOWTRAK_ELEVATION_TEST';

let probe: HelperProbe | null = null;
let probing: Promise<HelperProbe> | null = null;
// Counts the looks taken at the system. An answer is only kept when it is from
// the latest: one asked for earlier (and since asked again, because something
// was changed) describes the machine as it was before.
let looks = 0;
let busy = false;
let broker: Broker | null = null;
let factsOverride: SystemFacts | null = null;
// Why the helper last would not start, while that is still how things stand.
let startFailure: string | null = null;
let retryTimer: NodeJS.Timeout | null = null;
let retryEveryMs = 60 * 1000;
// Asks the system again after it gave no answer: soon at first, then less often.
let askAgainTimer: NodeJS.Timeout | null = null;
let askAgainMs = 0;
const ASK_AGAIN_FIRST_MS = 5 * 1000;
const ASK_AGAIN_MAX_MS = 60 * 1000;

function StopAskingAgain(): void {
  if (askAgainTimer) clearTimeout(askAgainTimer);
  askAgainTimer = null;
}

// A machine that has just been switched on can be too busy to answer in time.
// That says nothing about the helper, so it does not stand until somebody opens
// the config window.
function AskAgainIfSilent(Result: HelperProbe): void {
  StopAskingAgain();
  if (Result.Unanswered !== true) {
    askAgainMs = 0;
    return;
  }
  askAgainMs = Math.min(ASK_AGAIN_MAX_MS, askAgainMs ? askAgainMs * 2 : ASK_AGAIN_FIRST_MS);
  askAgainTimer = setTimeout(() => {
    askAgainTimer = null;
    void Probe();
  }, askAgainMs);
  if (typeof askAgainTimer.unref === 'function') askAgainTimer.unref();
}

function StopRetrying(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

// A failure comes back through OnStartFailed, a success through OnStarted.
function TryStarting(): void {
  GetBroker()
    .Try()
    .catch(() => {});
}

function ClearStartFailure(): void {
  StopRetrying();
  if (startFailure === null) return;
  startFailure = null;
  NoteChanged();
}

/**
 * The helper would not start. What the system says now decides what the server
 * is told: no longer installed (somebody has to install it again, at this
 * machine, when they choose to), or installed and not starting, which this app
 * keeps trying to put right by itself.
 */
function OnStartFailed(Why: string): void {
  Logger.warn(`The administrator helper did not start: ${Why}`);
  const First = startFailure === null;
  startFailure = Why;
  if (First) NoteChanged();
  StopRetrying();
  probing = null;
  void Probe().then((Result) => {
    if (startFailure === null || retryTimer) return;
    if (!Result.Installed) {
      // Nothing to start. Installing asks for approval, so it waits for
      // somebody to do it from the config window.
      Logger.warn('The administrator helper is no longer installed on this machine');
      return;
    }
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (startFailure !== null) TryStarting();
    }, retryEveryMs);
    if (typeof retryTimer.unref === 'function') retryTimer.unref();
  });
}

/** The app's folder when run from source (`electron <folder>`), else null. */
function SourceFolder(): string | null {
  try {
    const Electron = require('electron') as unknown;
    const App =
      Electron && typeof Electron === 'object'
        ? (Electron as { app?: { isPackaged?: boolean; getAppPath?: () => string } }).app
        : null;
    if (!App || App.isPackaged !== false || typeof App.getAppPath !== 'function') return null;
    return App.getAppPath();
  } catch {
    return null;
  }
}

function Facts(): SystemFacts {
  if (factsOverride) return factsOverride;
  return RealFacts({
    ExecPath: process.execPath,
    AppPath: SourceFolder(),
    ProfileDirectory: AppDataManager.GetProfileDirectory(),
    HomeDirectory: os.homedir(),
  });
}

function IsDirectTest(): boolean {
  return process.env[TEST_DIRECT] === 'direct' && SourceFolder() !== null;
}

/** Whether this app itself has administrator rights. */
function IsNative(): boolean {
  if (process.platform !== 'win32') {
    try {
      return typeof process.getuid === 'function' && process.getuid() === 0;
    } catch {
      return false;
    }
  }
  return GetMachineFacts(() => NoteChanged()).Elevated;
}

function NoteChanged(): void {
  BroadcastManager.emit('ElevationChanged');
}

function Probe(): Promise<HelperProbe> {
  if (!probing) {
    const Look = ++looks;
    const Asking: Promise<HelperProbe> = (
      IsDirectTest()
        ? Promise.resolve<HelperProbe>({
            Installed: true,
            CanInstall: false,
            CanRemove: false,
            Detail: 'Test mode: the helper runs as this account, without administrator rights.',
            ManualCommand: null,
          })
        : ProbeHelper(Facts())
    )
      .catch((Err): HelperProbe => ({
        Installed: false,
        CanInstall: false,
        CanRemove: false,
        Detail: `Could not find out: ${ErrorMessage(Err, 'the system did not answer')}`,
        ManualCommand: null,
      }))
      .then((Result) => {
        if (probing === Asking) probing = null;
        // Asked again since: that answer is the one that counts.
        if (Look !== looks) return Result;
        const Changed = JSON.stringify(Result) !== JSON.stringify(probe);
        probe = Result;
        AskAgainIfSilent(Result);
        if (Changed) NoteChanged();
        return Result;
      });
    probing = Asking;
  }
  return probing;
}

/** What is known so far: nothing, until the system has been asked (see Start). */
function Known(): HelperProbe | null {
  return probe;
}

function GetBroker(): Broker {
  if (broker) return broker;
  broker = CreateBroker({
    Platform: process.platform,
    TempDirectory: os.tmpdir(),
    Log: (Message) => Logger.log(Message),
    AllowUnelevated: IsDirectTest,
    OnStartFailed,
    OnStarted(): void {
      if (startFailure !== null) Logger.log('The administrator helper starts again');
      ClearStartFailure();
    },
    Start(Meeting: Rendezvous, OnEnded: (Why: string) => void): void {
      const Current = Facts();
      const Command = CommandFor(Current);
      if (IsDirectTest()) {
        // As this account: on Windows the helper still finds the client
        // through the note, which the flag on its command line names.
        if (process.platform === 'win32') WriteRendezvous(Current, Meeting);
        StartWithSudo(null, Command, Meeting, process.env).OnEnded(OnEnded);
        return;
      }
      if (process.platform === 'win32') {
        WriteRendezvous(Current, Meeting);
        StartTask(Current)
          .then((Result) => {
            if (!Result.Ok) OnEnded(Result.Error || 'Task Scheduler refused');
          })
          .catch((Err) => OnEnded(ErrorMessage(Err, 'Task Scheduler did not answer')));
        return;
      }
      const Sudo = FindSudo(Current);
      if (!Sudo) {
        OnEnded('this machine has no sudo');
        return;
      }
      StartWithSudo(Sudo, Command, Meeting, process.env).OnEnded(OnEnded);
    },
    Cleanup(): void {
      if (process.platform === 'win32') {
        fs.rmSync(RendezvousFileFor(Facts()), { force: true });
      }
    },
  });
  return broker;
}

function WriteRendezvous(Current: SystemFacts, Meeting: Rendezvous): void {
  const File = RendezvousFileFor(Current);
  fs.mkdirSync(path.dirname(File), { recursive: true });
  fs.writeFileSync(File, JSON.stringify(Meeting), { mode: 0o600 });
}

function StatusNow(): ElevationStatus {
  if (IsNative()) {
    return {
      Mode: 'native',
      CanInstall: false,
      CanRemove: false,
      Detail:
        'ShowTrak Client is itself running as administrator, so everything the server starts here has administrator rights.',
      ManualCommand: null,
      Busy: busy,
    };
  }
  const Current = Known();
  if (!Current) {
    return {
      Mode: 'none',
      CanInstall: false,
      CanRemove: false,
      Detail: 'Checking...',
      ManualCommand: null,
      Busy: busy,
    };
  }
  return {
    Mode: Current.Installed ? 'helper' : 'none',
    CanInstall: Current.CanInstall && !busy,
    CanRemove: Current.CanRemove && !busy,
    Detail:
      Current.Installed && startFailure !== null
        ? `The helper is installed, but it did not start (${startFailure}). ShowTrak Client keeps trying.`
        : Current.Detail,
    ManualCommand: Current.ManualCommand,
    Busy: busy,
  };
}

/**
 * @param Step     does the change; answers what went wrong, or null
 * @param Settled  asked once the system has been asked again: what is wrong
 *                 with how things stand now, or null
 */
async function Change(
  Step: () => Promise<string | null>,
  Settled: (() => string | null) | null = null
): Promise<ElevationStatus> {
  if (busy) throw new Error('Something is already waiting for approval.');
  busy = true;
  NoteChanged();
  let Failure: string | null;
  try {
    Failure = await Step();
  } catch (Err) {
    Failure = ErrorMessage(Err, 'It did not work');
  } finally {
    // Whatever happened, what the system says now is what counts.
    ClearStartFailure();
    probing = null;
    await Probe();
    busy = false;
    NoteChanged();
  }
  if (!Failure && Settled) Failure = Settled();
  if (Failure) throw new Error(Failure);
  return StatusNow();
}

/**
 * Take away what lets the helper start. Done by the helper itself, which has
 * the rights to: so taking them away asks nobody. Answers what went wrong, or
 * null.
 */
async function RemoveStep(): Promise<string | null> {
  const Command = await RemovalCommand(Facts());
  if (!Command) return 'There is nothing of ShowTrak Client to remove.';
  const Code = await new Promise<number | null>((Resolve, Reject) => {
    const Child = GetBroker().SpawnPipe({
      File: Command.File,
      Args: Command.Args,
      Cwd: null,
      Env: {},
    });
    Child.on('error', Reject);
    Child.on('close', (ExitCode: number | null) => Resolve(ExitCode));
  });
  // It has just given up what let it start: let it go.
  GetBroker().Close();
  if (Code !== 0) return 'The helper could not be removed.';
  return null;
}

export const Manager = {
  /** How things stand, for the config window. */
  Status(): ElevationStatus {
    return StatusNow();
  },

  /**
   * The app has started: find out how things stand. Everybody who wants to
   * know is told when the answer is in (the `ElevationChanged` broadcast).
   */
  Start(): void {
    if (!probe && !probing) void Probe();
  },

  /** Ask the system again: something may have changed outside this app. */
  async Refresh(): Promise<ElevationStatus> {
    probing = null;
    const Result = await Probe();
    // Not installed any more: there is nothing left that failed to start.
    if (!Result.Installed) ClearStartFailure();
    // Put back since by somebody outside this app, with no try pending: tried now.
    else if (startFailure !== null && !retryTimer) TryStarting();
    return StatusNow();
  },

  /** Whether the system has been asked yet (until then the status reads "Checking..."). */
  Checked(): boolean {
    return IsNative() || Known() !== null;
  },

  /** Whether the helper is installed and the last try to start it failed. */
  StartFailing(): boolean {
    return startFailure !== null;
  },

  /** `native`, `helper`, or null when nothing here runs as administrator. */
  Mode(): 'native' | 'helper' | null {
    const Mode = StatusNow().Mode;
    return Mode === 'none' ? null : Mode;
  },

  /** What to tell the server this machine can do on this connection. */
  Availability(Encrypted: boolean): ElevationAvailability {
    const Status = StatusNow();
    if (Status.Mode === 'native') return { Available: true, Reason: null, Mode: 'native' };
    if (!Encrypted) return { Available: false, Reason: 'unencrypted', Mode: null };
    if (Status.Mode === 'helper') {
      // Installed and not starting: the server is not left offering runs that
      // will fail.
      return startFailure === null
        ? { Available: true, Reason: null, Mode: 'helper' }
        : { Available: false, Reason: 'start-failed', Mode: null };
    }
    const Current = Known();
    const Installable = !Current || Current.CanInstall || Current.ManualCommand !== null;
    return {
      Available: false,
      Reason: Installable ? 'not-installed' : 'unsupported',
      Mode: null,
    };
  },

  /** Install the helper. Whoever is at the machine is asked to approve. */
  Install(): Promise<ElevationStatus> {
    return Change(
      async () => {
        const Result = await InstallHelper(Facts());
        if (!Result.Ok) return Result.Error || 'The helper was not installed.';
        return null;
      },
      // The installing went through, and the system still will not start the
      // helper: said, instead of a section that quietly stays off.
      () => {
        if (Known()?.Installed) {
          Logger.log('Administrator helper installed');
          return null;
        }
        Logger.warn('The administrator helper was installed, but the system will not start it');
        return 'It was installed, but this machine still does not let ShowTrak Client start the helper.';
      }
    );
  },

  /**
   * Remove the helper. Done by the helper itself, which has the rights to: so
   * taking them away asks nobody.
   */
  Remove(): Promise<ElevationStatus> {
    return Change(RemoveStep, () => {
      if (!Known()?.Installed) {
        Logger.log('Administrator helper removed');
        return null;
      }
      // What this app installed is gone, and the system still starts the
      // helper: something that is not this app's lets it (a sudo rule an
      // administrator wrote, say). Said, instead of a "removed" that is not so.
      Logger.warn('The administrator helper was removed, but the system still starts it');
      return 'What ShowTrak Client installed has been removed, but something else on this machine still lets this account start the helper as administrator.';
    });
  },

  /**
   * Windows, as the client is uninstalled: take the helper's task with it. It
   * would be left behind otherwise, naming a program that is no longer there and
   * that anything running as this account could put back. Asks nobody.
   */
  async RemoveForUninstall(): Promise<void> {
    if ((await DeleteTaskAsAccount(Facts())) !== 'refused') return;
    const Failure = await RemoveStep();
    // It runs the program that is about to be deleted.
    await GetBroker().Ended();
    if (Failure) throw new Error(Failure);
  },

  /** Start a program as administrator, through the helper. */
  SpawnPipe(Request: SpawnRequest): ElevatedProcess {
    return GetBroker().SpawnPipe(Request);
  },

  /** Start a shell on a pseudo-terminal as administrator, through the helper. */
  SpawnPty(Request: PtyRequest): ElevatedPty {
    return GetBroker().SpawnPty(Request);
  },

  /** The app is quitting: the helper is let go. */
  Shutdown(): void {
    StopRetrying();
    StopAskingAgain();
    broker?.Close();
  },

  /** For tests: a machine of their own, and nothing remembered. */
  ResetForTesting(Override: SystemFacts | null = null, RetryEveryMs = 60 * 1000): void {
    StopRetrying();
    StopAskingAgain();
    askAgainMs = 0;
    startFailure = null;
    retryEveryMs = RetryEveryMs;
    factsOverride = Override;
    probe = null;
    probing = null;
    busy = false;
    broker = null;
  },
};
