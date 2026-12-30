// The connection's own events. Connected: the capability probe, the scripts and
// variables, run on launch, then the telemetry. Disconnected: everything that
// belonged to the link stops. A failed attempt: counted, reported, and weighed
// as a reason to change transport.
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as ScriptManager } from '../ScriptManager';
import { Manager as VariableStore } from '../Variables';
import { Manager as NetworkMonitor } from '../NetworkMonitor';
import { Manager as ProcessMonitor } from '../ProcessMonitor';
import { Manager as AudioMonitor } from '../AudioMonitor';
import { Manager as PowerMonitor } from '../PowerMonitor';
import { Manager as TemperatureMonitor } from '../TemperatureMonitor';
import { Manager as StorageMonitor } from '../StorageMonitor';
import { Manager as ServiceMonitor } from '../ServiceMonitor';
import { Manager as ServerCapabilities } from '../ServerCapabilities';
import { Manager as Terminal } from '../Terminal';
import { Manager as RemoteDesktop } from '../RemoteDesktop';
import { ErrorMessage } from '../Utils';
import type { AvailabilityReports } from './live-terminal';
import {
  CatalogOrEmpty,
  CreateScriptResync,
  ReportLaunchFailure,
  RunLaunchSequence,
} from './scripts';
import { AbandonAnswers, HoldBusy, Quietly, State, type Connection } from './state';
import { disposeDisplayIdentity, StartTelemetry, type ConnectionTelemetry } from './telemetry';
import { HandleSecureOffer, NoteTransportFailure } from './transport-switch';

const Logger = CreateLogger('MainClient');

/** The failures worth a warning: the first, then every twelfth (about once a minute). */
export function shouldWarnConnectError(ConsecutiveErrors: number): boolean {
  return ConsecutiveErrors <= 1 || ConsecutiveErrors % 12 === 0;
}

function markConnected(IP: string, Port: number, Encrypted: boolean): void {
  State.consecutiveConnectErrors = 0;
  State.connectFailureReported = false;
  BroadcastManager.emit('MainClientConnectionStatus', {
    State: 'connected',
    IP,
    Port,
    Encrypted,
  });
}

function markConnectionError(IP: string, Port: number, Error: unknown): void {
  State.consecutiveConnectErrors += 1;
  const message = ErrorMessage(Error, 'Unknown connection error');
  BroadcastManager.emit('MainClientConnectionStatus', {
    State: 'connect_error',
    IP,
    Port,
    Error: message,
    ConsecutiveErrors: State.consecutiveConnectErrors,
  });

  if (!State.connectFailureReported && State.consecutiveConnectErrors >= 3) {
    State.connectFailureReported = true;
    BroadcastManager.emit('ServerConnectFailed', {
      IP,
      Port,
      Error: message,
      ConsecutiveErrors: State.consecutiveConnectErrors,
    });
  }
}

/** Register connect, disconnect and connect_error, in that order. */
export function RegisterConnectionEvents(
  Ctx: Connection,
  Reports: AvailabilityReports,
  Telemetry: ConnectionTelemetry
): void {
  RegisterConnect(Ctx, Reports, Telemetry);
  RegisterDisconnect(Ctx, Reports);
  RegisterConnectError(Ctx);
}

function RegisterConnect(
  Ctx: Connection,
  { ReportTerminal, ReportElevation, ReportRemoteDesktop, ReportFileTransfer }: AvailabilityReports,
  Telemetry: ConnectionTelemetry
): void {
  const { Socket: ActiveSocket, IP, Port, Trust, Secure, IsCurrent } = Ctx;
  // Counts the connections made on this socket: it reconnects by itself.
  let Connects = 0;
  ActiveSocket.on('connect', async () => {
    Connects += 1;
    const ThisConnect = Connects;
    Logger.success(`Connected to server successfully (${Secure ? 'encrypted' : 'not encrypted'})`);
    markConnected(IP, Port, Secure);
    State.transportFailures = 0;
    if (Secure) {
      State.upgradeBackoffMs = 0;
      State.upgradeNotBefore = 0;
    }
    // Settles if and when the server says it takes the machine's services: before
    // the telemetry gets to them, or after.
    let AcceptServices = (): void => {};
    const ServicesAccepted = new Promise<void>((Resolve) => (AcceptServices = Resolve));
    // Ask what this server understands before any telemetry goes out. An
    // older server never answers, and everything stays on full lists. The
    // reply also carries the server's encryption offer, if it has one.
    ServerCapabilities.Probe(ActiveSocket, (Capabilities) => {
      // A server that requires encryption serves a plain connection this answer and
      // nothing else (one that lets a client in has deltas, from the release that
      // first made offers). The launch sequence would wait here for good, and hold
      // the switch back: it starts over once encrypted.
      if (!Secure && Capabilities.Secure && !Capabilities.Deltas) State.abandonLaunchSequence?.();
      HandleSecureOffer(Ctx, Capabilities.Secure);
      if (IsCurrent()) ReportLaunchFailure();
      // A server with the Live Terminal is told what this machine offers. An
      // older one never hears of it.
      if (Capabilities.Terminal && IsCurrent()) {
        State.reportTerminalAvailability = ReportTerminal;
        ReportTerminal();
      }
      // And one that can ask for a script to be run as administrator is told
      // whether this machine can do that.
      if (Capabilities.Elevation && IsCurrent()) {
        State.reportElevationAvailability = ReportElevation;
        ReportElevation();
      }
      // And one that can show this machine's screen is told whether it may.
      if (Capabilities.RemoteDesktop && IsCurrent()) {
        State.reportRemoteDesktopAvailability = ReportRemoteDesktop;
        ReportRemoteDesktop();
      }
      // And one that can move files is told what for.
      if (Capabilities.FileTransfer && IsCurrent()) {
        State.reportFileTransferAvailability = ReportFileTransfer;
        ReportFileTransfer();
      }
      if (Capabilities.Services) AcceptServices();
    });
    State.resyncScripts = CreateScriptResync(Ctx);
    ActiveSocket.emit('GetScripts', async (Scripts) => {
      // Which scripts run as administrator is only believed of a catalog
      // that arrived encrypted.
      await ScriptManager.SetScripts(CatalogOrEmpty(Scripts), { Trusted: Secure });
    });
    // Show variables. A server that predates them never acks, which leaves the
    // cached set in place rather than clearing it - the absence of a reply is
    // not the same as "this show has no variables", and wiping a working
    // environment because the server was downgraded would be the worse guess.
    ActiveSocket.emit('GetVariables', async (Payload) => {
      await VariableStore.Set(Payload);
    });
    // Run-on-launch: on the FIRST successful connection this launch, sync
    // scripts + auto-start settings and then run (see RunLaunchSequence).
    // Guarded so reconnects never re-trigger it.
    if (!State.launchSequenceStarted) {
      State.launchSequenceStarted = true;
      // Held as busy so a switch to TLS waits for it, but not for ever: the
      // sequence waits on the server's answers and would never finish if
      // this connection dropped in the middle of it.
      const Release = HoldBusy(60000);
      RunLaunchSequence(ActiveSocket, IP, Port, Trust).finally(Release);
    }
    await StartTelemetry(
      ActiveSocket,
      Telemetry,
      () => IsCurrent() && ActiveSocket.connected && Connects === ThisConnect,
      ServicesAccepted
    );
  });
}

function RegisterDisconnect(
  { Socket: ActiveSocket, IP, Port }: Connection,
  { ReportTerminal, ReportElevation, ReportRemoteDesktop, ReportFileTransfer }: AvailabilityReports
): void {
  ActiveSocket.on('disconnect', () => {
    Logger.warn('Disconnected from server');
    // Drop the change-detection baseline: the next connection starts from a
    // clean slate rather than suppressing an emit the new server never got.
    State.lastDisplaySignature = null;
    State.lastDisplayList = [];
    ServerCapabilities.Reset();
    // What the launch sequence asked on this connection is not answered any more.
    State.abandonLaunchSequence?.();
    AbandonAnswers();
    // A shell never outlives the connection it was opened on: with nobody
    // watching it, it is an unattended open door.
    if (State.reportTerminalAvailability === ReportTerminal) {
      State.reportTerminalAvailability = null;
    }
    if (State.reportElevationAvailability === ReportElevation) {
      State.reportElevationAvailability = null;
    }
    if (State.reportRemoteDesktopAvailability === ReportRemoteDesktop) {
      State.reportRemoteDesktopAvailability = null;
    }
    // A transfer itself has a connection of its own, and goes on.
    if (State.reportFileTransferAvailability === ReportFileTransfer) {
      State.reportFileTransferAvailability = null;
    }
    Quietly(
      () => Terminal.CloseAll('client-disconnected'),
      'Failed to end the Live Terminal session on disconnect'
    );
    Quietly(
      () => RemoteDesktop.CloseAll('client-disconnected'),
      'Failed to end the Remote Desktop session on disconnect'
    );
    BroadcastManager.emit('MainClientConnectionStatus', {
      State: 'disconnected',
      IP,
      Port,
    });
    // Never leave the identify overlay stuck on screen if the link drops.
    BroadcastManager.emit('HideIdentifyOverlay');
    Quietly(() => ProcessMonitor.Stop(), 'Failed to stop process monitor on disconnect');
    Quietly(() => NetworkMonitor.Stop(), 'Failed to stop network monitor on disconnect');
    Quietly(() => AudioMonitor.Stop(), 'Failed to stop audio monitor on disconnect');
    // Stop, not Dispose: the power monitor keeps listening for sleep and wake
    // while disconnected - a suspend is usually what dropped the link - so the
    // first report after reconnecting carries the timestamps.
    Quietly(() => PowerMonitor.Stop(), 'Failed to stop power monitor on disconnect');
    Quietly(() => TemperatureMonitor.Stop(), 'Failed to stop temperature monitor on disconnect');
    Quietly(() => StorageMonitor.Stop(), 'Failed to stop storage monitor on disconnect');
    Quietly(() => ServiceMonitor.Stop(), 'Failed to stop service monitor on disconnect');
    disposeDisplayIdentity();
  });
}

function RegisterConnectError(Ctx: Connection): void {
  const { Socket: ActiveSocket, IP, Port } = Ctx;
  ActiveSocket.on('connect_error', (Error) => {
    // Treat connection failures as link loss for identify UI purposes.
    BroadcastManager.emit('HideIdentifyOverlay');
    markConnectionError(IP, Port, Error);
    // socket.io retries every few seconds for as long as the server is away.
    // The first failure, and one a minute after that, is what the log file
    // needs; the rest is debug detail.
    const Log = shouldWarnConnectError(State.consecutiveConnectErrors) ? Logger.warn : Logger.debug;
    Log.call(
      Logger,
      `Connection error to ${IP}:${Port} (attempt ${State.consecutiveConnectErrors})`,
      Error && Error.message ? Error.message : Error
    );

    NoteTransportFailure(Ctx, Error);
  });
}
