// The processes of this account on Linux, and what each was started from.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ApplicationSource } from './known';

export interface LinuxProcess {
  Pid: number;
  Parent: number;
  /** As the kernel has it: cut at 15 characters. */
  Name: string;
}

/** The arguments of a ps that lists them. */
export function PsArguments(): string[] {
  let Username = '';
  try {
    Username = os.userInfo().username || '';
  } catch (_error) {
    // Fall back to process listing without user filtering.
  }
  return [...(Username ? ['-u', Username] : ['-e']), '-o', 'pid=,ppid=,comm='];
}

/** One that has ended and is only waiting to be cleared away is left out. */
export function LinuxProcesses(Listing: string): LinuxProcess[] {
  const Processes: LinuxProcess[] = [];
  for (const Line of Listing.split('\n')) {
    const [, Pid, Parent, Name] = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(Line) ?? [];
    if (!Name || Name.endsWith(' <defunct>')) continue;
    Processes.push({ Pid: Number(Pid), Parent: Number(Parent), Name });
  }
  return Processes;
}

const ExportedFlatpaks = (): string[] => [
  path.join(os.homedir(), '.local/share/flatpak/exports/share/applications'),
  '/var/lib/flatpak/exports/share/applications',
];

function Variables(Pid: number): Map<string, string> {
  const Found = new Map<string, string>();
  for (const Entry of fs.readFileSync(`/proc/${Pid}/environ`, 'utf8').split('\0')) {
    const At = Entry.indexOf('=');
    if (At > 0) Found.set(Entry.slice(0, At), Entry.slice(At + 1));
  }
  return Found;
}

/** The desktop entry a process was opened from, where it can be told. */
function EntryOf(Pid: number, Program: string, Env: Map<string, string>): string | undefined {
  // Also in the environment of everything started from it: the number says whose it is.
  const Launched = Env.get('GIO_LAUNCHED_DESKTOP_FILE');
  if (Launched && Env.get('GIO_LAUNCHED_DESKTOP_FILE_PID') === String(Pid)) return Launched;
  const Flatpak = Env.get('FLATPAK_ID');
  if (Flatpak) {
    return ExportedFlatpaks()
      .map((Folder) => path.join(Folder, `${Flatpak}.desktop`))
      .find((File) => fs.existsSync(File));
  }
  return Program.startsWith('/snap/') ? Env.get('BAMF_DESKTOP_FILE_HINT') : undefined;
}

/**
 * The file a process runs. Of a script that is not the interpreter but the
 * script, which the kernel then names the process after.
 */
function ProgramOf({ Pid, Name }: LinuxProcess): string {
  const Program = fs.readlinkSync(`/proc/${Pid}/exe`).replace(/ \(deleted\)$/, '');
  if (path.basename(Program).startsWith(Name)) return Program;
  const Script = fs
    .readFileSync(`/proc/${Pid}/cmdline`, 'utf8')
    .split('\0')
    .slice(1, 4)
    .find((Argument) => path.basename(Argument).slice(0, 15) === Name);
  if (!Script) return Program;
  return path.resolve(fs.readlinkSync(`/proc/${Pid}/cwd`), Script);
}

/** What to open to have this process again; undefined when it cannot be told (it has ended, say). */
export function SourceOf(Process: LinuxProcess): ApplicationSource | undefined {
  try {
    const Program = ProgramOf(Process);
    const Env = Variables(Process.Pid);
    const Entry = EntryOf(Process.Pid, Program, Env);
    // An AppImage runs from a folder that is only there while it does.
    const Mounted = Env.get('APPDIR');
    const Image = Env.get('APPIMAGE');
    const Path = Mounted && Image && Program.startsWith(`${Mounted}/`) ? Image : Program;
    return { Path, ...(Entry ? { Entry } : {}) };
  } catch {
    return undefined;
  }
}
