import { io } from 'socket.io-client';

import type { ShowTrakSocket } from '../../types/socket';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ScriptManager } from '../ScriptManager';
import { Manager as NetworkMonitor } from '../NetworkMonitor';
import { Manager as ProcessMonitor } from '../ProcessMonitor';
import { Manager as AudioMonitor } from '../AudioMonitor';
import { Manager as PowerMonitor } from '../PowerMonitor';
import { Manager as TemperatureMonitor } from '../TemperatureMonitor';
import { Manager as StorageMonitor } from '../StorageMonitor';
import { Manager as ServiceMonitor } from '../ServiceMonitor';
import { Manager as ProfileManager } from '../ProfileManager';
import { Manager as ServerTrust } from '../ServerTrust';
import { Manager as Terminal } from '../Terminal';
import { Manager as RemoteDesktop } from '../RemoteDesktop';
import { Manager as Files } from '../Files';
import { Manager as FileTransfer } from '../FileTransfer';
import { InitialTransport, type Transport } from './transport';
import { ReadIdentityToken } from '../Utils';
// The connection is split by concern: what it keeps between events (./state),
// what it reports (./telemetry), switching transport (./transport-switch), the
// Live Terminal (./live-terminal), Remote Desktop (./remote-desktop), its own
// events (./lifecycle), the scripts (./scripts) and the server's commands
// (./commands).
import { AbandonAnswers, Quietly, State, type Connection } from './state';
import {
  clearIntervals,
  CreateConnectionTelemetry,
  disposeDisplayIdentity,
  registerDisplayListeners,
  registerUSBListeners,
  ScheduleTelemetry,
  startUSBWatcher,
  stopUSBWatcher,
} from './telemetry';
import { clearUpgradeRetry, HandleSecureOffer } from './transport-switch';
import { RegisterLiveTerminal } from './live-terminal';
import { RegisterRemoteDesktop } from './remote-desktop';
import { RegisterFileTransfer } from './file-transfer';
import { RegisterConnectionEvents } from './lifecycle';
import { RegisterServerCommands } from './commands';
import { ReportLaunchFailure } from './scripts';

export { shouldWarnConnectError } from './lifecycle';

const Logger = CreateLogger('MainClient');

// The preference changed in the config window, or more was learnt about the
// shells this machine has: tell the server now, rather than leaving it to
// offer a terminal that would be refused, or to miss one that is there.
if (BroadcastManager && typeof BroadcastManager.on === 'function') {
  for (const Event of ['TerminalPreferenceChanged', 'TerminalAvailabilityChanged'] as const) {
    BroadcastManager.on(Event, () => {
      if (State.reportTerminalAvailability) State.reportTerminalAvailability();
    });
  }
  // The administrator helper was installed or removed (or is now known to be
  // there): the server hears, and so does its list of shells, which gains or
  // loses the administrator's.
  BroadcastManager.on('ElevationChanged', () => {
    if (State.reportElevationAvailability) State.reportElevationAvailability();
    if (State.reportTerminalAvailability) State.reportTerminalAvailability();
  });
  // The same for this machine's screen: the preference, a permission, the
  // desktop service.
  const FilesChanged = () => {
    if (State.reportFileTransferAvailability) State.reportFileTransferAvailability();
    FileTransfer.Recheck();
    Files.Recheck();
  };
  BroadcastManager.on('RemoteDesktopChanged', () => {
    if (State.reportRemoteDesktopAvailability) State.reportRemoteDesktopAvailability();
    // Whoever may control it may send it files.
    FilesChanged();
  });
  BroadcastManager.on('FileManagementChanged', FilesChanged);
}

// When the identify overlay is dismissed locally (esc/click), tell the server
// so it can clear identify state and stop the tile pulsing. Guarded for unit
// tests that provide a partial BroadcastManager mock.
if (BroadcastManager && typeof BroadcastManager.on === 'function') {
  BroadcastManager.on('IdentifyStoppedByUser', () => {
    if (State.Socket && State.Socket.connected) State.Socket.emit('IdentifyStopped');
  });
  BroadcastManager.on('LaunchScriptFailed', (Failure) => {
    State.unreportedLaunchFailure = Failure;
    ReportLaunchFailure();
  });
}

export const Manager = {
  /**
   * Whether this client is, at this moment, connected to its server over an
   * encrypted connection: the one held to the pinned certificate, and up.
   */
  IsEncrypted(): boolean {
    return (
      State.Socket !== null &&
      State.Socket === State.SecureSocket &&
      State.Socket.connected === true
    );
  },

  async Terminate(): Promise<void> {
    clearIntervals();
    try {
      await ProcessMonitor.Stop();
    } catch (_error) {
      Logger.warn('Failed to stop process monitor during termination');
    }
    try {
      await NetworkMonitor.Stop();
    } catch (_error) {
      Logger.warn('Failed to stop network monitor during termination');
    }
    Quietly(() => AudioMonitor.Stop(), 'Failed to stop audio monitor during termination');
    // Dispose rather than Stop: a teardown also detaches their Electron
    // powerMonitor listeners, which survive an ordinary disconnect (see
    // PowerMonitor) but must not survive into the next Init and be added twice.
    Quietly(() => PowerMonitor.Dispose(), 'Failed to stop power monitor during termination');
    Quietly(
      () => TemperatureMonitor.Dispose(),
      'Failed to stop temperature monitor during termination'
    );
    Quietly(() => StorageMonitor.Stop(), 'Failed to stop storage monitor during termination');
    Quietly(() => ServiceMonitor.Stop(), 'Failed to stop service monitor during termination');
    disposeDisplayIdentity();
    stopUSBWatcher();
    clearUpgradeRetry();
    State.reportTerminalAvailability = null;
    State.reportElevationAvailability = null;
    State.reportRemoteDesktopAvailability = null;
    State.reportFileTransferAvailability = null;
    Quietly(
      () => Terminal.CloseAll('client-disconnected'),
      'Failed to end the Live Terminal session during termination'
    );
    Quietly(
      () => RemoteDesktop.CloseAll('client-disconnected'),
      'Failed to end the Remote Desktop session during termination'
    );
    if (State.Socket) {
      State.Socket.disconnect();
      State.Socket = null;
      State.SecureSocket = null;
      Logger.log('MainClientManager terminated.');
    } else {
      Logger.log('No active socket to terminate.');
    }
  },

  /**
   * Connect to the adopted server: over TLS when its certificate is pinned,
   * over plain HTTP otherwise (see ./transport).
   */
  async Init(UUID: string, IP: string, Port: number): Promise<void> {
    State.consecutiveConnectErrors = 0;
    State.connectFailureReported = false;
    State.transportFailures = 0;
    return Manager.ConnectVia(UUID, IP, Port, InitialTransport(ServerTrust.Get()));
  },

  /**
   * Open the connection on a given transport, replacing the current one. Init
   * picks the transport to start on; the connection itself asks for this again
   * when it has reason to change (an offer from the server, or TLS failing).
   */
  async ConnectVia(UUID: string, IP: string, Port: number, Requested: Transport): Promise<void> {
    clearIntervals();
    clearUpgradeRetry();

    const Profile = await ProfileManager.GetProfile();
    const ExpectedServerIdentity = ReadIdentityToken(Profile && Profile.Server);
    // TLS needs a pin to hold the server to; without one there is only plain.
    const Trust = Requested === 'secure' ? ServerTrust.Get() : null;
    const Secure = !!Trust;
    const Current: Transport = Secure ? 'secure' : 'plain';

    if (State.Socket) {
      State.Socket.disconnect();
    }
    // One that never got as far as connecting says nothing when it goes.
    State.abandonLaunchSequence?.();
    AbandonAnswers();

    registerUSBListeners();
    registerDisplayListeners();
    startUSBWatcher();

    // Create a Socket.IO client instance
    State.Socket = io(`${Secure ? 'https' : 'http'}://${IP}:${Port}`, {
      autoConnect: true,
      transports: ['websocket'],
      query: {
        UUID: UUID,
        Adopted: true,
        ...(ExpectedServerIdentity ? { ExpectedServerIdentity } : {}),
      },
      // Over TLS: accept the pinned certificate only, and present this client's
      // key (in `auth`, which travels inside the encrypted connection, unlike
      // the query string of the opening request).
      ...(Trust ? { ...ServerTrust.TlsOptions(Trust), auth: { ClientKey: Trust.ClientKey } } : {}),
    });

    // Handlers below are bound to THIS socket instance. Capturing it locally
    // (rather than reading the module-level `Socket`, which a later Init would
    // have replaced) keeps each handler emitting on the connection it belongs
    // to, and gives the compiler a non-null value to work with inside closures.
    const ActiveSocket: ShowTrakSocket = State.Socket;
    State.SecureSocket = Secure ? ActiveSocket : null;
    const Ctx: Connection = {
      IP,
      Port,
      Socket: ActiveSocket,
      Trust,
      Secure,
      Current,
      ExpectedServerIdentity,
      IsCurrent: () => ActiveSocket === State.Socket,
      Reconnect: (Next) => Manager.ConnectVia(UUID, IP, Port, Next),
    };
    const Telemetry = CreateConnectionTelemetry(ActiveSocket);

    // The handlers, registered in the order they always were.
    ActiveSocket.on('SecurePolicy', (Offer) => HandleSecureOffer(Ctx, Offer));
    const Reports = {
      ...RegisterLiveTerminal(Ctx),
      ...RegisterRemoteDesktop(Ctx),
      ...RegisterFileTransfer(Ctx),
    };
    RegisterConnectionEvents(Ctx, Reports, Telemetry);
    RegisterServerCommands(Ctx);

    ScheduleTelemetry(Telemetry);
  },
};

// A script is only run as administrator while this client is on an encrypted
// connection to its server. This is how the script runner finds out, for the
// runs nobody on a connection asked for as well (the tray, run on launch).
// Guarded for unit tests that provide a partial ScriptManager mock.
if (ScriptManager && typeof ScriptManager.UseConnection === 'function') {
  ScriptManager.UseConnection(
    () => Manager.IsEncrypted(),
    () =>
      State.resyncScripts
        ? State.resyncScripts()
        : Promise.reject(new Error('not connected to the server'))
  );
}
