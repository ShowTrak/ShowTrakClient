// The connection to the adopted server as the config window shows it: whether
// there is one and whether it is encrypted. Kept here, like the recovery status,
// so the first frame of a window opened later can be filled from the last value.

import type { ServerLinkStatus } from '@showtrak/protocol/client';
import type { MainClientConnectionStatus } from '../types/client';
import { PushToRenderer } from './renderer-bus';

let currentServerLinkStatus: ServerLinkStatus = { Connected: false, Encrypted: false };

function getServerLinkStatus(): ServerLinkStatus {
  return currentServerLinkStatus;
}

/** Fold a MainClient connection event into the status, pushing it if it changed. */
function noteServerLink(Info: MainClientConnectionStatus | null | undefined): void {
  const Connected = !!Info && Info.State === 'connected';
  const Next: ServerLinkStatus = { Connected, Encrypted: Connected && Info.Encrypted === true };
  if (
    Next.Connected === currentServerLinkStatus.Connected &&
    Next.Encrypted === currentServerLinkStatus.Encrypted
  ) {
    return;
  }
  currentServerLinkStatus = Next;
  PushToRenderer('ServerLinkStatus', Next);
}

export { getServerLinkStatus, noteServerLink };
