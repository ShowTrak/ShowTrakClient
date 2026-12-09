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

/** What is known about the account the shell will run as (POSIX). */
export interface ShellAccount {
  /** Home directory, login name and login shell from the password database. */
  Home?: string | null;
  User?: string | null;
  Shell?: string | null;
  /** This app's version, for TERM_PROGRAM_VERSION. */
  Version?: string | null;
}

// Variables that describe the terminal a program is running in. This app may
// have been started from one (a developer's, or an ssh session), and a shell
// that inherits them believes it is still there: prompts and shell
// integrations key off these, and get the wrong answer.
const OTHER_TERMINAL_PREFIXES = [
  'ITERM_',
  'VSCODE_',
  'KITTY_',
  'WEZTERM_',
  'ALACRITTY_',
  'KONSOLE_',
  'GNOME_TERMINAL_',
  'WARP_',
  'GHOSTTY_',
  'TMUX',
];
const OTHER_TERMINAL_NAMES = new Set([
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'TERM_SESSION_ID',
  'LC_TERMINAL',
  'LC_TERMINAL_VERSION',
  // A private terminfo database that may not know the TERM set below.
  'TERMINFO',
  'WINDOWID',
  'COLORFGBG',
  'STY',
  'WT_SESSION',
  'WT_PROFILE_ID',
  'SSH_TTY',
  'SSH_CLIENT',
  'SSH_CONNECTION',
  // The shell this app was started from, if any: the new one starts afresh.
  'SHLVL',
  'OLDPWD',
  'PWD',
  '_',
]);
// What Electron, Node and npm were started with is not the user's environment.
const RUNTIME_PREFIXES = ['ELECTRON_', 'npm_'];
const RUNTIME_NAMES = new Set([
  'NODE_OPTIONS',
  'NODE_ENV',
  'INIT_CWD',
  'CHROME_DESKTOP',
  'ORIGINAL_XDG_CURRENT_DESKTOP',
]);

function IsLeftOut(Key: string): boolean {
  const Upper = Key.toUpperCase();
  return (
    RUNTIME_NAMES.has(Upper) ||
    OTHER_TERMINAL_NAMES.has(Upper) ||
    RUNTIME_PREFIXES.some((Prefix) => Key.startsWith(Prefix)) ||
    OTHER_TERMINAL_PREFIXES.some((Prefix) => Upper.startsWith(Prefix))
  );
}

/**
 * The environment a shell starts with: the user's, as a terminal window would
 * give it, whatever this app itself was started from or with.
 */
export function ShellEnvironmentFor(
  Platform: NodeJS.Platform,
  Env: NodeJS.ProcessEnv,
  Account: ShellAccount = {}
): Record<string, string> {
  const Result: Record<string, string> = {};
  for (const [Key, Value] of Object.entries(Env)) {
    if (typeof Value !== 'string') continue;
    if (IsLeftOut(Key)) continue;
    Result[Key] = Value;
  }
  // Electron on Linux changes XDG_CURRENT_DESKTOP for its own use and keeps
  // the real one beside it. Programs started from the shell want the real one.
  const Desktop = Env.ORIGINAL_XDG_CURRENT_DESKTOP;
  if (typeof Desktop === 'string' && Desktop && Desktop !== 'undefined') {
    Result.XDG_CURRENT_DESKTOP = Desktop;
  }
  Result.TERM_PROGRAM = 'ShowTrak';
  if (Account.Version) Result.TERM_PROGRAM_VERSION = Account.Version;
  if (Platform !== 'win32') {
    Result.TERM = 'xterm-256color';
    Result.COLORTERM = 'truecolor';
    // An app started from the desktop has no locale; without one a shell falls
    // back to ASCII and mangles anything else.
    if (!Result.LANG && !Result.LC_ALL) {
      Result.LANG = Platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
    }
    // A service manager can start this app with next to nothing set. What a
    // login would have set is filled in, so the shell finds its own files
    // (~/.bashrc, history, completion) as it would in a terminal window.
    if (!Result.HOME && Account.Home) Result.HOME = Account.Home;
    if (!Result.USER && Account.User) Result.USER = Account.User;
    const Login = Result.USER || Account.User;
    if (!Result.LOGNAME && Login) Result.LOGNAME = Login;
    if (!Result.SHELL && Account.Shell) Result.SHELL = Account.Shell;
  }
  return Result;
}
