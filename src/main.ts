// ShowTrak Client - Electron main process entry point.
//
// This file is deliberately thin. It owns only process-level concerns: the
// Squirrel install hand-off, process guards, the single-instance lock, the
// app-lifecycle event handlers, and the whenReady boot order. Everything else
// lives in src/main/*, mirroring ShowTrakServer's layout:
//
//   app-window.ts        the config window + BASE_WEB_PREFERENCES (its
//                        navigation/link guards come from
//                        @showtrak/protocol/electron-main)
//   renderer-bus.ts      the one guarded path for main -> renderer pushes
//   rpc.ts               IPC handler plumbing
//   ipc-handlers.ts      the channels the config window can invoke
//   tray.ts              tray item and context menu
//   discovery.ts         mDNS discovery of a server
//   service-lifecycle.ts Main() / restartService()
//   recovery-status.ts   last recovery status + metrics
//   recovery.ts          the server-recovery state machine
//   app-updater.ts       Squirrel + electron-updater, incl. LAN updates
//   launch-actions.ts    run-on-launch countdown + execution
//   broadcast-bridge.ts  BroadcastManager -> main-process actions
//
// The import order below matters and is not alphabetised: the Squirrel check and
// installProcessGuards() must run before anything that could throw or spawn.

import { app } from 'electron';
import nodeModule from 'node:module';
import nodePath from 'node:path';

// Cache V8's compiled code for every module loaded from here on, so later
// launches skip re-parsing the main process (keyed by file content, so an update
// invalidates it). Before the rest of the tree is required. Best-effort: startup
// never depends on it. Same approach as ShowTrakServer.
try {
  nodeModule.enableCompileCache?.(nodePath.join(app.getPath('userData'), 'compile-cache'));
} catch {
  // An unavailable cache only costs the speed-up.
}

import { HandleSquirrelStartup } from '@showtrak/protocol/electron-main';

// One of Squirrel's install, update and uninstall runs on Windows: Update.exe is
// started here to make or remove the shortcuts, before anything else loads, and
// the app is asked to quit below.
const IsSquirrelRun = HandleSquirrelStartup();

import { CreateLogger } from './Modules/Logger';
import { installProcessGuards } from './Modules/ProcessGuards';
import { Manager as NetworkUsage } from './Modules/NetworkUsage';

if (IsSquirrelRun) app.quit();

// Installed before anything else can throw: an unattended agent must survive a
// NIC flap or a closed stdout rather than dying somewhere nobody is watching.
installProcessGuards();

// Before anything can open a connection: one opened earlier is never counted.
NetworkUsage.Start();

const Logger = CreateLogger('Main');

import { openConfigureWindow } from './main/app-window';

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  Logger.error('Another instance of ShowTrak Client is already running. Exiting this instance.');
  app.quit();
  process.exit(0);
} else {
  Logger.log('Single instance lock acquired');

  // When a user launches a second instance, Electron routes it here instead of
  // starting a new process. Surface the existing instance's config GUI so the
  // relaunch reads as "open settings" rather than silently doing nothing.
  app.on('second-instance', () => {
    Logger.log('Second instance launch detected; opening config window on the primary instance');
    try {
      openConfigureWindow();
    } catch (Err) {
      Logger.warn('Failed to open config window for second-instance launch', String(Err));
    }
  });
}

import { Manager as IdentifyOverlay } from './Modules/IdentifyOverlay';
import { Manager as LaunchCountdownOverlay } from './Modules/LaunchCountdownOverlay';
import { Manager as StartupManager } from './Modules/Startup';
import { Manager as BroadcastManager } from './Modules/Broadcast';
import { Manager as AppDataManager } from './Modules/AppData';
AppDataManager.Initialize();

import {
  BASE_WEB_PREFERENCES,
  createMainWindow,
  getMainWindow,
  hasMainWindow,
  setAppQuitRequested,
  setDestroyOnDismiss,
} from './main/app-window';
import { checkForUpdatesFromTray } from './main/app-updater';
import { registerBroadcastBridge } from './main/broadcast-bridge';
import { registerIpcHandlers } from './main/ipc-handlers';
import { Main, settleIdentity, stopService } from './main/service-lifecycle';
import { Manager as ScriptManager } from './Modules/ScriptManager';
import { Manager as Elevation } from './Modules/Elevation';
import { Manager as Terminal } from './Modules/Terminal';
import { Manager as RemoteDesktop } from './Modules/RemoteDesktop';
import { Manager as Files } from './Modules/Files';
import { Manager as FileTransfer } from './Modules/FileTransfer';
import { AddPurposes } from './Modules/FileTransfer/purposes';
import { DisposeAll as DisposePowerShellHosts } from './Modules/PowerShell';
import { Configure as ConfigureTray, createTray } from './main/tray';

// Wired up front, before whenReady: the socket layer can emit a
// ServerConnectFailed while the app is still starting, and dropping it would
// leave the client with no recovery attempt at all.
registerBroadcastBridge();

app.whenReady().then(async () => {
  await StartupManager.EnsureEnabled();

  IdentifyOverlay.Configure({
    webPreferences: BASE_WEB_PREFERENCES,
    onClose: () => {
      BroadcastManager.emit('IdentifyStoppedByUser');
    },
  });

  LaunchCountdownOverlay.Configure({ webPreferences: BASE_WEB_PREFERENCES });

  // The tray's "Check for Updates" opens the config window and runs the same
  // check as that window's own button, so an update it finds is installed and
  // whoever asked sees the progress and the result.
  ConfigureTray({ onCheckForUpdates: () => checkForUpdatesFromTray() });

  // Tray support is reliable on Windows and macOS but varies across Linux
  // desktops. If it fails, fall back to a minimized window so the app stays
  // reachable rather than running invisibly with no way to configure it.
  if (createTray()) {
    // The tray can always open a fresh config window, so a dismissed one is
    // destroyed rather than kept hidden.
    setDestroyOnDismiss(true);
    if (process.platform === 'darwin' && app.dock) {
      // Hide the Dock icon only once the tray is confirmed available, so we never
      // end up with neither.
      try {
        app.dock.hide();
      } catch (Err) {
        Logger.debug('Dock hide failed', String(Err));
      }
    }
  } else {
    if (!hasMainWindow()) {
      createMainWindow();
    }
    const StartupWindow = getMainWindow();
    StartupWindow?.once('ready-to-show', () => {
      try {
        // Show the Dock icon on macOS so the minimized window stays reachable
        // (clicking the Dock icon triggers the 'activate' handler below).
        if (process.platform === 'darwin' && app.dock) {
          app.dock.show();
        }
        // Start minimized and never focused - reachable (taskbar/Dock) but not
        // visible on boot.
        StartupWindow?.minimize();
      } catch (Err) {
        Logger.debug('Startup window minimize failed', String(Err));
      }
    });
  }

  registerIpcHandlers();

  // The one time a window opens by itself: somebody at this machine was turning on
  // Remote Desktop a moment ago, and macOS had this app restart for it.
  if (RemoteDesktop.ResumeSetup()) {
    openConfigureWindow('access');
    app.focus({ steal: true });
  }

  AddPurposes();
  FileTransfer.ClearAbandoned();

  // Whether anything can be run as administrator here is asked of the system
  // in the background; the server is told when the answer is in.
  try {
    Elevation.Start();
  } catch (Err) {
    Logger.debug('Could not ask about the administrator helper', String(Err));
  }

  Main();
  void settleIdentity();

  // Everything the client loads at startup is loaded by now. Node only writes
  // the compile cache at a clean exit otherwise, which a power cut or a hard
  // stop - routine on show hardware - skips.
  try {
    nodeModule.flushCompileCache?.();
  } catch {
    // Best-effort, like enabling it.
  }
});

app.on('window-all-closed', () => {
  // Keep the client alive in the background so identify dismissal does not
  // terminate the process when the last overlay window closes.
});

// Whether a Live Terminal shell was there when this app was asked to quit.
let hadShellsAtQuit = false;

app.on('before-quit', () => {
  setAppQuitRequested(true);
  // No discovery retry or restart may start once we are on the way out.
  stopService();
  // Stop scripts we are still running so they are not orphaned. Direct child
  // processes only: anything a script launched (the show itself) keeps running.
  try {
    const Stopped = ScriptManager.StopRunningScripts();
    if (Stopped > 0) Logger.log(`Stopped ${Stopped} running script(s) on quit`);
  } catch (Err) {
    Logger.warn('Failed to stop running scripts during quit', String(Err));
  }
  // A shell never outlives its connection, nor this app. Before the helper is let
  // go, which is what ends one it runs.
  try {
    if (Terminal.EndForQuit()) hadShellsAtQuit = true;
  } catch (Err) {
    Logger.warn('Failed to end the Live Terminal session during quit', String(Err));
  }
  // Nor does anybody go on seeing this screen.
  try {
    RemoteDesktop.EndForQuit();
  } catch (Err) {
    Logger.warn('Failed to end the Remote Desktop session during quit', String(Err));
  }
  FileTransfer.CloseAll();
  Files.Close();
  // The administrator helper is let go: it ends once it has passed that on.
  try {
    Elevation.Shutdown();
  } catch (Err) {
    Logger.debug('Administrator helper shutdown failed during quit', String(Err));
  }
  try {
    IdentifyOverlay.Hide();
  } catch (Err) {
    Logger.debug('Identify overlay hide failed during quit', String(Err));
  }
  // The samplers' resident powershell.exe hosts would exit on their own once our
  // end of their stdin closes; stopping them here just makes it immediate.
  try {
    DisposePowerShellHosts();
  } catch (Err) {
    Logger.debug('PowerShell host shutdown failed during quit', String(Err));
  }
});

// The last thing this app hears of itself. node-pty (1.1.0) cannot be shut down
// with a shell it started still there, or only just gone: it waits for one that
// does not end, for ever, and reports one that ends to a runtime no longer there
// to be told, which aborts the app. Either way an update that asked the app to quit
// would not get a clean end. So with a shell open at the time it ends outright,
// which leaves nothing undone by now and also closes the terminal on a shell that
// was not this account's to kill (root's).
app.on('quit', () => {
  if (hadShellsAtQuit || Terminal.HasLivingShells()) process.kill(process.pid, 'SIGKILL');
});

// macOS: the app was opened again while it runs (Finder, Launchpad, Spotlight), or
// its Dock icon was clicked in the no-tray fallback. Both ask for the settings,
// and it is the only way to them when the menu bar item is hidden, which macOS
// does without a word behind a notch or in a full menu bar. The other systems
// start a second copy instead ('second-instance' above).
app.on('activate', () => {
  // No window can be made before the app is ready.
  if (app.isReady()) openConfigureWindow();
});
