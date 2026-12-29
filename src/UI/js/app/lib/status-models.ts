// Pure status derivations for the client config window.
//
// Extracted from main.ts so the rules that decide what the operator sees on a
// client machine can be tested without a DOM. Each function takes plain state
// and returns a plain model; main.ts keeps the DOM code that paints it.
//
// This window is often the ONLY thing a venue tech looks at on a client PC. If
// it says "Adopted, Connected" while the socket is down, or hides an
// application-monitoring permission failure, the machine looks healthy while
// silently not doing its job.

import type {
  AppUpdateStatus,
  ClientProfile,
  ElevationStatus,
  ProcessMonitorStatus,
  ServerLinkStatus,
  ServerRecoveryStatus,
} from '@showtrak/protocol/client';

export const DEFAULT_SERVER_PORT = 3000;

/**
 * What a state means, painted as the colour of the dot beside it (the
 * `data-tone` attribute; index.css gives each its colour). One value replaces
 * the last, so two colours can never end up stacked on one state.
 */
export type Tone = 'ok' | 'info' | 'danger' | 'muted';

export interface BadgeModel {
  label: string;
  tone: Tone;
}

/**
 * Read a recovery status into (normalised state, trimmed message).
 *
 * Shared by the badge and the message under it so the two can never disagree
 * about whether the client is connected.
 */
function readRecovery(Status: ServerRecoveryStatus | null | undefined): {
  state: string;
  message: string;
} {
  const state = String(Status && Status.State ? Status.State : 'idle').toLowerCase();
  const message = Status && typeof Status.Message === 'string' ? Status.Message.trim() : '';
  return { state, message };
}

/**
 * The adoption badge: the headline status of this client.
 *
 * Unadopted outranks everything - a client with no server cannot be connected
 * to one, whatever a stale recovery status says.
 */
export function GetAdoptionBadgeModel(
  Profile: ClientProfile | null | undefined,
  Recovery: ServerRecoveryStatus | null | undefined
): BadgeModel {
  if (!Profile || !Profile.Adopted || !Profile.Server) {
    return { label: 'Pending Adoption', tone: 'info' };
  }

  const { state, message } = readRecovery(Recovery);
  const isConnected = !message || state === 'idle' || state === 'reconnected';

  return isConnected
    ? { label: 'Adopted, Connected', tone: 'ok' }
    : { label: 'Adopted, Disconnected', tone: 'danger' };
}

/**
 * Whether the connection to the server is encrypted, or "-" while there is no
 * connection to describe. A server that predates encryption reads "Off".
 */
export function GetServerLinkText(
  Profile: ClientProfile | null | undefined,
  Link: ServerLinkStatus | null | undefined
): string {
  const Adopted = !!(Profile && Profile.Adopted && Profile.Server);
  if (!Adopted || !Link || Link.Connected !== true) return '-';
  return Link.Encrypted === true ? 'On' : 'Off';
}

export interface ProfileServerModel {
  /** The adopted server's address, or that there is none. */
  server: string;
  uuid: string;
}

/**
 * The adopted server's address, and this client's ID.
 *
 * "Adopted" and "has an address to show" are not the same thing: a profile can
 * be marked adopted with a missing or half-written Server block (a torn write, or
 * a reset mid-flight). Showing a blank address in that case reads as "connected
 * to nothing" rather than "no server set", so both conditions are required here,
 * and an address that is present but incomplete says which part is missing.
 */
export function GetProfileServerModel(
  Profile: ClientProfile | null | undefined
): ProfileServerModel {
  const Server = Profile && Profile.Adopted && Profile.Server ? Profile.Server : null;
  const uuid = Profile && Profile.UUID ? String(Profile.UUID) : '';
  if (!Server) return { server: 'No Server Set', uuid };
  // An IPv6 address needs its brackets, or its last group reads as the port.
  const Host = Server.IP ? String(Server.IP) : 'Unknown IP';
  const Address = Host.includes(':') && !Host.startsWith('[') ? `[${Host}]` : Host;
  return { server: `${Address}:${Server.Port ? String(Server.Port) : 'Unknown Port'}`, uuid };
}

/**
 * The line under the status saying what the client is doing about it, or null
 * when the status says it all (adopted, connected and nothing to report).
 *
 * Note the deliberate asymmetry with the badge: 'reconnected' counts as
 * connected for the BADGE but still shows its message here, so the operator can
 * see that a recovery happened rather than having it silently vanish.
 */
export function GetServerStatusMessage(
  Profile: ClientProfile | null | undefined,
  Recovery: ServerRecoveryStatus | null | undefined
): string | null {
  const { state, message } = readRecovery(Recovery);
  if (message && state !== 'idle') return message;
  const Adopted = !!(Profile && Profile.Adopted && Profile.Server);
  return Adopted ? null : 'Waiting to be adopted in ShowTrak Server.';
}

export interface ProcessMonitorWarningModel {
  visible: boolean;
  text: string;
}

/**
 * The application-monitoring warning.
 *
 * Only shown for the two states the operator can act on. macOS in particular
 * needs an explicit permission grant, and without this warning the client
 * reports an empty application list forever while looking perfectly healthy -
 * so every critical-application alert silently stops working.
 */
export function GetProcessMonitorWarningModel(
  Status: ProcessMonitorStatus | null | undefined
): ProcessMonitorWarningModel {
  const state = String(Status && Status.State ? Status.State : 'unknown').toLowerCase();
  const message = Status && typeof Status.Message === 'string' ? Status.Message.trim() : '';

  if (state === 'permission_denied' || state === 'error') {
    return {
      visible: true,
      text:
        message ||
        'Application monitoring is unavailable. Check system permissions for ShowTrak Client.',
    };
  }
  return { visible: false, text: '' };
}

/**
 * The status line for the app updater, or null when the payload says nothing.
 *
 * Null means "leave the panel alone" rather than "clear it" - a malformed push
 * must not wipe a message the operator is mid-way through reading.
 */
export function GetAppUpdateStatusText(Payload: AppUpdateStatus | null | undefined): string | null {
  if (!Payload || typeof Payload !== 'object') return null;

  const State = Payload.state || 'none';
  switch (State) {
    case 'checking':
      return 'Checking for updates…';
    case 'available': {
      const Version =
        (Payload.info && (Payload.info.version || Payload.info.tag)) || 'Update available';
      return `Update available: ${Version}. Downloading…`;
    }
    case 'downloading': {
      const Percent = Payload.percent ? Math.floor(Payload.percent) : 0;
      return `Downloading update… ${Percent}%`;
    }
    case 'downloaded':
      return 'Update downloaded. Restarting to apply…';
    case 'installing':
      return 'Installing update…';
    case 'installed':
      return 'Update installed. Restarting…';
    case 'none':
      return 'No updates available.';
    case 'error':
      return `Update error: ${Payload.error || 'Unknown error'}`;
    default:
      return null;
  }
}

/** How far a download has got, 0 to 100, or null when nothing is downloading. */
export function GetAppUpdatePercent(Payload: AppUpdateStatus | null | undefined): number | null {
  if (!Payload || typeof Payload !== 'object' || Payload.state !== 'downloading') return null;
  const Percent = Math.floor(Number(Payload.percent) || 0);
  return Math.min(100, Math.max(0, Percent));
}

export interface ManualServerModel {
  isManual: boolean;
  host: string;
  port: number;
}

/**
 * The server address entered by hand, where there is one.
 *
 * A manual endpoint is the only way a client on a routed or VLAN'd network can
 * reach its server, since mDNS cannot cross the boundary - so whether one is
 * set has to be unambiguous on screen.
 */
export function GetManualServerModel(Profile: ClientProfile | null | undefined): ManualServerModel {
  const Manual = Profile && Profile.ManualServer ? Profile.ManualServer : null;

  if (Manual && Manual.Host) {
    return {
      isManual: true,
      host: String(Manual.Host),
      port: Number(Manual.Port) || DEFAULT_SERVER_PORT,
    };
  }

  return { isManual: false, host: '', port: DEFAULT_SERVER_PORT };
}

/** An address typed into the Address fields: usable, or why it is not. */
export type ManualServerEntry =
  { ok: true; host: string; port: number } | { ok: false; error: string };

/** Read the Address fields. A port left empty means the default one. */
export function ReadManualServerEntry(HostText: string, PortText: string): ManualServerEntry {
  const host = HostText.trim();
  const portText = PortText.trim();
  if (!host) return { ok: false, error: 'Enter the server IP address or hostname.' };
  const port = portText ? Number(portText) : DEFAULT_SERVER_PORT;
  if (!/^\d*$/.test(portText) || port < 1 || port > 65535) {
    return { ok: false, error: 'Enter a valid port between 1 and 65535.' };
  }
  return { ok: true, host, port };
}

export interface ElevationModel {
  badge: BadgeModel;
  /** Where things stand, in one line. */
  hint: string;
  /**
   * What having the helper installed means for this machine, said before
   * anybody installs it and for as long as it is there. Null when there is
   * nothing to install or remove.
   */
  consequence: string | null;
  showInstall: boolean;
  showRemove: boolean;
  /** Both buttons are held while the system is asking for approval. */
  busy: boolean;
  /** A command to run as administrator instead, where there is one. */
  manualCommand: string | null;
}

const ELEVATION_INSTALL_CONSEQUENCE =
  'With the helper installed, ShowTrak Server can run scripts and Live Terminal sessions as administrator on this machine without anybody being asked, over an encrypted connection only. ShowTrak Client can also see services that are hidden from this account. Any program running as this user account can then also get administrator rights without a password.';
const ELEVATION_INSTALLED_CONSEQUENCE =
  'While the helper is installed, any program running as this user account can get administrator rights without a password.';

/**
 * The "Run as Administrator" section.
 *
 * What installing the helper gives away is said in plain words next to the
 * button that does it: it is the one setting in this window that changes how
 * well the machine itself is protected.
 */
export function GetElevationModel(Status: ElevationStatus | null | undefined): ElevationModel {
  const Mode =
    Status && (Status.Mode === 'native' || Status.Mode === 'helper') ? Status.Mode : 'none';
  const Detail = Status && typeof Status.Detail === 'string' ? Status.Detail.trim() : '';
  const Busy = !!(Status && Status.Busy);
  const ManualCommand =
    Status && typeof Status.ManualCommand === 'string' && Status.ManualCommand.trim()
      ? Status.ManualCommand
      : null;
  const CanInstall = !!(Status && Status.CanInstall);
  const CanRemove = !!(Status && Status.CanRemove);
  const On = Mode !== 'none';
  // Busy holds the buttons where they were: the status sent while waiting has
  // both switched off, and a section that loses its button reads as broken.
  const ShowInstall = !On && (CanInstall || (Busy && ManualCommand !== null));
  const ShowRemove = Mode === 'helper' && (CanRemove || Busy);
  let Consequence: string | null = null;
  if (ShowRemove) Consequence = ELEVATION_INSTALLED_CONSEQUENCE;
  else if (!On && (ShowInstall || ManualCommand !== null)) {
    Consequence = ELEVATION_INSTALL_CONSEQUENCE;
  }
  return {
    badge: On ? { label: 'On', tone: 'ok' } : { label: Status ? 'Off' : 'Checking', tone: 'muted' },
    hint: Busy ? 'Waiting for approval on this machine...' : Detail || 'Checking...',
    consequence: Consequence,
    showInstall: ShowInstall,
    showRemove: ShowRemove,
    busy: Busy,
    manualCommand: On ? null : ManualCommand,
  };
}
