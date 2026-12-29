// Closing, ending and opening an application on Linux, where the list is every
// process of this account.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { UserEnvironment } from '../Terminal/shells';
import { ErrorMessage } from '../Utils';
import {
  IsShowTrakServer,
  NOT_INSTALLED,
  STOPS_SHOWTRAK,
  WhyNotByItself,
  type ApplicationControls,
  type Asked,
  type Opened,
} from './control';
import type { ApplicationSource } from './known';
import { LinuxProcesses, PsArguments, type LinuxProcess } from './linux-programs';
import { execFileAsync, linuxForegroundTool } from './samplers';

// The desktops, and what they and their sound live on, where systemd does not say
// so itself (see WhyNotStopped). As the kernel has them: cut at 15 characters.
const SESSION = new Set(
  [
    ['xorg', 'xwayland', 'xvfb', 'xinit', 'startx', '(sd-pam)', 'login'],
    ['dbus-broker', 'dbus-broker-lau', 'pipewire', 'pipewire-pulse', 'wireplumber', 'pulseaudio'],
    ['gnome-session-b', 'gnome-session-s', 'gnome-session-i', 'mutter', 'gdm-x-session'],
    ['gdm-wayland-ses', 'plasmashell', 'plasma_session', 'ksmserver', 'kwin_x11', 'kwin_wayland'],
    ['kwin_wayland_wr', 'startplasma-x11', 'startplasma-way', 'xfce4-session', 'xfwm4'],
    ['xfdesktop', 'xfce4-panel', 'cinnamon', 'cinnamon-sessio', 'muffin', 'mate-session'],
    ['mate-panel', 'marco', 'lxsession', 'lxqt-session', 'lxqt-panel', 'openbox', 'i3', 'sway'],
    ['hyprland', 'labwc', 'wayfire', 'weston', 'cage'],
  ].flat()
);

async function Running(): Promise<LinuxProcess[]> {
  const [Err, Listing] = await execFileAsync('ps', PsArguments());
  if (Err) throw new Error('The processes of this client could not be read');
  return LinuxProcesses(Listing);
}

const IsNamed =
  (Name: string) =>
  (Process: LinuxProcess): boolean =>
    Process.Name.toLowerCase() === Name.toLowerCase();

/** systemd's own word for it: what a session cannot do without runs in session.slice. */
function IsOfTheSession(Pid: number): boolean {
  try {
    return /\/(session\.slice|init\.scope)(\/|$)/m.test(
      fs.readFileSync(`/proc/${Pid}/cgroup`, 'utf8')
    );
  } catch {
    return false;
  }
}

function RunsThisClient(Pid: number, All: LinuxProcess[]): boolean {
  const Parents = new Map(All.map(({ Pid: Child, Parent }) => [Child, Parent]));
  let Current: number | undefined = process.pid;
  // Counted: a number used again while the list was read could close a circle.
  for (let Depth = 0; Current && Depth < 64; Depth += 1) {
    if (Current === Pid) return true;
    Current = Parents.get(Current);
  }
  return false;
}

function Signal(Processes: LinuxProcess[], Kind: NodeJS.Signals): string | null {
  for (const { Pid } of Processes) {
    try {
      process.kill(Pid, Kind);
    } catch (Err) {
      if ((Err as NodeJS.ErrnoException).code !== 'ESRCH') return 'access was refused';
    }
  }
  return null;
}

/**
 * What the X of its windows does. False when it has none that can be seen, and on
 * Wayland, where nobody but the desktop itself can do that.
 */
async function CloseWindows({ Pid }: LinuxProcess): Promise<boolean> {
  const Tool = linuxForegroundTool();
  if (!Tool) return false;
  const [Err, Found] = await execFileAsync(Tool, ['search', '--onlyvisible', '--pid', String(Pid)]);
  const Windows = Err ? [] : Found.split('\n').filter((Line) => /^\d+$/.test(Line));
  let Closed = false;
  for (const Window of Windows) {
    // Not in an xdotool from before 2021, which then says so.
    const [Refused] = await execFileAsync(Tool, ['windowquit', Window]);
    Closed ||= !Refused;
  }
  return Closed;
}

/** A desktop entry's command, without the places for files; null when it has none to run. */
export function EntryCommand(Text: string): { Command: string[]; Folder: string | null } | null {
  const Section = /^\[Desktop Entry\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(Text)?.[1] ?? '';
  const Value = (Key: string): string | null =>
    new RegExp(`^${Key}\\s*=\\s*(.*?)\\s*$`, 'm').exec(Section)?.[1]?.replace(/\\\\/g, '\\') ??
    null;
  const Exec = Value('Exec');
  if (!Exec || Value('Terminal') === 'true') return null;
  const Command = [...Exec.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)]
    .map(([, Quoted, Plain]) => (Quoted === undefined ? Plain! : Quoted.replace(/\\(.)/g, '$1')))
    .filter((Argument) => !/^%[a-zA-Z]$/.test(Argument))
    .map((Argument) => Argument.replace(/%(.)/g, (_All, Code) => (Code === '%' ? '%' : '')));
  return Command.length ? { Command, Folder: Value('Path') || null } : null;
}

function CommandFor({ Entry }: ApplicationSource): ReturnType<typeof EntryCommand> {
  if (!Entry) return null;
  try {
    return EntryCommand(fs.readFileSync(Entry, 'utf8'));
  } catch {
    return null;
  }
}

function Start(Command: string[], Folder: string): Promise<Opened> {
  return new Promise((resolve) => {
    const Fail = (Err: unknown): void => {
      const Code = (Err as NodeJS.ErrnoException).code;
      const Reasons: Record<string, string> = {
        ENOENT: NOT_INSTALLED,
        EACCES: 'its program may not be run by this account',
      };
      resolve({ Failure: Reasons[Code ?? ''] ?? ErrorMessage(Err), Pid: null });
    };
    try {
      // On its own: it stays when this client is closed or updated.
      const Child = spawn(Command[0]!, Command.slice(1), {
        cwd: Folder,
        env: UserEnvironment(process.env),
        detached: true,
        stdio: 'ignore',
      });
      Child.once('error', Fail);
      Child.once('spawn', () => resolve({ Failure: null, Pid: Child.pid ?? null }));
      Child.unref();
    } catch (Err) {
      Fail(Err);
    }
  });
}

export const Controls: ApplicationControls = {
  async WhyNotStopped(Name) {
    if (IsShowTrakServer(Name)) return STOPS_SHOWTRAK;
    const All = await Running();
    const Its = All.filter(IsNamed(Name));
    if (Its.some(({ Pid }) => RunsThisClient(Pid, All))) return `ShowTrak Client runs in ${Name}`;
    return SESSION.has(Name.toLowerCase()) || Its.some(({ Pid }) => IsOfTheSession(Pid))
      ? `${Name} is part of the desktop of this client, which cannot do without it`
      : null;
  },

  WhyNotOpened(Source) {
    if (CommandFor(Source)) return null;
    if (!fs.existsSync(Source.Path)) return NOT_INSTALLED;
    return WhyNotByItself(path.basename(Source.Path));
  },

  async Close(Name): Promise<Asked> {
    const Its = (await Running()).filter(IsNamed(Name));
    // Not the ones an instance started itself, which it ends as it closes.
    const Own = new Set(Its.map(({ Pid }) => Pid));
    const First = Its.filter(({ Parent }) => !Own.has(Parent));
    const Windowless: LinuxProcess[] = [];
    for (const Process of First) if (!(await CloseWindows(Process))) Windowless.push(Process);
    // Without a window to close, the signal that asks a program to end.
    return { Failure: Signal(Windowless, 'SIGTERM'), Pids: [] };
  },

  async End(Name): Promise<Asked> {
    return { Failure: Signal((await Running()).filter(IsNamed(Name)), 'SIGKILL'), Pids: [] };
  },

  Open(Source): Promise<Opened> {
    const From = CommandFor(Source);
    if (!From) return Start([Source.Path], path.dirname(Source.Path));
    return Start(
      From.Command,
      From.Folder && fs.existsSync(From.Folder) ? From.Folder : os.homedir()
    );
  },
};
