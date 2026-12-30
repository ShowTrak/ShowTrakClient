// What is done with files that were received, as the server asked.
import type { FileTransferWhenDone } from '@showtrak/protocol';
import type { ReceivedItem } from '@showtrak/protocol/file-transfer';

export async function Show(
  WhenDone: FileTransferWhenDone,
  { Folder, Only }: { Folder: string | null; Only: ReceivedItem | null }
): Promise<void> {
  if (WhenDone === 'nothing' || !Folder) return;
  const { shell } = require('electron') as typeof import('electron');
  if (WhenDone === 'open' && Only?.IsFile) {
    const Failed = await shell.openPath(Only.Path);
    if (!Failed) return;
    // Nothing opens it. Then at least it can be seen.
  }
  if (Only) {
    shell.showItemInFolder(Only.Path);
    return;
  }
  const Failed = await shell.openPath(Folder);
  if (Failed) throw new Error(Failed);
}
