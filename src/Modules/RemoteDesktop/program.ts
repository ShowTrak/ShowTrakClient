// Where the native program, `showtrak-desktop`, is on this machine. It does what
// Electron cannot: replaying mouse and keyboard everywhere, and on Windows the
// pictures as well (native/remote-desktop).
//
// scripts/build-native.js puts it in the app's resources folder, beside the
// archive rather than in it, because it is started as a program. Only looked for
// here; nothing is loaded or run.
import fs from 'fs';
import path from 'path';

import { SourceFolder } from '../Utils/source-folder';

/** From source only: use this program instead, for trying one out. */
const OVERRIDE = 'SHOWTRAK_DESKTOP_PROGRAM';

function Name(): string {
  return process.platform === 'win32' ? 'showtrak-desktop.exe' : 'showtrak-desktop';
}

/** The program, or null when this copy of the app does not have it. */
export function FindProgram(): string | null {
  const Source = SourceFolder();
  const File =
    Source === null
      ? path.join(process.resourcesPath || '', Name())
      : process.env[OVERRIDE] ||
        path.join(
          Source,
          'native',
          'remote-desktop',
          'prebuilt',
          `${process.platform}-${process.arch}`,
          Name()
        );
  return fs.existsSync(File) ? File : null;
}

/** The version of the program in this copy of the app, from the note the build left beside it. */
export function BundledVersion(): string | null {
  const Program = FindProgram();
  if (!Program) return null;
  try {
    const Note = path.join(path.dirname(Program), 'showtrak-desktop.json');
    const { version } = JSON.parse(fs.readFileSync(Note, 'utf8')) as { version?: unknown };
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}
