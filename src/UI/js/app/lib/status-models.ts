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

export interface BadgeModel {
  label: string;
  className: string;
}

/**
 * Every className GetAdoptionBadgeModel can return.
 *
 * The painter has to clear the previous state class before adding the new one, and
 * hard-coding that list at the call site would silently rot the moment a new
 * severity is added here - leaving two colours stacked on one badge.
 */
export const ADOPTION_BADGE_CLASSES = 'bg-primary bg-success bg-danger';

/**
 * Read a recovery status into (normalised state, trimmed message).
 *
 * Shared by the badge and the banner so the two can never disagree about
 * whether the client is connected - which would put a green badge above a red
 * banner.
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
    return { label: 'Pending Adoption', className: 'bg-primary' };
  }

  const { state, message } = readRecovery(Recovery);
  const isConnected = !message || state === 'idle' || state === 'reconnected';

  return isConnected
    ? { label: 'Adopted, Connected', className: 'bg-success' }
    : { label: 'Adopted, Disconnected', className: 'bg-danger' };
}

/** Every className GetServerLinkBadgeModel can return (see ADOPTION_BADGE_CLASSES). */
export const SERVER_LINK_BADGE_CLASSES = 'bg-success bg-ghost';

export interface ServerLinkBadgeModel {
  /** Hidden unless adopted and connected: there is no link to describe otherwise. */
  visible: boolean;
  label: string;
  className: string;
}

/**
 * The badge beside the server endpoint saying whether the connection to it is
 * encrypted. Shown only for an adopted client with a live connection; a server
 * that predates encryption simply reads "Not encrypted".
 */
export function GetServerLinkBadgeModel(
  Profile: ClientProfile | null | undefined,
  Link: ServerLinkStatus | null | undefined
): ServerLinkBadgeModel {
  const Adopted = !!(Profile && Profile.Adopted && Profile.Server);
  if (!Adopted || !Link || Link.Connected !== true) {
    return { visible: false, label: '', className: 'bg-ghost' };
  }
  return Link.Encrypted === true
    ? { visible: true, label: 'Encrypted', className: 'bg-success' }
    : { visible: true, label: 'Not encrypted', className: 'bg-ghost' };
}

export interface ProfileServerModel {
  /** Whether an adopted server endpoint should be shown at all. */
  hasServer: boolean;
  /** Display text for the endpoint badges; empty when hasServer is false. */
  ip: string;
  port: string;
  uuid: string;
}

/**
 * The server endpoint + UUID badges beneath the adoption badge.
 *
 * "Adopted" and "has an endpoint to show" are not the same thing: a profile can
 * be marked adopted with a missing or half-written Server block (a torn write, or
 * a reset mid-flight). Showing a blank endpoint badge in that case reads as
 * "connected to nothing" rather than "no server set", so both conditions are
 * required here. The per-field 'Unknown IP'/'Unknown Port' fallbacks are what the
 * operator sees when the endpoint is present but incomplete.
 */
export function GetProfileServerModel(
  Profile: ClientProfile | null | undefined
): ProfileServerModel {
  const Server = Profile && Profile.Adopted && Profile.Server ? Profile.Server : null;
  const uuid = Profile && Profile.UUID ? String(Profile.UUID) : '';
  if (!Server) {
    return { hasServer: false, ip: '', port: '', uuid };
  }
  return {
    hasServer: true,
    ip: Server.IP ? String(Server.IP) : 'Unknown IP',
    port: Server.Port ? String(Server.Port) : 'Unknown Port',
    uuid,
  };
}

export interface RecoveryBannerModel {
  text: string;
  className: string;
}

/**
 * The recovery banner beneath the badge.
 *
 * Note the deliberate asymmetry with the badge: 'reconnected' counts as
 * connected for the BADGE but still shows its message here, so the operator can
 * see that a recovery happened rather than having it silently vanish.
 */
export function GetServerRecoveryBannerModel(
  Recovery: ServerRecoveryStatus | null | undefined
): RecoveryBannerModel {
  const { state, message } = readRecovery(Recovery);
  const isConnectedState = !message || state === 'idle';
  const text = isConnectedState ? 'Connected to ShowTrak Server.' : message;

  let className: string;
  if (state === 'recoveryfailed') className = 'alert-danger';
  else if (state === 'primaryfailed') className = 'alert-warning';
  else if (state === 'reconnected' || isConnectedState) className = 'alert-success';
  else className = 'alert-info';

  return { text, className };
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

export interface ManualServerModel {
  isManual: boolean;
  host: string;
  port: number;
  statusText: string;
  addClass: string;
  removeClass: string;
}

/**
 * The manual-server panel.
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
      statusText: 'Manual',
      addClass: 'bg-success',
      removeClass: 'bg-secondary',
    };
  }

  return {
    isManual: false,
    host: '',
    port: DEFAULT_SERVER_PORT,
    statusText: 'Not Set',
    addClass: 'bg-secondary',
    removeClass: 'bg-success',
  };
}

/** Every className GetElevationModel can put on its badge. */
export const ELEVATION_BADGE_CLASSES = 'bg-success bg-ghost';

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
  'With the helper installed, ShowTrak Server can run scripts and Live Terminal sessions as administrator on this machine without anybody being asked, over an encrypted connection only. Any program running as this user account can then also get administrator rights without a password.';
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
    badge: On
      ? { label: 'On', className: 'bg-success' }
      : { label: Status ? 'Off' : 'Checking', className: 'bg-ghost' },
    hint: Busy ? 'Waiting for approval on this machine...' : Detail || 'Checking...',
    consequence: Consequence,
    showInstall: ShowInstall,
    showRemove: ShowRemove,
    busy: Busy,
    manualCommand: On ? null : ManualCommand,
  };
}
