// File Management on the Access tab: whether the server may reach the files here, and on
// macOS which folders are still kept from this app.
import type { ProtectedFolder } from '@showtrak/protocol/client';
import { BindChoice, RenderChoice } from './lib/choice';
import { byId, onOnly, setText } from './lib/dom';

const HINTS = {
  allowed:
    'ShowTrak Server can browse, change, send and fetch the files on this machine, over an encrypted connection only.',
  off: 'ShowTrak Server cannot reach the files on this machine.',
} as const;

let Allowed = false;
let Blocked: ProtectedFolder[] = [];
// Only the last look counts.
let Looks = 0;

/** `Desktop, Documents and Downloads` */
function InWords(Names: string[]): string {
  return Names.length < 2 ? Names.join('') : `${Names.slice(0, -1).join(', ')} and ${Names.at(-1)}`;
}

function Render(): void {
  RenderChoice('data-files-allowed', String(Allowed));
  setText(byId('FILE_MANAGEMENT_HINT'), HINTS[Allowed ? 'allowed' : 'off']);
  const Part = byId('FILE_MANAGEMENT_BLOCKED');
  if (Part) Part.hidden = !Allowed || Blocked.length === 0;
  setText(byId('FILE_MANAGEMENT_BLOCKED_HINT'), `macOS blocks ${InWords(Blocked)}.`);
}

/** Which folders are kept from this app. The answer comes when macOS has its own. */
async function LookAtFolders(): Promise<void> {
  if (!Allowed) return;
  const Look = ++Looks;
  try {
    const [Err, Folders] = (await window.API.GetBlockedFolders()) || [];
    if (Err || !Array.isArray(Folders) || Look !== Looks) return;
    Blocked = Folders;
    Render();
  } catch {
    // As it was.
  }
}

/** Show whether it is allowed, as the main process says. */
export function ShowFileManagement(Now: boolean): void {
  Allowed = Now;
  Render();
  void LookAtFolders();
}

export function BindFileManagement(): void {
  BindChoice('data-files-allowed', async (Value) => {
    const Next = Value === 'true';
    if (Next === Allowed) return;
    try {
      const [Err, Saved] = (await window.API.SetFileManagementAllowed(Next)) || [];
      if (!Err && typeof Saved === 'boolean') Allowed = Saved;
    } catch {
      // As it was.
    }
    ShowFileManagement(Allowed);
  });
  onOnly(byId('BTN_FILE_MANAGEMENT_SETTINGS'), 'click', () => {
    void window.API.OpenFolderPage();
  });
  // Back from System Settings, most likely.
  window.addEventListener('focus', () => {
    if (Blocked.length > 0) void LookAtFolders();
  });
}
