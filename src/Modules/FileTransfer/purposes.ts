// What this client takes part in file transfers for.
import { Manager as RemoteDesktop } from '../RemoteDesktop';
import { Manager as FileTransfer } from './index';

export function AddPurposes(): void {
  // Files dropped on this machine's screen: from whoever could control it, who could
  // put them there by hand.
  FileTransfer.AddPurpose('remote-desktop', (Direction, Encrypted) => {
    const { Available, Control } = RemoteDesktop.Availability(Encrypted);
    return Direction === 'to-client' && Available && Control;
  });
}
