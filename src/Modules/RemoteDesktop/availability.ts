// Whether this machine's screen can be seen and controlled, and what is said
// about it: to the server (`RemoteDesktopAvailability`), when a request is
// refused, and in the config window. Plain decisions over facts somebody else
// has gathered (./machine), so every combination can be tested anywhere.
import type {
  RemoteDesktopAvailability,
  RemoteDesktopControlBlock,
  RemoteDesktopMode,
  RemoteDesktopSecureDesktop,
  RemoteDesktopUnavailableReason,
} from '@showtrak/protocol';
import type { RemoteDesktopSetupStep } from '@showtrak/protocol/client';

/**
 * What Remote Desktop is set to until somebody chooses: off where it takes an
 * approval at the machine, so that once it is on, it works.
 */
const DEFAULT_MODES: Partial<Record<NodeJS.Platform, RemoteDesktopMode>> = {
  darwin: 'off',
  win32: 'off',
  linux: 'control',
};

export function DefaultMode(Platform: NodeJS.Platform): RemoteDesktopMode {
  return DEFAULT_MODES[Platform] ?? 'off';
}

export interface MachineFacts {
  Platform: NodeJS.Platform;
  /** macOS: its version. */
  MacVersion?: string | null;
  /** Linux: what the desktop session is. `none`: there is no display at all. */
  Display: 'x11' | 'wayland' | 'none' | null;
  /** macOS: the two permissions. Null where the system has no such thing. */
  Permissions: { ScreenRecording: boolean; Accessibility: boolean } | null;
  /** Whether the native program is on disk. */
  Program: boolean;
  /** Windows: the desktop service. */
  Service: RemoteDesktopSecureDesktop | null;
  /** Windows: sessions go through the service, an earlier version of it perhaps. */
  ServiceUsable?: boolean;
}

function Blocked(Mode: RemoteDesktopMode, Encrypted: boolean, Facts: MachineFacts) {
  let Reason: RemoteDesktopUnavailableReason | null = null;
  if (Mode === 'off') Reason = 'disabled';
  else if (!Encrypted) Reason = 'unencrypted';
  else if (Facts.Display === 'wayland') Reason = 'wayland';
  else if (Facts.Display === 'none') Reason = 'unsupported';
  // Windows: the native program is what makes the pictures.
  else if (Facts.Platform === 'win32' && !Facts.Program) Reason = 'unsupported';
  else if (!['win32', 'darwin', 'linux'].includes(Facts.Platform)) Reason = 'unsupported';
  else if (Facts.Permissions && !Facts.Permissions.ScreenRecording) Reason = 'permission';
  return Reason;
}

function ControlBlocked(
  Mode: RemoteDesktopMode,
  Facts: MachineFacts
): RemoteDesktopControlBlock | null {
  if (Mode !== 'control') return 'view-only';
  if (!Facts.Program) return 'unsupported';
  if (Facts.Permissions && !Facts.Permissions.Accessibility) return 'permission';
  return null;
}

/** Whether anything done at this machine now would make it work. */
export function IsSupported(Facts: MachineFacts): boolean {
  const Reason = Blocked('control', true, Facts);
  return Reason === null || Reason === 'permission';
}

/** What somebody still has to approve at this machine for a choice, in order. */
export function MissingFor(Mode: RemoteDesktopMode, Facts: MachineFacts): RemoteDesktopSetupStep[] {
  if (Mode === 'off' || !IsSupported(Facts)) return [];
  const Missing: RemoteDesktopSetupStep[] = [];
  if (Blocked(Mode, true, Facts) === 'permission') Missing.push('screen-recording');
  if (ControlBlocked(Mode, Facts) === 'permission') Missing.push('accessibility');
  if (Facts.Service && Facts.Service !== 'available') Missing.push('service');
  return Missing;
}

/**
 * What the server is told of the service: whether it does its work. That a newer
 * version could be installed matters at the machine only.
 */
function SecureDesktop(Facts: MachineFacts): RemoteDesktopSecureDesktop | null {
  return Facts.Service && Facts.ServiceUsable ? 'available' : Facts.Service;
}

/** What to tell the server this machine offers on this connection. */
export function DecideAvailability(
  Mode: RemoteDesktopMode,
  Encrypted: boolean,
  Facts: MachineFacts
): RemoteDesktopAvailability {
  const Reason = Blocked(Mode, Encrypted, Facts);
  if (Reason) {
    return {
      Available: false,
      Reason,
      Control: false,
      ControlReason: null,
      SecureDesktop: SecureDesktop(Facts),
    };
  }
  const ControlReason = ControlBlocked(Mode, Facts);
  return {
    Available: true,
    Reason: null,
    Control: ControlReason === null,
    ControlReason,
    SecureDesktop: SecureDesktop(Facts),
  };
}

const REFUSALS: Record<RemoteDesktopUnavailableReason, string> = {
  disabled: 'Remote Desktop is off on this client',
  unencrypted: 'Remote Desktop needs an encrypted connection',
  permission: 'Screen recording has not been allowed for ShowTrak Client on this machine',
  wayland: 'This client runs a Wayland desktop, which does not let its screen be shown',
  unsupported: 'Remote Desktop is not available on this client',
};

/** Why a request is refused, for the operator to read. */
export function RefusalFor(Reason: RemoteDesktopUnavailableReason | null | undefined): string {
  return REFUSALS[Reason ?? 'unsupported'];
}

const ALLOWED: Record<RemoteDesktopMode, string> = {
  control:
    'ShowTrak Server can see this screen and take control of it, over an encrypted connection only.',
  view: 'ShowTrak Server can see this screen but not control it, over an encrypted connection only.',
  off: 'ShowTrak Server cannot see or control this screen.',
};

/** One line for the config window. */
export function DescribeStatus(Mode: RemoteDesktopMode, Facts: MachineFacts): string {
  // Whether the connection is encrypted is on the Connection tab, not here.
  if (!IsSupported(Facts)) {
    return Facts.Display === 'wayland'
      ? 'Not available: this machine runs a Wayland desktop, which does not let a program show the screen by itself. Sign in to an X11 (Xorg) session to use it.'
      : 'Not available on this machine.';
  }
  if (Mode === 'off') return ALLOWED.off;
  if (Blocked(Mode, true, Facts) === 'permission') {
    return 'Not working: macOS does not let ShowTrak Client show this screen.';
  }
  const Control = ControlBlocked(Mode, Facts);
  if (Control === 'permission') {
    return 'View only for now: macOS does not let ShowTrak Client control this Mac.';
  }
  if (Control === 'unsupported') {
    return 'View only: the part that controls the screen is missing on this machine.';
  }
  return ALLOWED[Mode];
}
