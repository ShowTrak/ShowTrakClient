// Which shells this machine can offer to a Live Terminal, and how to start
// each. Pure: everything it needs to know about the machine is passed in.
import path from 'path';

import type { TerminalShell } from '@showtrak/protocol';

/** A shell on offer, with what it takes to start it. */
export interface ShellSpec extends TerminalShell {
  File: string;
  Args: string[];
}

export interface ShellEnvironment {
  Platform: NodeJS.Platform;
  Env: NodeJS.ProcessEnv;
  /** The user's login shell from the password database (POSIX), if known. */
  LoginShell: string | null;
  Exists: (File: string) => boolean;
}

function WindowsShells(Machine: ShellEnvironment): ShellSpec[] {
  // win32 joins whatever the host platform is, so this is testable anywhere.
  const Join = path.win32.join;
  const Root = Machine.Env.SystemRoot || Machine.Env.windir || 'C:\\Windows';
  const Shells: ShellSpec[] = [];

  const PowerShell = Join(Root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  Shells.push({
    ID: 'powershell',
    Label: 'PowerShell',
    // The bare name resolves from PATH on a machine with an unusual layout.
    File: Machine.Exists(PowerShell) ? PowerShell : 'powershell.exe',
    Args: ['-NoLogo'],
  });

  const ProgramFiles = Machine.Env.ProgramFiles || 'C:\\Program Files';
  const PowerShell7 = Join(ProgramFiles, 'PowerShell', '7', 'pwsh.exe');
  if (Machine.Exists(PowerShell7)) {
    Shells.push({ ID: 'pwsh', Label: 'PowerShell 7', File: PowerShell7, Args: ['-NoLogo'] });
  }

  const Cmd = Machine.Env.ComSpec || Machine.Env.COMSPEC || Join(Root, 'System32', 'cmd.exe');
  Shells.push({ ID: 'cmd', Label: 'Command Prompt', File: Cmd, Args: [] });
  return Shells;
}

function PosixShells(Machine: ShellEnvironment): ShellSpec[] {
  const Fallback = Machine.Platform === 'darwin' ? '/bin/zsh' : '/bin/sh';
  const Candidates = [
    Machine.LoginShell,
    Machine.Env.SHELL,
    Fallback,
    '/bin/zsh',
    '/bin/bash',
    '/bin/sh',
  ];
  const Shells: ShellSpec[] = [];
  for (const Candidate of Candidates) {
    if (typeof Candidate !== 'string' || !path.posix.isAbsolute(Candidate)) continue;
    const Name = path.posix.basename(Candidate);
    // A login shell that lets nobody in is not a shell to offer.
    if (!Name || Name === 'nologin' || Name === 'false') continue;
    if (Shells.some((Shell) => Shell.ID === Name)) continue;
    if (!Machine.Exists(Candidate)) continue;
    // A login shell, so PATH and the rest of the user's environment are what
    // they would be in a terminal window: an app started from the desktop
    // inherits next to nothing.
    Shells.push({ ID: Name, Label: Name, File: Candidate, Args: ['-l'] });
  }
  return Shells;
}

/** The shells to offer, the default first. Empty when there is none to start. */
export function ListShells(Machine: ShellEnvironment): ShellSpec[] {
  return Machine.Platform === 'win32' ? WindowsShells(Machine) : PosixShells(Machine);
}

/** The shell a request names, or the default when it names none. Null when unknown. */
export function PickShell(Shells: ShellSpec[], ID: unknown): ShellSpec | null {
  if (ID === undefined || ID === null || ID === '') return Shells[0] ?? null;
  return Shells.find((Shell) => Shell.ID === ID) ?? null;
}

/** The environment a shell starts with. */
export function ShellEnvironmentFor(
  Platform: NodeJS.Platform,
  Env: NodeJS.ProcessEnv
): Record<string, string> {
  const Result: Record<string, string> = {};
  for (const [Key, Value] of Object.entries(Env)) {
    if (typeof Value !== 'string') continue;
    // What Electron and Node were started with is not the user's environment.
    if (Key.startsWith('ELECTRON_') || Key === 'NODE_OPTIONS') continue;
    Result[Key] = Value;
  }
  if (Platform !== 'win32') {
    Result.TERM = 'xterm-256color';
    Result.COLORTERM = 'truecolor';
    // An app started from the desktop has no locale; without one a shell falls
    // back to ASCII and mangles anything else.
    if (!Result.LANG && !Result.LC_ALL) {
      Result.LANG = Platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
    }
  }
  return Result;
}
