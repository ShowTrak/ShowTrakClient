// This app's small state files (the profile, the pinned server), read and
// replaced on a machine where other programs open them too.
//
// On Windows a file cannot be replaced while anything else has it open, not even
// a program that only reads it, and cannot be read while one keeps it to itself:
// a virus scanner looking at what was just written, a backup. That lasts for
// moments. Failing at once would lose what was to be saved, or take a profile
// that is fine for a damaged one, so it is tried again for half a second.
import fs from 'node:fs';
import { ReplaceFileSync as ReplaceOnce } from '@showtrak/protocol/runtime';

const PAUSES_MS = [10, 20, 40, 80, 150, 200];

function IsHeldByAnother(Err: unknown): boolean {
  // Elsewhere these say that this user may not, which waiting does not change.
  if (process.platform !== 'win32') return false;
  const Code = (Err as NodeJS.ErrnoException | null)?.code;
  return Code === 'EPERM' || Code === 'EACCES' || Code === 'EBUSY';
}

// Synchronous, like the file calls around it: whoever writes a profile has to
// know that it is there before going on.
function Pause(Ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Ms);
}

function OnceLetGo<T>(Do: () => T): T {
  for (const Ms of PAUSES_MS) {
    try {
      return Do();
    } catch (Err) {
      if (!IsHeldByAnother(Err)) throw Err;
      Pause(Ms);
    }
  }
  return Do();
}

/** The kit's ReplaceFileSync (all of the new text or all of the old, flushed to the disk). */
export function ReplaceFileSync(FilePath: string, Text: string): void {
  OnceLetGo(() => ReplaceOnce(FilePath, Text));
}

export function ReadTextFileSync(FilePath: string): string {
  return OnceLetGo(() => fs.readFileSync(FilePath, 'utf-8'));
}
