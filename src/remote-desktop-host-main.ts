// ShowTrak Client's Remote Desktop capture host - the Electron main process when
// this app is started with --remote-desktop-host (see src/entry.ts).
//
// The same program as the client, doing one job for the length of one session:
// show the server one monitor of this machine (Linux on X11, and macOS when the
// native program that does it there and on Windows is missing). It is a process of
// its own so that everything a session takes, Chromium's helpers included, is gone
// when the session is.
//
// It is told what to do on standard input and says how it went on standard
// output (src/Modules/RemoteDesktop/wire.ts). When its input closes it ends,
// whatever it was doing: that is the client gone, and nothing may outlive it.
//
// It must not load the client: that would take the client's single instance
// lock, write to its log and open its tray.
import { app, screen, systemPreferences } from 'electron';
import { spawn } from 'child_process';
import path from 'path';

// The show goes first. What this starts from here on takes the same priority;
// Chromium's own processes are seen to once they are there (LowerAll).
import { LowerChildPriority } from './Modules/Utils/process-priority';
LowerChildPriority({ pid: process.pid });

// Its own folder: Chromium locks the one it uses, and the client is using its.
app.setPath('userData', path.join(app.getPath('userData'), 'RemoteDesktopHost'));
// Nothing here loads anything from anywhere: no separate process for the network,
// and no cache on disk.
app.commandLine.appendSwitch('enable-features', 'NetworkServiceInProcess2');
app.commandLine.appendSwitch('disable-http-cache');
app.commandLine.appendSwitch('disk-cache-size', '1');
// Nor does it draw anything. On Linux Chromium compresses without the graphics
// card, so opening it is time and memory for nothing; macOS does use it.
if (process.platform === 'linux') {
  app.disableHardwareAcceleration();
  // What is left of its process has no driver in it that could crash, and does
  // not need one of its own.
  app.commandLine.appendSwitch('in-process-gpu');
}

import { FindProgram } from './Modules/RemoteDesktop/program';

import {
  CreateLineReader,
  EncodeLine,
  LOG_PREFIX,
  type FromSource,
  type StartMessage,
} from './Modules/RemoteDesktop/wire';
import { CreateControl } from './Modules/RemoteDesktop/host/input';
import { OpenPicture } from './Modules/RemoteDesktop/host/picture';
import { HostSession } from './Modules/RemoteDesktop/host/session';
import { CreateWatcher } from './Modules/RemoteDesktop/host/watcher';

// Without a start message this long after starting, nobody is asking.
const START_LIMIT_MS = 15_000;
// For Chromium to end by itself once everything is over.
const EXIT_LIMIT_MS = 1_000;

const Log = (Message: string): void => {
  process.stderr.write(`${LOG_PREFIX}${Message}\n`);
};
const Tell = (Message: FromSource): void => {
  process.stdout.write(EncodeLine(Message));
};
// The client can be gone before what is said here has arrived.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

let Session: HostSession | null = null;
/** What this client's preference said last, also before there is a session. */
let MayTakeControl = false;
let Leaving = false;

function Leave(): void {
  if (Leaving) return;
  Leaving = true;
  // Not app.exit() alone: it waits for Chromium, which has nothing left to say.
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), EXIT_LIMIT_MS);
  // After what was last written has gone out.
  process.stdout.write('', () => app.exit(0));
}

function Fail(Why: string): void {
  if (Session) Session.End('failed', Why);
  else {
    Tell({ t: 'exit', reason: 'failed', error: Why });
    Leave();
  }
}

/** Give Chromium's own processes the priority this one has. */
function LowerAll(): void {
  for (const { pid } of app.getAppMetrics()) LowerChildPriority({ pid });
}

function MayControl(): boolean {
  return process.platform !== 'darwin' || systemPreferences.isTrustedAccessibilityClient(false);
}

async function Begin(Start: StartMessage): Promise<void> {
  await app.whenReady();
  // Run from source, the Electron binary shows itself in the macOS Dock.
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
  if (Session || Leaving) return;
  const Displays = screen.getAllDisplays();
  const Shown = Displays.find((Display) => String(Display.id) === Start.display);
  if (!Shown) {
    Tell({ t: 'exit', reason: 'display-changed', error: null });
    Leave();
    return;
  }
  Session = new HostSession({
    Start,
    Screen: {
      Width: Math.round(Shown.size.width * Shown.scaleFactor),
      Height: Math.round(Shown.size.height * Shown.scaleFactor),
    },
    OpenPicture: (OnMessage) =>
      OpenPicture(
        Shown,
        Displays.length,
        (TellPicture) =>
          CreateWatcher({
            Bounds: Start.bounds,
            FindProgram,
            Spawn: spawn,
            Tell: TellPicture,
            Log,
          }),
        (Message) => {
          if (Message.t === 'configured') LowerAll();
          OnMessage(Message);
        }
      ),
    OpenControl: (TellControl) =>
      CreateControl({
        Bounds: Start.bounds,
        Allowed: MayTakeControl,
        FindProgram,
        MayControl,
        Spawn: spawn,
        Tell: TellControl,
        Log,
      }),
    Tell,
    Done: Leave,
  });
}

app.on('window-all-closed', () => {
  // The one window goes first; the last words to the server may still be on
  // their way.
});

const StartTimer = setTimeout(() => Leave(), START_LIMIT_MS);
let Started = false;
process.stdin.on(
  'data',
  CreateLineReader((Message) => {
    const { t, on, reason } = Message as { t: string; on?: unknown; reason?: unknown };
    if (t === 'start' && !Started) {
      Started = true;
      clearTimeout(StartTimer);
      MayTakeControl = (Message as StartMessage).allowControl === true;
      Begin(Message as StartMessage).catch((Err: unknown) => Fail(String(Err)));
    } else if (t === 'allow-control') {
      MayTakeControl = on === true;
      Session?.AllowControl(MayTakeControl);
    } else if (t === 'stop') {
      if (Session) Session.End(typeof reason === 'string' ? reason : 'closed');
      else Leave();
    }
  })
);
const Gone = (): void => {
  if (Session) Session.End('client-disconnected');
  else Leave();
};
process.stdin.on('end', Gone);
process.stdin.on('close', Gone);
process.stdin.on('error', Gone);

process.on('uncaughtException', (Err) => {
  Log(`Failed: ${Err.stack ?? Err.message}`);
  Fail('The capture stopped with an error');
});
