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

function Find(Program: string, Instead?: string): string | null {
  const Name = process.platform === 'win32' ? `${Program}.exe` : Program;
  const Source = SourceFolder();
  const File =
    Source === null
      ? path.join(process.resourcesPath || '', Name)
      : Instead ||
        path.join(
          Source,
          'native',
          'remote-desktop',
          'prebuilt',
          `${process.platform}-${process.arch}`,
          Name
        );
  return fs.existsSync(File) ? File : null;
}

/** The program, or null when this copy of the app does not have it. */
export function FindProgram(): string | null {
  return Find('showtrak-desktop', process.env[OVERRIDE]);
}

/** The one that reads what the Windows monitors want to know (../PowerShell/reader). */
export function FindReader(): string | null {
  return process.platform === 'win32' ? Find('showtrak-reader') : null;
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
