// What the connection reports about this machine: the heartbeat, system info and
// network interfaces, USB devices and displays (each change as it happens, the
// full lists on a slow resync), and the monitors that report for themselves.
import type { ClientDisplay } from '@showtrak/protocol';
import type { ShowTrakSocket } from '../../types/socket';
import { CreateLogger } from '../Logger';
import { Manager as OS } from '../OS';
import { Config } from '../Config';
import { Manager as USBMonitorManager } from '../USBMonitor';
import { Manager as DisplayMonitorManager } from '../DisplayMonitor';
import { Manager as ScriptManager } from '../ScriptManager';
import { Manager as NetworkMonitor } from '../NetworkMonitor';
import { Manager as ProcessMonitor } from '../ProcessMonitor';
import { Manager as AudioMonitor } from '../AudioMonitor';
import { Manager as PowerMonitor } from '../PowerMonitor';
import { Manager as TemperatureMonitor } from '../TemperatureMonitor';
import { Manager as StorageMonitor } from '../StorageMonitor';
import { Manager as ServiceMonitor } from '../ServiceMonitor';
import { Manager as ServerCapabilities } from '../ServerCapabilities';
import { DiffByKey, IsEmptyDiff, Wait } from '../Utils';
import { State } from './state';

const Logger = CreateLogger('MainClient');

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

export function clearIntervals(): void {
  if (State.heartbeatInterval) {
    clearInterval(State.heartbeatInterval);
    State.heartbeatInterval = null;
  }
  if (State.sysInfoInterval) {
    clearInterval(State.sysInfoInterval);
    State.sysInfoInterval = null;
  }
  if (State.deviceListInterval) {
    clearInterval(State.deviceListInterval);
    State.deviceListInterval = null;
  }
  if (State.displayListInterval) {
    clearInterval(State.displayListInterval);
    State.displayListInterval = null;
  }
}

async function UpdateDeviceList(): Promise<void> {
  if (!State.Socket || !State.Socket.connected) {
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
  State.Socket.emit('USBDeviceList', DeviceList);
}

/** Release the display identity lookup's resident state, where it has any. */
export function disposeDisplayIdentity(): void {
  try {
    if (typeof DisplayMonitorManager.Dispose === 'function') DisplayMonitorManager.Dispose();
  } catch (_error) {
    Logger.warn('Failed to release display identity lookup');
  }
}

// The USB hotplug watcher runs only while this client is adopted and talking to
// (or trying to reach) its server: an unadopted client has nobody to tell.
export function startUSBWatcher(): void {
  try {
    if (typeof USBMonitorManager.Start === 'function') USBMonitorManager.Start();
  } catch (error) {
    Logger.warn('Failed to start the USB hotplug watcher', error);
  }
}

export function stopUSBWatcher(): void {
  try {
    if (typeof USBMonitorManager.Stop === 'function') USBMonitorManager.Stop();
  } catch (error) {
    Logger.warn('Failed to stop the USB hotplug watcher', error);
  }
}

export function registerUSBListeners(): void {
  if (State.usbListenersRegistered) return;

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
    if (!State.Socket || !State.Socket.connected) {
      Logger.debug('Socket not connected, aborting OnUSBConnect');
      return;
    }
    State.Socket.emit('USBDeviceConnected', Device);
  });

  USBMonitorManager.OnUSBDisconnect((Device) => {
    AudioMonitor.RequestSample();
    StorageMonitor.RequestSample();
    if (!State.Socket || !State.Socket.connected) {
      Logger.debug('Socket not connected, aborting OnUSBDisconnect');
      return;
    }
    State.Socket.emit('USBDeviceDisconnected', Device);
  });

  if (typeof USBMonitorManager.OnUSBTopologyChange === 'function') {
    USBMonitorManager.OnUSBTopologyChange(() => {
      if (State.usbTopologyTimer) clearTimeout(State.usbTopologyTimer);
      State.usbTopologyTimer = setTimeout(() => {
        State.usbTopologyTimer = null;
        void UpdateDeviceList();
      }, USB_TOPOLOGY_RESYNC_DELAY_MS);
      // Never hold the process open waiting to resend a list.
      if (typeof State.usbTopologyTimer.unref === 'function') State.usbTopologyTimer.unref();
    });
  }

  State.usbListenersRegistered = true;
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
  if (!State.Socket || !State.Socket.connected) {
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
    if (Signature !== null && Signature === State.lastDisplaySignature) return;
    if (ServerCapabilities.SupportsDeltas()) {
      const Delta = DiffByKey(
        State.lastDisplayList,
        Payload,
        (Display) => (Display && Display.DisplayID ? String(Display.DisplayID) : null),
        displaySignature
      );
      // A change that produced no diff means every display lacked a usable id;
      // fall through to the full list rather than reporting nothing.
      if (!IsEmptyDiff(Delta)) {
        State.lastDisplaySignature = Signature;
        State.lastDisplayList = Payload;
        State.Socket.emit('DisplayDelta', Delta);
        return;
      }
    }
  }

  State.lastDisplaySignature = Signature;
  State.lastDisplayList = Payload;
  State.Socket.emit('DisplayList', Payload);
}

export function registerDisplayListeners(): void {
  if (State.displayListenersRegistered) return;

  DisplayMonitorManager.OnDisplayChange(async () => {
    if (!State.Socket || !State.Socket.connected) {
      Logger.debug('Socket not connected, aborting OnDisplayChange');
      return;
    }
    await UpdateDisplayList();
  });

  State.displayListenersRegistered = true;
}

/** The reports one connection sends, bound to its socket (see ConnectVia). */
export interface ConnectionTelemetry {
  Heartbeat(): Promise<void>;
  SysInfo(): Promise<void>;
  ReportNetworkInterfaces(): Promise<void>;
}

export function CreateConnectionTelemetry(ActiveSocket: ShowTrakSocket): ConnectionTelemetry {
  async function Heartbeat(): Promise<void> {
    if (!ActiveSocket.connected) return;
    const ScriptsFingerprint = await ScriptManager.GetLastAppliedDeploymentFingerprint();
    ActiveSocket.volatile.emit('Heartbeat', {
      Version: Config.Application.Version,
      Vitals: await OS.GetVitals(),
      ScriptsFingerprint,
    });
  }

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

  return { Heartbeat, SysInfo, ReportNetworkInterfaces };
}

/**
 * The first reports on a fresh connection, a second apart, and then the
 * monitors that report for themselves. The tail of the connect handler.
 *
 * Given up as soon as the connection is not `StillWanted`: one that dropped or
 * was replaced (the switch to TLS, a second or two after the first connection)
 * has a successor doing the same. There is one of each monitor, and it reports
 * to whichever socket it was last given: handed the old one last, it would go on
 * reporting to that for as long as the new connection stood.
 *
 * `ServicesAccepted` settles once the server has said that it takes the machine's
 * services. An older one never does, and they are then not even looked at.
 */
export async function StartTelemetry(
  ActiveSocket: ShowTrakSocket,
  { Heartbeat, SysInfo, ReportNetworkInterfaces }: ConnectionTelemetry,
  StillWanted: () => boolean,
  ServicesAccepted: Promise<void>
): Promise<void> {
  const Next = async (): Promise<boolean> => {
    await Wait(1000);
    return StillWanted();
  };
  Heartbeat();
  if (!(await Next())) return;
  SysInfo();
  if (!(await Next())) return;
  UpdateDeviceList();
  if (!(await Next())) return;
  // Forced: a reconnecting client must resend its list even when the
  // hardware has not changed, because this server may never have seen it.
  UpdateDisplayList(true);
  if (!(await Next())) return;
  ReportNetworkInterfaces();
  try {
    await ProcessMonitor.Start(ActiveSocket);
  } catch (_error) {
    Logger.warn('Failed to start process monitor on connect');
  }
  if (!StillWanted()) return;
  try {
    await NetworkMonitor.Start(ActiveSocket);
  } catch (_error) {
    Logger.warn('Failed to start network monitor on connect');
  }
  if (!StillWanted()) return;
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
  void ServicesAccepted.then(() => {
    if (StillWanted()) return ServiceMonitor.Start(ActiveSocket);
  }).catch(() => {
    Logger.warn('Failed to start service monitor on connect');
  });
}

/** The connection's timers, set once its handlers are in place. */
export function ScheduleTelemetry({ Heartbeat, SysInfo }: ConnectionTelemetry): void {
  State.heartbeatInterval = setInterval(Heartbeat, 1000);

  State.sysInfoInterval = setInterval(SysInfo, 20000);
  // USB and display changes both reach the server as events the moment they
  // happen (libusb hotplug and Electron's screen events respectively), so
  // these full lists are purely a reconciliation channel: they exist to
  // correct drift if an event was missed or the server restarted, not to
  // deliver the news. A minute is frequent enough for that job.
  State.deviceListInterval = setInterval(UpdateDeviceList, FULL_LIST_RESYNC_INTERVAL_MS);
  State.displayListInterval = setInterval(
    () => void UpdateDisplayList(true),
    FULL_LIST_RESYNC_INTERVAL_MS
  );
}
