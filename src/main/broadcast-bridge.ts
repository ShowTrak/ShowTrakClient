// Broadcast bus -> main-process actions.
//
// Everything the socket layer and the monitors need the main process to DO
// arrives as a BroadcastManager event, and this is the single place those are
// wired to their handlers. Previously these ten subscriptions were scattered
// through main.ts between unrelated function definitions, which made it hard to
// see what the main process actually reacts to.
//
// Registered once, from main.ts. Deliberately registered at import-of-main time
// rather than inside whenReady: the socket layer can emit before the app is
// ready, and dropping a ServerConnectFailed would strand the client.

import type { ServerAdoptionRejectedInfo } from '../types/client';

import { CreateLogger } from '../Modules/Logger';
import { Manager as BroadcastManager } from '../Modules/Broadcast';
import { Manager as IdentifyOverlay } from '../Modules/IdentifyOverlay';
import { Manager as ProfileManager } from '../Modules/ProfileManager';
import { Manager as Elevation } from '../Modules/Elevation';
import { Manager as RemoteDesktop } from '../Modules/RemoteDesktop';
import { ReadIdentityToken } from '../Modules/Utils';
import { PushToRenderer } from './renderer-bus';
import { refreshTrayContextMenu, setTrayRemoteDesktopActive, setTrayTerminalActive } from './tray';
import { RunLaunchActions } from './launch-actions';
import { sendRecoveryStatus } from './recovery-status';
import { noteServerLink } from './server-link-status';
import {
  getPendingRecoveryCandidate,
  clearRecoveryRetryTimer,
  handlePrimaryFailure,
  isRecoveryInProgress,
} from './recovery';
import { restartService, restartServiceAfter } from './service-lifecycle';
import { RejectionBackoff } from './rejection-backoff';
import { handleRemoteLanUpdateRequest, handleRemoteUpdateRequest } from './app-updater';

const Logger = CreateLogger('BroadcastBridge');

// Restarts after a different server rejected us (see rejection-backoff.ts).
const IdentityMismatchBackoff = new RejectionBackoff();

// A server rejecting our adoption is ambiguous, and the three branches below are
// the disambiguation:
//
//  1. A DIFFERENT server identity rejected us - ignore it and restart. On a
//     shared LAN, honouring this would let any other ShowTrak server unadopt our
//     clients.
//  2. The candidate we are mid-recovery against rejected us - let the recovery
//     state machine handle it (it is waiting on exactly this).
//  3. Our own server rejected us - genuinely unadopted; reset to pending.
async function onServerAdoptionRejected(Info: ServerAdoptionRejectedInfo): Promise<void> {
  const Profile = await ProfileManager.GetProfile();
  const ExpectedServerIdentity = ReadIdentityToken(Profile && Profile.Server);
  const RejectedByIdentity = ReadIdentityToken(Info);

  if (
    ExpectedServerIdentity &&
    RejectedByIdentity &&
    ExpectedServerIdentity !== RejectedByIdentity
  ) {
    // Retried on a backoff: the same address will usually reject us again, and
    // restarting at once looped as fast as the network allowed.
    const DelayMs = IdentityMismatchBackoff.NextDelayMs();
    sendRecoveryStatus({
      State: 'RecoveryFailed',
      Message: `Ignoring adoption rejection from a different server identity. Retrying in ${Math.ceil(DelayMs / 1000)}s.`,
    });
    restartServiceAfter('server-identity-mismatch', DelayMs);
    return;
  }

  const Candidate = getPendingRecoveryCandidate();
  if (isRecoveryInProgress() && Candidate) {
    if (Candidate.IP === Info.IP && Number(Candidate.Port) === Number(Info.Port)) {
      sendRecoveryStatus({
        State: 'RecoveryFailed',
        Message: 'Discovered server rejected adoption identity.',
      });
      return;
    }
  }

  Logger.warn('Server rejected client adoption; resetting profile to pending adoption state.');
  clearRecoveryRetryTimer();
  await ProfileManager.ResetAdoption();
  await restartService('server-unadopt');
}

function registerBroadcastBridge(): void {
  BroadcastManager.on('ReinitializeService', async () => {
    await restartService('external-reinitialize');
  });

  // MainClient fires this once per launch after the first successful connection
  // (with scripts + auto-start settings already refreshed). RunLaunchActions is
  // self-guarded, so any accidental repeat is a no-op.
  BroadcastManager.on('RunLaunchAction', (Config) => {
    RunLaunchActions(Config);
  });

  BroadcastManager.on('ShowIdentifyOverlay', (Payload) => {
    try {
      IdentifyOverlay.Show(Payload);
    } catch (Err) {
      Logger.error('Failed to show identify overlay', Err);
    }
  });

  BroadcastManager.on('HideIdentifyOverlay', () => {
    try {
      IdentifyOverlay.Hide();
    } catch (Err) {
      Logger.error('Failed to hide identify overlay', Err);
    }
  });

  BroadcastManager.on('ServerConnectFailed', async (Info) => {
    await handlePrimaryFailure(Info);
  });

  BroadcastManager.on('ServerAdoptionRejected', async (Info) => {
    await onServerAdoptionRejected(Info);
  });

  BroadcastManager.on('MainClientConnectionStatus', (Info) => {
    noteServerLink(Info);
    if (!Info || Info.State !== 'connected') return;
    const Candidate = getPendingRecoveryCandidate();
    if (!isRecoveryInProgress() || !Candidate) {
      sendRecoveryStatus({ State: 'idle', Message: '' });
      return;
    }

    if (Candidate.IP === Info.IP && Number(Candidate.Port) === Number(Info.Port)) {
      // Keep explicit state during candidate validation window.
      sendRecoveryStatus({
        State: 'ValidatingIdentity',
        Message: `Validating discovered server at ${Info.IP}:${Info.Port}…`,
      });
    }
  });

  BroadcastManager.on('ProfileUpdated', async (Profile) => {
    PushToRenderer('SetProfile', Profile);
  });

  BroadcastManager.on('ProcessMonitorStatus', async (Status) => {
    PushToRenderer('ProcessMonitorStatus', Status || { State: 'unknown' });
  });

  BroadcastManager.on('ScriptsUpdated', () => {
    refreshTrayContextMenu();
  });

  BroadcastManager.on('TerminalSessionsChanged', (Count) => {
    refreshTrayContextMenu();
    setTrayTerminalActive(Count > 0);
  });

  BroadcastManager.on('RemoteDesktopSessionsChanged', (Count) => {
    refreshTrayContextMenu();
    setTrayRemoteDesktopActive(Count > 0);
  });

  // The preference, a permission or the desktop service changed: the config
  // window shows it. (The socket layer tells the server, on its own
  // subscription.)
  BroadcastManager.on('RemoteDesktopChanged', () => {
    PushToRenderer('RemoteDesktopStatus', RemoteDesktop.Status());
  });

  // Whether things here can run as administrator changed: the config window
  // and the tray menu show it. (The socket layer tells the server, on its own
  // subscription.)
  BroadcastManager.on('ElevationChanged', () => {
    PushToRenderer('ElevationStatus', Elevation.Status());
    refreshTrayContextMenu();
  });

  BroadcastManager.on('UpdateSoftware', async (Callback) => {
    await handleRemoteUpdateRequest(Callback);
  });

  BroadcastManager.on('UpdateSoftwareFromLAN', async (Payload, ProgressCallback, Callback) => {
    await handleRemoteLanUpdateRequest(Payload, ProgressCallback, Callback);
  });

  Logger.log('Broadcast bridge registered');
}

export { registerBroadcastBridge };
