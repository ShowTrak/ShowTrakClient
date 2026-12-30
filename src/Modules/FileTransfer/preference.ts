// Whether ShowTrak Server may move files to and from this machine at all: File Management
// in the config window. It is asked for every purpose, on top of what that allows.
import fs from 'fs';
import path from 'path';
import type { FileManagementPreferenceState } from '@showtrak/protocol/client';
import { Manager as AppDataManager } from '../AppData';
import { Manager as BroadcastManager } from '../Broadcast';
import { CreateLogger } from '../Logger';
import type { Unverified } from '../Utils';
import { ReadTextFileSync, ReplaceFileSync } from '../Utils/held-files';

const Logger = CreateLogger('FileTransfer');

const PreferencePath = () => path.join(AppDataManager.GetProfileDirectory(), 'FileManagement.json');

export const Preference = {
  /** Off until somebody at the machine switches it on. */
  IsAllowed(): boolean {
    try {
      const Raw = JSON.parse(
        ReadTextFileSync(PreferencePath())
      ) as Unverified<FileManagementPreferenceState> | null;
      return Raw?.Allowed === true;
    } catch {
      return false;
    }
  },

  /** Allow or refuse. The server is told, and refusing ends the transfers under way. */
  SetAllowed(Allowed: boolean): boolean {
    const State: FileManagementPreferenceState = { Allowed };
    ReplaceFileSync(PreferencePath(), JSON.stringify(State, null, 2));
    Logger.log(`File Management ${Allowed ? 'allowed' : 'switched off'} on this machine`);
    BroadcastManager.emit('FileManagementChanged');
    return Allowed;
  },

  /** Back to off (factory reset). */
  Reset(): void {
    try {
      fs.rmSync(PreferencePath(), { force: true });
    } catch (Err) {
      Logger.warn('Failed to reset the File Management preference', Err);
    }
  },
};
