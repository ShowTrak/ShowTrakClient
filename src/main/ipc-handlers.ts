// IPC handler registrations for the config window.
//
// Every channel here must also be listed in the preload's INVOKE_CHANNELS
// allowlist (src/preload.ts) - that allowlist is the security boundary, this is
// the implementation behind it.
//
// Registered once, from main.ts, after app.whenReady().

import { Manager as ServerTrust } from '../Modules/ServerTrust';
import { Manager as UpdateChannel } from '../Modules/UpdateChannel';
import { Manager as Terminal } from '../Modules/Terminal';
import { Manager as Elevation } from '../Modules/Elevation';
import { app } from 'electron';

import { CreateLogger } from '../Modules/Logger';
import { Config } from '../Modules/Config';
import { Manager as NetworkUsage } from '../Modules/NetworkUsage';
import { Manager as ProcessMonitor } from '../Modules/ProcessMonitor';
import { Manager as ProfileManager } from '../Modules/ProfileManager';
import { Manager as ScriptManager } from '../Modules/ScriptManager';
import { Manager as VariableStore } from '../Modules/Variables';
import { Manager as IdentifyOverlay } from '../Modules/IdentifyOverlay';
import { Manager as LaunchCountdownOverlay } from '../Modules/LaunchCountdownOverlay';
import { Handle, assertNoArgs } from './rpc';
import { dismissMainWindow, getMainWindow, hasMainWindow } from './app-window';
import { getRecoveryStatus } from './recovery-status';
import { getServerLinkStatus } from './server-link-status';
import { getAppUpdateStatus, checkForUpdatesFromRenderer, installUpdate } from './app-updater';
import { restartService } from './service-lifecycle';

const Logger = CreateLogger('IPC');

// The window itself, the overlays it opens and the app's version.
function registerWindowHandlers(): void {
  // Everything the config window needs to paint its first frame.
  Handle('Loaded', async (args) => {
    assertNoArgs('Loaded', args);
    const Profile = await ProfileManager.GetProfile();
    // The window is opening: ask the system again whether the administrator
    // helper is installed, since that can change outside this app. Answered
    // with what is known now; the window is told if the answer differs.
    void Elevation.Refresh();
    return [
      null,
      {
        Profile,
        ProcessMonitorStatus: ProcessMonitor.GetStatus(),
        ServerRecoveryStatus: getRecoveryStatus(),
        ServerLinkStatus: getServerLinkStatus(),
        AppUpdateStatus: getAppUpdateStatus(),
        UpdateChannel: UpdateChannel.Get(),
        TerminalAllowed: Terminal.IsAllowed(),
        Elevation: Elevation.Status(),
      },
    ];
  });

  Handle('Network:Usage', (args) => {
    assertNoArgs('Network:Usage', args);
    return [null, NetworkUsage.Read()];
  });

  Handle('Minimise', (args) => {
    assertNoArgs('Minimise', args);
    const Window = getMainWindow();
    if (hasMainWindow() && Window?.isVisible()) {
      dismissMainWindow();
    }
    return [null, true];
  });

  Handle('Shutdown', (args) => {
    assertNoArgs('Shutdown', args);
    app.quit();
    return [null, true];
  });

  // Called by the identify overlay renderer when the user presses Escape or
  // clicks anywhere. We close all overlay windows and notify the socket layer.
  Handle('Identify:Close', (args) => {
    assertNoArgs('Identify:Close', args);
    IdentifyOverlay.HandleUserClose();
    return [null, true];
  });

  // Called by the launch countdown overlay renderer when the operator aborts the
  // pending run-on-launch script (Cancel button, Esc, or Shift).
  Handle('LaunchCountdown:Cancel', (args) => {
    assertNoArgs('LaunchCountdown:Cancel', args);
    LaunchCountdownOverlay.HandleUserCancel();
    return [null, true];
  });

  // NOTE: answers with a bare string, not an [error, value] tuple. Pre-existing
  // wire behaviour the renderer depends on (`GetVersion(): Promise<string>`).
  Handle('GetVersion', (args) => {
    assertNoArgs('GetVersion', args);
    return Config.Application.Version;
  });
}

// Resetting the profile and pointing it at a server by hand.
function registerProfileHandlers(): void {
  Handle(
    'Profile:FactoryReset',
    async (args) => {
      assertNoArgs('Profile:FactoryReset', args);
      await ProfileManager.ResetProfileToFactoryDefaults();
      UpdateChannel.Reset();
      // Back to the default (allowed), and nothing left running from before.
      Terminal.CloseAll('disabled');
      Terminal.ResetPreference();
      // The pinned server and this client's key go with the profile.
      ServerTrust.Clear();
      await ScriptManager.DeleteScripts();
      // Take the show's variables with it, including anything exported to the
      // Windows user environment - a factory-reset machine must not keep the
      // previous show's values in its registry.
      await VariableStore.Clear();
      await restartService('factory-reset');
      return [null, true];
    },
    { errorLog: 'Factory reset failed' }
  );

  Handle(
    'Profile:SetManualServer',
    async (args) => {
      const [Host, Port] = args;
      const NormalizedHost = typeof Host === 'string' ? Host.trim() : '';
      if (!NormalizedHost) {
        throw new Error('A server host or IP address is required.');
      }
      const NormalizedPort = Number(Port);
      if (!Number.isInteger(NormalizedPort) || NormalizedPort < 1 || NormalizedPort > 65535) {
        throw new Error('A valid server port between 1 and 65535 is required.');
      }
      await ProfileManager.SetManualServer(NormalizedHost, NormalizedPort);
      await restartService('manual-server-set');
      return [null, true];
    },
    { errorLog: 'Failed to set manual server endpoint' }
  );

  Handle(
    'Profile:ClearManualServer',
    async (args) => {
      assertNoArgs('Profile:ClearManualServer', args);
      await ProfileManager.ClearManualServer();
      await restartService('manual-server-clear');
      return [null, true];
    },
    { errorLog: 'Failed to clear manual server endpoint' }
  );
}

// The update channel and whether the Live Terminal is allowed.
function registerPreferenceHandlers(): void {
  Handle(
    'AppUpdate:SetChannel',
    (args) => {
      const [Channel] = args;
      if (Channel !== 'stable' && Channel !== 'beta') {
        throw new Error('The update channel must be stable or beta.');
      }
      return [null, UpdateChannel.Set(Channel)];
    },
    { errorLog: 'Failed to set the update channel' }
  );

  Handle(
    'Terminal:SetAllowed',
    (args) => {
      const [Allowed] = args;
      if (typeof Allowed !== 'boolean') {
        throw new Error('Live Terminal must be either allowed or not.');
      }
      return [null, Terminal.SetAllowed(Allowed)];
    },
    { errorLog: 'Failed to change the Live Terminal preference' }
  );
}

function registerElevationHandlers(): void {
  // Whoever is at the machine is asked to approve (an administrator's
  // password, or a Windows prompt); the answer is how things stand afterwards.
  Handle(
    'Elevation:Install',
    async (args) => {
      assertNoArgs('Elevation:Install', args);
      return [null, await Elevation.Install()];
    },
    { errorLog: 'Could not install the administrator helper' }
  );

  Handle(
    'Elevation:Remove',
    async (args) => {
      assertNoArgs('Elevation:Remove', args);
      return [null, await Elevation.Remove()];
    },
    { errorLog: 'Could not remove the administrator helper' }
  );
}

function registerUpdateHandlers(): void {
  Handle('AppUpdate:Check', async (args) => {
    assertNoArgs('AppUpdate:Check', args);
    await checkForUpdatesFromRenderer();
    return [null, true];
  });

  Handle(
    'AppUpdate:Install',
    (args) => {
      assertNoArgs('AppUpdate:Install', args);
      installUpdate();
      return [null, true];
    },
    { errorLog: 'App update install failed' }
  );
}

function registerIpcHandlers(): void {
  // Registered in the order they always were.
  registerWindowHandlers();
  registerProfileHandlers();
  registerPreferenceHandlers();
  registerElevationHandlers();
  registerUpdateHandlers();

  Logger.log('IPC handlers registered');
}

export { registerIpcHandlers };
