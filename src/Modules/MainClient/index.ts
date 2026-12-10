import { io } from 'socket.io-client';

import type {
  ClientDisplay,
  ScriptCatalogWireEntry,
  SecureTransportOffer,
  TerminalOpenResult,
} from '@showtrak/protocol';
import type { ServerTrustState } from '@showtrak/protocol/client';
import type { ShowTrakSocket } from '../../types/socket';
import { CreateLogger } from '../Logger';
import { Manager as BroadcastManager } from '../Broadcast';
import { Manager as OS } from '../OS';
import { Config } from '../Config';
import { Manager as USBMonitorManager } from '../USBMonitor';
import { Manager as DisplayMonitorManager } from '../DisplayMonitor';
import { Manager as ScriptManager } from '../ScriptManager';
import { Manager as VariableStore } from '../Variables';
import { Manager as NetworkMonitor } from '../NetworkMonitor';
import { Manager as ProcessMonitor } from '../ProcessMonitor';
import { Manager as AudioMonitor } from '../AudioMonitor';
import { Manager as PowerMonitor } from '../PowerMonitor';
import { Manager as TemperatureMonitor } from '../TemperatureMonitor';
import { Manager as StorageMonitor } from '../StorageMonitor';
import { Manager as ProfileManager } from '../ProfileManager';
import { Manager as LaunchConfigManager } from '../LaunchConfig';
import { HandleIdentifyRequests } from '../IdentifyOverlay/requests';
import { CreateOutputStreamer } from '../ScriptManager/output-stream';
import { Manager as ServerCapabilities } from '../ServerCapabilities';
import { Manager as ServerTrust } from '../ServerTrust';
import { Manager as Terminal } from '../Terminal';
import { Manager as Elevation } from '../Elevation';
import {
  DecideOnOffer,
  InitialTransport,
  IsUnreachableError,
  NextUpgradeBackoffMs,
  TRANSPORT_SWITCH_AFTER_FAILURES,
  TransportAfterFailures,
  type Transport,
} from './transport';
import { DiffByKey, ErrorMessage, IsEmptyDiff, ReadIdentityToken, Wait } from '../Utils';

const Logger = CreateLogger('MainClient');

// The GetScripts acknowledgement, kept defensive whatever its declared type: a
// malformed or absent catalog (no argument at all, or not an array) is an empty
// one, never a crash in the code that walks it.
function CatalogOrEmpty(Scripts: ScriptCatalogWireEntry[]): ScriptCatalogWireEntry[] {
  return Array.isArray(Scripts) ? Scripts : [];
}

// The same acknowledgement, for a deploy: null when what arrived is not a
// catalog. A deploy removes the scripts a catalog no longer has, and an answer
// that went wrong must not read as "the server has no scripts".
function CatalogOrNull(Scripts: ScriptCatalogWireEntry[]): ScriptCatalogWireEntry[] | null {
  return Array.isArray(Scripts) ? Scripts : null;
}

// Cadence of the full USB / display list resyncs. See the comment at the
// setInterval calls for why these are a reconciliation channel rather than the
// primary signal.
const FULL_LIST_RESYNC_INTERVAL_MS = 60000;

// After USB devices come or go, re-send the full list once things settle. The
// connect/disconnect events only cover devices WebUSB can open, so this is how
// a device whose driver failed on plug-in, or one moved to another port, reaches
// the server promptly rather than at the next minute's resync. Debounced, so
// plugging in a hub sends one list, not one per port.
const USB_TOPOLOGY_RESYNC_DELAY_MS = 2000;

let Socket: ShowTrakSocket | null = null;
// The connection, when it is the encrypted one: what `IsEncrypted` goes by.
let SecureSocket: ShowTrakSocket | null = null;
let heartbeatInterval: NodeJS.Timeout | null = null;
let sysInfoInterval: NodeJS.Timeout | null = null;
let deviceListInterval: NodeJS.Timeout | null = null;
let displayListInterval: NodeJS.Timeout | null = null;
let usbListenersRegistered = false;
let usbTopologyTimer: NodeJS.Timeout | null = null;
let displayListenersRegistered = false;
let lastDisplaySignature: string | null = null;
// Last display list actually reported, and so the baseline the next delta is
// computed against. Cleared on disconnect along with the signature.
let lastDisplayList: ClientDisplay[] = [];
let consecutiveConnectErrors = 0;
let connectFailureReported = false;

// --- Transport (TLS or plain HTTP; see ./transport for the rules) ---------------
// Failures on the current transport while the server was reachable. Separate
// from consecutiveConnectErrors, which counts every failure and drives recovery.
let transportFailures = 0;
// After a switch to TLS did not work out, when the next one may be tried.
let upgradeBackoffMs = 0;
let upgradeNotBefore = 0;
let upgradeRetryTimer: NodeJS.Timeout | null = null;
let upgradeInFlight = false;
// Work that must not be cut off by swapping the connection underneath it: a
// script run, a deployment, the run-on-launch sequence. Each answers the server
// on the socket it started on.
let busyWork = 0;

/** Mark work in progress. Returns the (idempotent) release; MaxMs releases it regardless. */
function HoldBusy(MaxMs = 0): () => void {
  busyWork += 1;
  let Released = false;
  let Timer: NodeJS.Timeout | null = null;
  const Release = () => {
    if (Released) return;
    Released = true;
    if (Timer) clearTimeout(Timer);
    busyWork = Math.max(0, busyWork - 1);
  };
  if (MaxMs > 0) {
    Timer = setTimeout(Release, MaxMs);
    if (typeof Timer.unref === 'function') Timer.unref();
  }
  return Release;
}

function clearUpgradeRetry(): void {
  if (upgradeRetryTimer) {
    clearTimeout(upgradeRetryTimer);
    upgradeRetryTimer = null;
  }
}

function noteUpgradeFailure(): void {
  upgradeBackoffMs = NextUpgradeBackoffMs(upgradeBackoffMs);
  upgradeNotBefore = Date.now() + upgradeBackoffMs;
}
// Run-on-launch fires at most once per client process, on the first successful
// connection. This module-level flag survives reconnects/service restarts (the
// module instance is cached for the process lifetime), so it never re-runs.
let launchSequenceStarted = false;

// Tells the connected server what Live Terminal this machine offers. Set by the
// live connection once the server has said it has the feature, and cleared when
// that connection drops.
let reportTerminalAvailability: (() => void) | null = null;
// Fetches the scripts again over the connection in use (see ConnectVia). Null
// while there is none.
let resyncScripts: (() => Promise<void>) | null = null;
// How long the server is given to send its catalog when asked for it again.
const RESYNC_CATALOG_TIMEOUT_MS = 20000;
// The same for running things as administrator (see ../Elevation).
let reportElevationAvailability: (() => void) | null = null;

// The preference changed in the config window, or more was learnt about the
// shells this machine has: tell the server now, rather than leaving it to
// offer a terminal that would be refused, or to miss one that is there.
if (BroadcastManager && typeof BroadcastManager.on === 'function') {
  for (const Event of ['TerminalPreferenceChanged', 'TerminalAvailabilityChanged'] as const) {
    BroadcastManager.on(Event, () => {
      if (reportTerminalAvailability) reportTerminalAvailability();
    });
  }
  // The administrator helper was installed or removed (or is now known to be
  // there): the server hears, and so does its list of shells, which gains or
  // loses the administrator's.
  BroadcastManager.on('ElevationChanged', () => {
    if (reportElevationAvailability) reportElevationAvailability();
    if (reportTerminalAvailability) reportTerminalAvailability();
  });
}

// When the identify overlay is dismissed locally (esc/click), tell the server
// so it can clear identify state and stop the tile pulsing. Guarded for unit
// tests that provide a partial BroadcastManager mock.
if (BroadcastManager && typeof BroadcastManager.on === 'function') {
  BroadcastManager.on('IdentifyStoppedByUser', () => {
    if (Socket && Socket.connected) Socket.emit('IdentifyStopped');
  });
}

function clearIntervals(): void {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  if (sysInfoInterval) {
    clearInterval(sysInfoInterval);
    sysInfoInterval = null;
  }
  if (deviceListInterval) {
    clearInterval(deviceListInterval);
    deviceListInterval = null;
  }
  if (displayListInterval) {
    clearInterval(displayListInterval);
    displayListInterval = null;
  }
}

/**
 * Run one step of a teardown. A step that throws is logged, and never stops the
 * steps after it.
 */
function Quietly(Step: () => unknown, Failure: string): void {
  try {
    Step();
  } catch (_error) {
    Logger.warn(Failure);
  }
}

/** The failures worth a warning: the first, then every twelfth (about once a minute). */
export function shouldWarnConnectError(ConsecutiveErrors: number): boolean {
  return ConsecutiveErrors <= 1 || ConsecutiveErrors % 12 === 0;
}

function markConnected(IP: string, Port: number, Encrypted: boolean): void {
  consecutiveConnectErrors = 0;
  connectFailureReported = false;
  BroadcastManager.emit('MainClientConnectionStatus', {
    State: 'connected',
    IP,
    Port,
    Encrypted,
  });
}

function markConnectionError(IP: string, Port: number, Error: unknown): void {
  consecutiveConnectErrors += 1;
  const message = ErrorMessage(Error, 'Unknown connection error');
  BroadcastManager.emit('MainClientConnectionStatus', {
    State: 'connect_error',
    IP,
    Port,
    Error: message,
    ConsecutiveErrors: consecutiveConnectErrors,
  });

  if (!connectFailureReported && consecutiveConnectErrors >= 3) {
    connectFailureReported = true;
    BroadcastManager.emit('ServerConnectFailed', {
      IP,
      Port,
      Error: message,
      ConsecutiveErrors: consecutiveConnectErrors,
    });
  }
}

async function UpdateDeviceList(): Promise<void> {
  if (!Socket || !Socket.connected) {
    Logger.debug('Socket not connected, aborting UpdateDeviceList');
    return;
  }
  const [Err, DeviceList] = await USBMonitorManager.GetUSBDevices();
  // A failed enumeration is NOT an empty bus. The server replaces its state from
  // this list, so sending [] here would read as every device being unplugged
  // and raise a disconnect alert for each monitored one. Skip the send and let
  // the next resync (or topology change) report the real list. A genuinely
  // empty list, without an error, is still sent below.
  if (Err || !Array.isArray(DeviceList)) {
    Logger.error('Error getting USB devices; skipping this report:', Err || 'no device list');
    return;
  }
  Socket.emit('USBDeviceList', DeviceList);
}

/** Release the display identity lookup's resident state, where it has any. */
function disposeDisplayIdentity(): void {
  try {
    if (typeof DisplayMonitorManager.Dispose === 'function') DisplayMonitorManager.Dispose();
  } catch (_error) {
    Logger.warn('Failed to release display identity lookup');
  }
}

// The USB hotplug watcher runs only while this client is adopted and talking to
// (or trying to reach) its server: an unadopted client has nobody to tell.
function startUSBWatcher(): void {
  try {
    if (typeof USBMonitorManager.Start === 'function') USBMonitorManager.Start();
  } catch (error) {
    Logger.warn('Failed to start the USB hotplug watcher', error);
  }
}

function stopUSBWatcher(): void {
  try {
    if (typeof USBMonitorManager.Stop === 'function') USBMonitorManager.Stop();
  } catch (error) {
    Logger.warn('Failed to stop the USB hotplug watcher', error);
  }
}

function registerUSBListeners(): void {
  if (usbListenersRegistered) return;

  // The connect/disconnect events are the real-time signal: the server applies
  // each one to its connected list incrementally. A full list used to be sent
  // straight after every event as well, which meant plugging in a hub emitted
  // one complete device list per port; the periodic resync below covers drift.
  USBMonitorManager.OnUSBConnect((Device) => {
    // Nearly every professional audio interface arrives over USB, so a hotplug
    // is the cue to look at the audio stack now rather than at the next poll.
    AudioMonitor.RequestSample();
    // A USB drive is mounted a moment after it enumerates.
    StorageMonitor.RequestSample();
    if (!Socket || !Socket.connected) {
      Logger.debug('Socket not connected, aborting OnUSBConnect');
      return;
    }
    Socket.emit('USBDeviceConnected', Device);
  });

  USBMonitorManager.OnUSBDisconnect((Device) => {
    AudioMonitor.RequestSample();
    StorageMonitor.RequestSample();
    if (!Socket || !Socket.connected) {
      Logger.debug('Socket not connected, aborting OnUSBDisconnect');
      return;
    }
    Socket.emit('USBDeviceDisconnected', Device);
  });

  if (typeof USBMonitorManager.OnUSBTopologyChange === 'function') {
    USBMonitorManager.OnUSBTopologyChange(() => {
      if (usbTopologyTimer) clearTimeout(usbTopologyTimer);
      usbTopologyTimer = setTimeout(() => {
        usbTopologyTimer = null;
        void UpdateDeviceList();
      }, USB_TOPOLOGY_RESYNC_DELAY_MS);
      // Never hold the process open waiting to resend a list.
      if (typeof usbTopologyTimer.unref === 'function') usbTopologyTimer.unref();
    });
  }

  usbListenersRegistered = true;
}

/** Everything about a display the server stores, so any change is reported. */
function displaySignature(Display: ClientDisplay): string {
  try {
    return JSON.stringify(Display);
  } catch (_error) {
    return String(Display && Display.DisplayID);
  }
}

/**
 * Report the display topology.
 *
 * `Force` sends the full list unconditionally and is what the periodic resync
 * and the on-connect report use - the full list is the authority the server
 * replaces its state from. Otherwise this reports the change only:
 *
 *  - against a server that supports deltas, as a `DisplayDelta`;
 *  - against an older one, as a full `DisplayList`, exactly as before.
 *
 * Either way nothing is sent when nothing we report has changed.
 * `display-metrics-changed` fires for changes that do not affect this payload at
 * all - the dock auto-hiding moves every display's workArea, for one - so an
 * unconditional emit turned routine desktop activity into traffic from every
 * client on the rig.
 */
async function UpdateDisplayList(Force = false): Promise<void> {
  if (!Socket || !Socket.connected) {
    Logger.debug('Socket not connected, aborting UpdateDisplayList');
    return;
  }
  const [Err, DisplayList] = await DisplayMonitorManager.GetDisplays();
  // As with USB: a failed read is not "no displays". Reporting [] would tell the
  // server every display was unplugged, so skip the send entirely - and leave
  // the change-check baseline alone, so the next good read is still compared
  // against what the server last heard.
  if (Err || !Array.isArray(DisplayList)) {
    Logger.error('Error getting displays; skipping this report:', Err || 'no display list');
    return;
  }
  const Payload = DisplayList;
  let Signature: string | null;
  try {
    Signature = JSON.stringify(Payload);
  } catch (_error) {
    Signature = null; // Unserialisable payload: fall through and always emit.
  }

  if (!Force) {
    if (Signature !== null && Signature === lastDisplaySignature) return;
    if (ServerCapabilities.SupportsDeltas()) {
      const Delta = DiffByKey(
        lastDisplayList,
        Payload,
        (Display) => (Display && Display.DisplayID ? String(Display.DisplayID) : null),
        displaySignature
      );
      // A change that produced no diff means every display lacked a usable id;
      // fall through to the full list rather than reporting nothing.
      if (!IsEmptyDiff(Delta)) {
        lastDisplaySignature = Signature;
        lastDisplayList = Payload;
        Socket.emit('DisplayDelta', Delta);
        return;
      }
    }
  }

  lastDisplaySignature = Signature;
  lastDisplayList = Payload;
  Socket.emit('DisplayList', Payload);
}

function registerDisplayListeners(): void {
  if (displayListenersRegistered) return;

  DisplayMonitorManager.OnDisplayChange(async () => {
    if (!Socket || !Socket.connected) {
      Logger.debug('Socket not connected, aborting OnDisplayChange');
      return;
    }
    await UpdateDisplayList();
  });

  displayListenersRegistered = true;
}

// Run-on-launch orchestration (client side). Runs at most once per process,
// after the first successful connection. Ensures the script catalog (metadata +
// files on disk) and the auto-start settings are up to date with the server,
// then hands off to the main process to show the countdown and execute. Any
// accidental repeat is a no-op thanks to launchSequenceStarted + the main-side
// LaunchActionsHandled guard.
async function RunLaunchSequence(
  ActiveSocket: ShowTrakSocket,
  IP: string,
  Port: number,
  Trust: ServerTrustState | null
): Promise<void> {
  try {
    // 1. Fetch the auto-start settings fresh from the server (single source of
    // truth - the client keeps no local copy). If nothing is configured, stop
    // here so we don't needlessly re-sync scripts on every launch.
    const LaunchConfig = await new Promise<unknown>((resolve) => {
      ActiveSocket.emit('GetLaunchConfig', (Result) => resolve(Result));
    });
    const Normalized = LaunchConfigManager.Normalize(LaunchConfig);
    if (!Normalized.ScriptID) return;

    // 2. A launch script is configured: ensure the catalog + files are current
    // on disk before we run it.
    const Scripts = await new Promise<ScriptCatalogWireEntry[] | null>((resolve) => {
      ActiveSocket.emit('GetScripts', (Result) => resolve(CatalogOrNull(Result)));
    });
    try {
      // The pinned server only on an encrypted connection; a plain one calls
      // this exactly as it always has.
      await ScriptManager.DownloadScripts(IP, Port, Scripts, ...(Trust ? [{ Trust }] : []));
    } catch (Err) {
      // A partial deployment failure shouldn't abort launch; the main-side
      // runnable check will skip the specific script if its file is missing.
      Logger.warn(`Run-on-launch: script sync reported issues: ${(Err as Error).message}`);
    }

    // 3. Refresh show variables BEFORE handing off. The connect handler asks for
    // these too, but that request races this sequence, and losing the race means
    // the auto-start script runs against whatever was cached at the last
    // shutdown. Awaiting here makes the launch script see the same values a
    // server-dispatched run would.
    await new Promise<void>((resolve) => {
      let Settled = false;
      const Finish = () => {
        if (Settled) return;
        Settled = true;
        resolve();
      };
      // A server too old to answer never calls back, so this must not be the
      // thing that stops a show machine from running its launch script. The
      // cached values (or none) are used instead.
      const Timer = setTimeout(() => {
        Logger.warn('Run-on-launch: variable fetch timed out; using cached values');
        Finish();
      }, 5000);
      if (typeof Timer.unref === 'function') Timer.unref();
      ActiveSocket.emit('GetVariables', async (Payload) => {
        clearTimeout(Timer);
        await VariableStore.Set(Payload);
        Finish();
      });
    });

    // 4. Hand off to the main process: countdown + execution. The config is
    // passed in the event payload - nothing is written to disk.
    Logger.log(
      'Run-on-launch: scripts + variables + settings synced, handing off to launch action'
    );
    BroadcastManager.emit('RunLaunchAction', Normalized);
  } catch (Err) {
    Logger.error('Run-on-launch sequence failed', Err);
  }
}

export const Manager = {
  /**
   * Whether this client is, at this moment, connected to its server over an
   * encrypted connection: the one held to the pinned certificate, and up.
   */
  IsEncrypted(): boolean {
    return Socket !== null && Socket === SecureSocket && Socket.connected === true;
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
    disposeDisplayIdentity();
    stopUSBWatcher();
    clearUpgradeRetry();
    reportTerminalAvailability = null;
    reportElevationAvailability = null;
    Quietly(
      () => Terminal.CloseAll('client-disconnected'),
      'Failed to end the Live Terminal session during termination'
    );
    if (Socket) {
      Socket.disconnect();
      Socket = null;
      SecureSocket = null;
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
    consecutiveConnectErrors = 0;
    connectFailureReported = false;
    transportFailures = 0;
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

    if (Socket) {
      Socket.disconnect();
    }

    registerUSBListeners();
    registerDisplayListeners();
    startUSBWatcher();

    // Create a Socket.IO client instance
    Socket = io(`${Secure ? 'https' : 'http'}://${IP}:${Port}`, {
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
    const ActiveSocket: ShowTrakSocket = Socket;
    SecureSocket = Secure ? ActiveSocket : null;
    const IsCurrent = () => ActiveSocket === Socket;

    // Replace this connection with one on the other transport.
    const SwitchTransport = (Next: Transport, Why: string) => {
      if (!IsCurrent()) return;
      Logger.log(`Reconnecting over ${Next === 'secure' ? 'TLS' : 'plain HTTP'}: ${Why}`);
      transportFailures = 0;
      Manager.ConnectVia(UUID, IP, Port, Next).catch((Err) =>
        Logger.error('Failed to change transport', Err)
      );
    };

    // Wait for anything that answers the server on this socket to finish, so a
    // script result or the launch sequence is not lost in the changeover.
    // False if the connection was replaced in the meantime.
    const WaitUntilIdle = async (): Promise<boolean> => {
      while (busyWork > 0) {
        await Wait(1000);
        if (!IsCurrent()) return false;
      }
      return IsCurrent();
    };

    // Tell the server the gap that follows is a changeover, not an outage, and
    // give the message a moment to be acknowledged before the socket closes.
    const AnnounceHandoff = (): Promise<void> =>
      new Promise((resolve) => {
        if (!ActiveSocket.connected) return resolve();
        const Timer = setTimeout(resolve, 1000);
        ActiveSocket.emit('SecureHandoff', () => {
          clearTimeout(Timer);
          resolve();
        });
      });

    // Pin what the server offered (if it is not pinned already), check that it
    // really answers TLS with it, and only then give up this connection.
    const TryUpgrade = async (Offer: SecureTransportOffer) => {
      if (upgradeInFlight || !IsCurrent()) return;
      const WaitMs = upgradeNotBefore - Date.now();
      if (WaitMs > 0) {
        clearUpgradeRetry();
        upgradeRetryTimer = setTimeout(() => {
          upgradeRetryTimer = null;
          TryUpgrade(Offer).catch(() => {});
        }, WaitMs);
        if (typeof upgradeRetryTimer.unref === 'function') upgradeRetryTimer.unref();
        return;
      }
      upgradeInFlight = true;
      try {
        const Candidate = ServerTrust.Prepare(Offer, { ServerIdentity: ExpectedServerIdentity });
        if (!Candidate) return;
        const Answers = await ServerTrust.Probe(IP, Port, Candidate);
        if (!IsCurrent()) return;
        if (!Answers) {
          noteUpgradeFailure();
          Logger.warn(
            `The server offered an encrypted connection but did not answer one; staying on plain HTTP and retrying in ${Math.round(upgradeBackoffMs / 1000)}s`
          );
          upgradeInFlight = false;
          TryUpgrade(Offer).catch(() => {});
          return;
        }
        ServerTrust.Save(Candidate);
        if (!(await WaitUntilIdle())) return;
        await AnnounceHandoff();
        SwitchTransport('secure', 'the server offered an encrypted connection');
      } finally {
        upgradeInFlight = false;
      }
    };

    // An encryption offer from the server: the capability reply's `Secure`, or
    // a `SecurePolicy` push when the operator changes the setting.
    const HandleSecureOffer = (Offer: SecureTransportOffer | null | undefined) => {
      if (!IsCurrent()) return;
      const Action = DecideOnOffer(Current, ServerTrust.Get(), Offer);
      switch (Action.Kind) {
        case 'none':
          return;
        case 'refuse':
          Logger.warn(`Ignoring an encryption offer: ${Action.Reason}`);
          return;
        case 'policy':
          ServerTrust.SetRequired(Action.Required);
          return;
        case 'repin':
          // Takes effect from the next connection; this one is already verified.
          ServerTrust.Pin(Offer, { KeepKey: true });
          ServerTrust.SetRequired(Action.Required);
          return;
        case 'step-down':
          ServerTrust.Suspend();
          WaitUntilIdle()
            .then(async (Idle) => {
              if (!Idle) return;
              await AnnounceHandoff();
              SwitchTransport('plain', 'the server switched client encryption off');
            })
            .catch(() => {});
          return;
        case 'upgrade':
          // `Offer` is non-null here: DecideOnOffer only upgrades on a certificate.
          if (Offer) TryUpgrade(Offer).catch((Err) => Logger.warn('Upgrade to TLS failed', Err));
          return;
      }
    };

    ActiveSocket.on('SecurePolicy', (Offer) => HandleSecureOffer(Offer));

    // --- Live Terminal (see ../Terminal) -------------------------------------
    const ReportTerminal = () => {
      if (!IsCurrent() || !ActiveSocket.connected) return;
      ActiveSocket.emit('TerminalAvailability', Terminal.Availability(Secure));
    };

    // Whether things can be run as administrator here (see ../Elevation).
    const ReportElevation = () => {
      if (!IsCurrent() || !ActiveSocket.connected) return;
      ActiveSocket.emit('ElevationAvailability', Elevation.Availability(Secure));
    };

    ActiveSocket.on('TerminalOpen', (Request, Callback) => {
      const Answer = (Result: TerminalOpenResult): void => {
        if (typeof Callback === 'function') Callback(Result);
      };
      const Refuse = (Err: unknown): void =>
        Answer({ Ok: false, Error: ErrorMessage(Err, 'The shell did not start') });
      let Result: ReturnType<typeof Terminal.Open>;
      try {
        Result = Terminal.Open(Request, Secure, {
          Output: (SessionID, Data) => {
            if (ActiveSocket.connected) ActiveSocket.emit('TerminalOutput', SessionID, Data);
          },
          Exit: (SessionID, Info) => {
            if (ActiveSocket.connected) ActiveSocket.emit('TerminalExit', SessionID, Info);
          },
        });
      } catch (Err) {
        Refuse(Err);
        return;
      }
      // Answered at once, or - for a shell the administrator helper starts -
      // once the helper has it running.
      if (Result instanceof Promise) Result.then(Answer, Refuse);
      else Answer(Result);
    });
    ActiveSocket.on('TerminalInput', (SessionID, Data) => Terminal.Input(SessionID, Data));
    ActiveSocket.on('TerminalResize', (SessionID, Cols, Rows) =>
      Terminal.Resize(SessionID, Cols, Rows)
    );
    ActiveSocket.on('TerminalAck', (SessionID, Chars) => Terminal.Ack(SessionID, Chars));
    ActiveSocket.on('TerminalClose', (SessionID) => Terminal.Close(SessionID));

    ActiveSocket.on('connect', async () => {
      Logger.success(
        `Connected to server successfully (${Secure ? 'encrypted' : 'not encrypted'})`
      );
      markConnected(IP, Port, Secure);
      transportFailures = 0;
      if (Secure) {
        upgradeBackoffMs = 0;
        upgradeNotBefore = 0;
      }
      // Ask what this server understands before any telemetry goes out. An
      // older server never answers, and everything stays on full lists. The
      // reply also carries the server's encryption offer, if it has one.
      ServerCapabilities.Probe(ActiveSocket, (Capabilities) => {
        HandleSecureOffer(Capabilities.Secure);
        // A server with the Live Terminal is told what this machine offers. An
        // older one never hears of it.
        if (Capabilities.Terminal && IsCurrent()) {
          reportTerminalAvailability = ReportTerminal;
          ReportTerminal();
        }
        // And one that can ask for a script to be run as administrator is told
        // whether this machine can do that.
        if (Capabilities.Elevation && IsCurrent()) {
          reportElevationAvailability = ReportElevation;
          ReportElevation();
        }
      });
      // How the script runner has the scripts fetched again when a script it
      // is about to run as administrator is not what the server has: the
      // catalog as it is now, then every file that differs, exactly as Deploy
      // Scripts does. Over this connection, so from the pinned server when it
      // is encrypted.
      resyncScripts = () =>
        new Promise<void>((Resolve, Reject) => {
          if (!IsCurrent() || !ActiveSocket.connected) {
            Reject(new Error('not connected to the server'));
            return;
          }
          const Release = HoldBusy(120000);
          let Settled = false;
          const Timer = setTimeout(() => {
            if (Settled) return;
            Settled = true;
            Release();
            Reject(new Error('the server did not send its scripts in time'));
          }, RESYNC_CATALOG_TIMEOUT_MS);
          ActiveSocket.emit('GetScripts', async (Scripts) => {
            if (Settled) return;
            Settled = true;
            clearTimeout(Timer);
            try {
              await ScriptManager.DownloadScripts(
                IP,
                Port,
                CatalogOrNull(Scripts),
                ...(Trust ? [{ Trust }] : [])
              );
              Resolve();
            } catch (Err) {
              Reject(Err instanceof Error ? Err : new Error(String(Err)));
            } finally {
              Release();
            }
          });
        });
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
      if (!launchSequenceStarted) {
        launchSequenceStarted = true;
        // Held as busy so a switch to TLS waits for it, but not for ever: the
        // sequence waits on the server's answers and would never finish if
        // this connection dropped in the middle of it.
        const Release = HoldBusy(60000);
        RunLaunchSequence(ActiveSocket, IP, Port, Trust).finally(Release);
      }
      Heartbeat();
      await Wait(1000);
      SysInfo();
      await Wait(1000);
      UpdateDeviceList();
      await Wait(1000);
      // Forced: a reconnecting client must resend its list even when the
      // hardware has not changed, because this server may never have seen it.
      UpdateDisplayList(true);
      await Wait(1000);
      ReportNetworkInterfaces();
      try {
        await ProcessMonitor.Start(ActiveSocket);
      } catch (_error) {
        Logger.warn('Failed to start process monitor on connect');
      }
      try {
        await NetworkMonitor.Start(ActiveSocket);
      } catch (_error) {
        Logger.warn('Failed to start network monitor on connect');
      }
      // Not awaited: on Windows the first sample compiles the Core Audio shim,
      // which can take a couple of seconds, and nothing after this waits on it.
      AudioMonitor.Start(ActiveSocket).catch(() => {
        Logger.warn('Failed to start audio monitor on connect');
      });
      // Not awaited either: both answer within a moment, but on Windows the
      // first sample starts a PowerShell host, and the WMI temperature query can
      // take a few seconds on a machine without LibreHardwareMonitor.
      PowerMonitor.Start(ActiveSocket).catch(() => {
        Logger.warn('Failed to start power monitor on connect');
      });
      TemperatureMonitor.Start(ActiveSocket).catch(() => {
        Logger.warn('Failed to start temperature monitor on connect');
      });
      // Not awaited: diskutil (macOS) and the Storage module (Windows) take a
      // moment on the first sample.
      StorageMonitor.Start(ActiveSocket).catch(() => {
        Logger.warn('Failed to start storage monitor on connect');
      });
    });

    ActiveSocket.on('disconnect', () => {
      Logger.warn('Disconnected from server');
      // Drop the change-detection baseline: the next connection starts from a
      // clean slate rather than suppressing an emit the new server never got.
      lastDisplaySignature = null;
      lastDisplayList = [];
      ServerCapabilities.Reset();
      // A shell never outlives the connection it was opened on: with nobody
      // watching it, it is an unattended open door.
      if (reportTerminalAvailability === ReportTerminal) reportTerminalAvailability = null;
      if (reportElevationAvailability === ReportElevation) reportElevationAvailability = null;
      Quietly(
        () => Terminal.CloseAll('client-disconnected'),
        'Failed to end the Live Terminal session on disconnect'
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
      disposeDisplayIdentity();
    });

    ActiveSocket.on('connect_error', (Error) => {
      // Treat connection failures as link loss for identify UI purposes.
      BroadcastManager.emit('HideIdentifyOverlay');
      markConnectionError(IP, Port, Error);
      // socket.io retries every few seconds for as long as the server is away.
      // The first failure, and one a minute after that, is what the log file
      // needs; the rest is debug detail.
      const Log = shouldWarnConnectError(consecutiveConnectErrors) ? Logger.warn : Logger.debug;
      Log.call(
        Logger,
        `Connection error to ${IP}:${Port} (attempt ${consecutiveConnectErrors})`,
        Error && Error.message ? Error.message : Error
      );

      // A server that is not there says nothing about which transport to use.
      if (!IsCurrent() || IsUnreachableError(Error)) return;
      transportFailures += 1;
      const Next = TransportAfterFailures(Current, ServerTrust.Get(), transportFailures);
      if (Next === Current) {
        // Said once per connection, when it has failed often enough to mean
        // something: this is what a replaced server machine looks like from
        // here, and the log is where whoever comes to look will read it.
        if (Current === 'secure' && transportFailures === TRANSPORT_SWITCH_AFTER_FAILURES) {
          Logger.warn(
            `Something answers at ${IP}:${Port}, but not with the certificate this client pinned. ` +
              "Staying off it. If the server machine was replaced, import the old server's identity on the new one " +
              '(save menu > Import Server Identity); otherwise reset this client and adopt it again.'
          );
        }
        return;
      }
      SwitchTransport(Next, 'plain HTTP is failing');
    });

    ActiveSocket.on('UpdateSoftware', async (RequestID) => {
      Logger.log('Received UpdateSoftware request');
      BroadcastManager.emit('UpdateSoftware', async (Err) => {
        Logger.log(`UpdateSoftware callback executed for RequestID: ${RequestID}`);
        ActiveSocket.emit('ScriptExecutionResponse', RequestID, Err);
      });
    });

    ActiveSocket.on('UpdateSoftwareFromLAN', async (RequestID, Payload = {}) => {
      Logger.log('Received UpdateSoftwareFromLAN request');
      BroadcastManager.emit(
        'UpdateSoftwareFromLAN',
        {
          FeedURL: `http://${IP}:${Port}${Payload && Payload.FeedPath ? Payload.FeedPath : '/updates/client/latest/'}`,
          ReleaseVersion: Payload && Payload.ReleaseVersion ? Payload.ReleaseVersion : null,
        },
        (Progress = 0, StatusText = '') => {
          if (!ActiveSocket.connected) return;
          ActiveSocket.emit('ScriptExecutionProgress', RequestID, Progress, StatusText);
        },
        async (Err) => {
          Logger.log(`UpdateSoftwareFromLAN callback executed for RequestID: ${RequestID}`);
          if (!ActiveSocket.connected) return;
          ActiveSocket.emit('ScriptExecutionResponse', RequestID, Err || null);
        }
      );
    });

    ActiveSocket.on('DeleteScripts', async (RequestID) => {
      const Release = HoldBusy();
      try {
        await ScriptManager.DeleteScripts();
        // The server only sends this when tearing the client's deployment down, so
        // the show's variables go too - otherwise an unadopted machine keeps them
        // in its Windows environment forever.
        await VariableStore.Clear();
        ActiveSocket.emit('ScriptExecutionResponse', RequestID, null);
      } catch (Err) {
        Logger.error('Failed to delete scripts', Err);
        if (ActiveSocket.connected) {
          ActiveSocket.emit(
            'ScriptExecutionResponse',
            RequestID,
            Err instanceof Error ? Err.message : String(Err)
          );
        }
      } finally {
        Release();
      }
    });

    ActiveSocket.on('UpdateScripts', async (RequestID) => {
      // Capped: the catalog is waited for, and would never come if this
      // connection dropped first.
      const Release = HoldBusy(120000);
      try {
        ActiveSocket.emit('GetScripts', async (Scripts) => {
          try {
            await ScriptManager.DownloadScripts(
              IP,
              Port,
              CatalogOrNull(Scripts),
              ...(Trust ? [{ Trust }] : [])
            );
            ActiveSocket.emit('ScriptExecutionResponse', RequestID, null);
          } catch (Err) {
            const Message =
              Err && (Err as Error).message
                ? (Err as Error).message
                : String(Err || 'Failed to deploy scripts');
            Logger.error('UpdateScripts failed during download', Message);
            ActiveSocket.emit('ScriptExecutionResponse', RequestID, Message);
          } finally {
            Release();
          }
        });
      } catch (Err) {
        Release();
        const Message =
          Err && (Err as Error).message
            ? (Err as Error).message
            : String(Err || 'Failed to deploy scripts');
        Logger.error('UpdateScripts failed before download', Message);
        ActiveSocket.emit('ScriptExecutionResponse', RequestID, Message);
      }
    });

    ActiveSocket.on('Unadopt', async (Info) => {
      BroadcastManager.emit('ServerAdoptionRejected', {
        IP,
        Port,
        Reason: Info && Info.Reason ? String(Info.Reason) : null,
        ServerIdentity: ReadIdentityToken(Info) || null,
      });
    });

    // Pushed whenever a variable definition or this client's overrides change.
    ActiveSocket.on('SetVariables', async (Payload) => {
      await VariableStore.Set(Payload);
    });

    ActiveSocket.on('ExecuteScript', async (RequestID, ScriptID, Variables, Options) => {
      // A server that knows about running as administrator says which it wants
      // with every run. An older one says nothing, and the script's own
      // setting in the catalog decides.
      const Elevated =
        Options && typeof Options === 'object' && typeof Options.Elevated === 'boolean'
          ? Options.Elevated
          : null;
      Logger.log(
        `Received ExecuteScript for RequestID: ${RequestID}, ScriptID: ${ScriptID}` +
          (Elevated ? ' (as administrator)' : '')
      );
      // Relay per-stage progress back to the server so the operator's execution
      // panel can fill a progress bar / show a running spinner for this client.
      const ReportProgress = (Progress = 0, StatusText = '') => {
        if (!ActiveSocket.connected) return;
        ActiveSocket.emit('ScriptExecutionProgress', RequestID, Progress, StatusText);
      };
      // Stream the console only to a server that shows it (older servers
      // would drop the event). Flushed before the result so the server's
      // console is complete when it records the outcome.
      const Output = ServerCapabilities.SupportsExecutionOutput()
        ? CreateOutputStreamer((Chunks, Truncated) => {
            if (!ActiveSocket.connected) return;
            ActiveSocket.emit('ScriptExecutionOutput', RequestID, Chunks, Truncated);
          })
        : null;
      const Release = HoldBusy();
      let Err: Awaited<ReturnType<typeof ScriptManager.Execute>>[0];
      let Success: Awaited<ReturnType<typeof ScriptManager.Execute>>[1];
      try {
        [Err, Success] = await ScriptManager.Execute(
          RequestID,
          ScriptID,
          ReportProgress,
          VariableStore.Adopt(Variables),
          Output ? (Stream, Text) => Output.Write(Stream, Text) : null,
          { Elevated, Encrypted: Secure }
        );
      } finally {
        // Released before the result goes out: by then nothing else is owed.
        Release();
      }
      if (Output) Output.Close();
      if (Err) {
        Logger.error(`Error executing script: ${Err}`);
        ActiveSocket.emit('ScriptExecutionResponse', RequestID, Err, null);
      } else {
        Logger.success(`Script executed successfully: ${RequestID} ${ScriptID}`);
        ActiveSocket.emit('ScriptExecutionResponse', RequestID, null, Success);
      }
    });

    // Identify mode: show a full-screen overlay so an operator can locate this
    // machine. The overlay windows live in the main process (IdentifyOverlay).
    HandleIdentifyRequests(ActiveSocket);

    // Remote level/mute control from the server. The ack is the server's only
    // answer, so it is sent on every path - including a malformed request.
    ActiveSocket.on('SetAudioLevel', async (Request, Callback) => {
      let Result: { Success: boolean; Error: string | null };
      try {
        Result = await AudioMonitor.SetLevel(Request);
      } catch (Err) {
        Result = { Success: false, Error: ErrorMessage(Err, 'Audio level change failed') };
      }
      if (typeof Callback === 'function') Callback(Result);
    });

    async function Heartbeat(): Promise<void> {
      if (!ActiveSocket.connected) return;
      const ScriptsFingerprint = await ScriptManager.GetLastAppliedDeploymentFingerprint();
      ActiveSocket.volatile.emit('Heartbeat', {
        Version: Config.Application.Version,
        Vitals: await OS.GetVitals(),
        ScriptsFingerprint,
      });
    }
    heartbeatInterval = setInterval(Heartbeat, 1000);

    async function SysInfo(): Promise<void> {
      if (!ActiveSocket.connected) return;
      const [MacError, MacAddresses] = await OS.GetMacAddresses();
      if (MacError) {
        Logger.error(MacError);
        return;
      }
      ActiveSocket.emit('SystemInfo', {
        Hostname: OS.Hostname,
        OperatingSystem: OS.OperatingSystem,
        MacAddresses: MacAddresses ?? {},
      });
    }

    sysInfoInterval = setInterval(SysInfo, 20000);
    // USB and display changes both reach the server as events the moment they
    // happen (libusb hotplug and Electron's screen events respectively), so
    // these full lists are purely a reconciliation channel: they exist to
    // correct drift if an event was missed or the server restarted, not to
    // deliver the news. A minute is frequent enough for that job.
    deviceListInterval = setInterval(UpdateDeviceList, FULL_LIST_RESYNC_INTERVAL_MS);
    displayListInterval = setInterval(
      () => void UpdateDisplayList(true),
      FULL_LIST_RESYNC_INTERVAL_MS
    );

    // Network Interfaces Reporting (initial snapshot)
    async function ReportNetworkInterfaces(): Promise<void> {
      if (!ActiveSocket.connected) {
        Logger.warn('Socket not connected, aborting ReportNetworkInterfaces');
        return;
      }
      const [Err, Interfaces] = await OS.GetNetworkInterfaces();
      if (Err) {
        Logger.error('Error getting network interfaces:', Err);
        return;
      }
      ActiveSocket.emit('NetworkInterfaces', Interfaces || []);
    }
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
      resyncScripts ? resyncScripts() : Promise.reject(new Error('not connected to the server'))
  );
}
