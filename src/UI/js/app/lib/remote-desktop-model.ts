// What the Access tab shows for Remote Desktop: plain functions over the status
// the main process sent, tested without a DOM (see ./status-models).
import type { RemoteDesktopStatus } from '@showtrak/protocol/client';
import type { Tone } from './status-models';

export interface RemoteDesktopModel {
  mode: RemoteDesktopStatus['Mode'];
  hint: string;
  /** Whether it can be turned on here at all. */
  supported: boolean;
  /** It is on, but macOS took a permission away: the way back is the guided setup. */
  needsAttention: boolean;
  /** Windows only. */
  service: {
    badge: { label: string; tone: Tone };
    hint: string;
    install: string | null;
    showRemove: boolean;
    busy: boolean;
  } | null;
}

type Service = NonNullable<RemoteDesktopStatus['Service']>;

const SERVICE: Record<
  Service['State'],
  { label: string; tone: Tone; hint: string; install: string | null }
> = {
  installed: {
    label: 'Installed',
    tone: 'ok',
    hint: 'The lock screen, administrator prompts and programs run as administrator can be controlled too.',
    install: null,
  },
  'not-installed': {
    label: 'Not installed',
    tone: 'muted',
    hint: 'Without it, the lock screen and administrator prompts cannot be seen, nor programs run as administrator controlled.',
    install: 'Install Service',
  },
  'update-needed': {
    label: 'Update needed',
    tone: 'info',
    hint: 'It does not match this version of ShowTrak Client, or the server it is connected to.',
    install: 'Update Service',
  },
};

function ServiceModel(Status: Service): NonNullable<RemoteDesktopModel['service']> {
  const Shown = SERVICE[Status.State] ?? SERVICE['not-installed'];
  return {
    badge: { label: Shown.label, tone: Shown.tone },
    hint: Status.Busy ? 'Waiting for approval on this machine...' : Shown.hint,
    install: Shown.install,
    showRemove: Status.State !== 'not-installed',
    busy: Status.Busy,
  };
}

export function GetRemoteDesktopModel(
  Status: RemoteDesktopStatus | null | undefined
): RemoteDesktopModel {
  const Supported = Status?.Supported === true;
  // Whatever was chosen, it is not on where it cannot work.
  const Mode = Supported ? Status.Mode : 'off';
  const Missing = Supported && Mode !== 'off' ? Status.Missing[Mode] : [];
  return {
    mode: Mode,
    hint: Status?.Detail || 'Checking...',
    supported: Supported,
    needsAttention: Missing.some((Step) => Step !== 'service'),
    service: Status?.Service ? ServiceModel(Status.Service) : null,
  };
}
