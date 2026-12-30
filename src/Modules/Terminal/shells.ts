// Which shells this machine can offer to a Live Terminal, and how to start
// each. Pure: everything it needs to know about the machine is passed in.
import path from 'path';

import type { TerminalShell } from '@showtrak/protocol';

/** A shell on offer, with what it takes to start it. */
export interface ShellSpec extends TerminalShell {
  File: string;
  Args: string[];
  /**
   * Set when the administrator helper starts it (Modules/Elevation), not this
   * app: `program` is `File` with `Args`, as the helper's account; `login` is
   * that account's own login shell, whatever it is (`File` is not used).
   */
  Helper?: 'program' | 'login';
}

export interface ShellEnvironment {
  Platform: NodeJS.Platform;
  Env: NodeJS.ProcessEnv;
  /** The user's login shell from the password database (POSIX), if known. */
  LoginShell: string | null;
  Exists: (File: string) => boolean;
  /** The shells registered on this machine: the paths in /etc/shells (POSIX). */
  Registered?: readonly string[];
  /** The file a path really is, links followed, so one shell is not listed twice. */
  Resolve?: (File: string) => string;
  /** Whether a Linux distribution is installed under WSL (Windows). */
  Wsl?: boolean;
  /**
   * Whether this app already has administrator rights: running as root, or
   * elevated on Windows. Every shell it starts then has them too.
   */
  Elevated?: boolean;
  /** Whether Windows' own sudo is on, in the mode that runs in this terminal. */
  SudoInline?: boolean;
  /**
   * Whether the administrator helper is installed (Modules/Elevation): it
   * starts a shell with administrator rights, and nobody is asked.
   */
  Helper?: boolean;
}

// The most shells one machine offers. The server lists no more than 16.
const MAX_SHELLS = 12;

/** The shell that asks for administrator rights, where a machine has one. */
export const ELEVATED_SHELL_ID = 'administrator';
/** Command Prompt as administrator, beside PowerShell (Windows, with the helper). */
export const ELEVATED_CMD_SHELL_ID = 'administrator-cmd';

/** The paths in /etc/shells: one to a line, comments and blanks aside. */
export function ParseRegisteredShells(Text: unknown): string[] {
  if (typeof Text !== 'string') return [];
  const Paths: string[] = [];
  for (const Line of Text.split(/\r?\n/)) {
    const Entry = Line.replace(/#.*$/, '').trim();
    if (!Entry || !path.posix.isAbsolute(Entry) || Paths.includes(Entry)) continue;
    Paths.push(Entry);
  }
  return Paths;
}

// Every place a file of this name may be under the Windows folders the
// environment names, the first that names one first.
function WindowsCandidates(
  Env: NodeJS.ProcessEnv,
  Folders: readonly string[],
  ...Rest: string[]
): string[] {
  const Found: string[] = [];
  for (const Name of Folders) {
    const Folder = Env[Name];
    if (typeof Folder !== 'string' || !Folder) continue;
    const File = path.win32.join(Folder, ...Rest);
    if (!Found.some((Known) => Known.toLowerCase() === File.toLowerCase())) Found.push(File);
  }
  return Found;
}

const PROGRAM_FOLDERS = ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)'];

function WindowsShells(Machine: ShellEnvironment): ShellSpec[] {
  // win32 joins whatever the host platform is, so this is testable anywhere.
  const Join = path.win32.join;
  const { Env } = Machine;
  const Root = Env.SystemRoot || Env.windir || 'C:\\Windows';
  const Shells: ShellSpec[] = [];

  const PowerShell = Join(Root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  Shells.push({
    ID: 'powershell',
    Label: 'PowerShell',
    // The bare name resolves from PATH on a machine with an unusual layout.
    File: Machine.Exists(PowerShell) ? PowerShell : 'powershell.exe',
    Args: ['-NoLogo'],
  });

  // PowerShell 7 from its installer, or from the Store (which leaves only a
  // launcher in the user's own apps folder).
  const PowerShell7 = [
    ...WindowsCandidates(
      { ProgramFiles: 'C:\\Program Files', ...Env },
      PROGRAM_FOLDERS,
      'PowerShell',
      '7',
      'pwsh.exe'
    ),
    ...WindowsCandidates(Env, ['LOCALAPPDATA'], 'Microsoft', 'WindowsApps', 'pwsh.exe'),
  ].find((File) => Machine.Exists(File));
  if (PowerShell7) {
    Shells.push({ ID: 'pwsh', Label: 'PowerShell 7', File: PowerShell7, Args: ['-NoLogo'] });
  }

  const Cmd = Env.ComSpec || Env.COMSPEC || Join(Root, 'System32', 'cmd.exe');
  Shells.push({ ID: 'cmd', Label: 'Command Prompt', File: Cmd, Args: [] });

  // Git for Windows, installed for everyone or for this user alone. bin\bash
  // is the one that sets the environment up; a login shell, as Git Bash is.
  const GitBash = [
    ...WindowsCandidates(Env, PROGRAM_FOLDERS, 'Git', 'bin', 'bash.exe'),
    ...WindowsCandidates(Env, ['LOCALAPPDATA'], 'Programs', 'Git', 'bin', 'bash.exe'),
  ].find((File) => Machine.Exists(File));
  if (GitBash) {
    Shells.push({ ID: 'git-bash', Label: 'Git Bash', File: GitBash, Args: ['--login', '-i'] });
  }

  // wsl.exe is on every recent Windows, with or without a Linux to run: it is
  // only offered once one is installed. Started in the Linux home directory.
  const Wsl = Join(Root, 'System32', 'wsl.exe');
  if (Machine.Wsl === true && Machine.Exists(Wsl)) {
    Shells.push({ ID: 'wsl', Label: 'WSL', File: Wsl, Args: ['~'] });
  }

  // Administrator rights on Windows are a property of the process: nothing
  // typed into a shell raises it. Windows 11's own sudo can start one that has
  // them, in this terminal, when the machine's owner has switched it on in
  // "inline" mode - and Windows may still ask at the machine's own screen.
  // No flags of its own: it then runs the way it is set to, which is inline.
  //
  // With the administrator helper installed there is a better way, and it
  // takes the place of sudo: the helper is this account already elevated, and
  // starts the shell itself. Nothing is asked at the machine's screen.
  const Sudo = Join(Root, 'System32', 'sudo.exe');
  const [Default] = Shells;
  if (Default && Machine.Elevated !== true && Machine.Helper === true) {
    Shells.push({
      ID: ELEVATED_SHELL_ID,
      Label: 'PowerShell (administrator)',
      File: Default.File,
      Args: [...Default.Args],
      Elevated: true,
      Helper: 'program',
    });
    Shells.push({
      ID: ELEVATED_CMD_SHELL_ID,
      Label: 'Command Prompt (administrator)',
      File: Cmd,
      Args: [],
      Elevated: true,
      Helper: 'program',
    });
  } else if (
    Default &&
    Machine.Elevated !== true &&
    Machine.SudoInline === true &&
    Machine.Exists(Sudo)
  ) {
    Shells.push({
      ID: ELEVATED_SHELL_ID,
      Label: 'Administrator (Windows sudo)',
      File: Sudo,
      Args: [Default.File, ...Default.Args],
      Elevated: true,
    });
  }
  return Shells;
}

// How each known shell is started as a login shell, so PATH and the rest of
// the user's environment are what they would be in a terminal window: an app
// started from the desktop inherits next to nothing. A shell not listed here
// is started bare, because a flag it does not know would stop it starting.
const LOGIN_ARGS: Record<string, string[]> = {
  sh: ['-l'],
  bash: ['-l'],
  zsh: ['-l'],
  dash: ['-l'],
  ash: ['-l'],
  ksh: ['-l'],
  ksh93: ['-l'],
  mksh: ['-l'],
  yash: ['-l'],
  fish: ['-l'],
  // For these two it has to be the only argument.
  csh: ['-l'],
  tcsh: ['-l'],
  nu: ['-l'],
  xonsh: ['-l'],
  // -Login has to come first.
  pwsh: ['-Login', '-NoLogo'],
};

const POSIX_LABELS: Record<string, string> = { pwsh: 'PowerShell', nu: 'Nushell', ksh93: 'ksh' };

/** How a shell is started as a login shell. Nothing, for one not known here. */
export function LoginArgsFor(File: string): string[] {
  return [...(LOGIN_ARGS[path.posix.basename(File)] ?? [])];
}

// Listed in /etc/shells on some systems, and not something to type commands
// into: accounts that may not log in, terminal multiplexers (a screen inside
// this screen), shells restricted on purpose, and git's.
const NOT_OFFERED = new Set([
  'nologin',
  'false',
  'true',
  'sync',
  'halt',
  'shutdown',
  'tmux',
  'screen',
  'byobu',
  'git-shell',
]);
// bash, zsh and ksh under the names that start them restricted.
const RESTRICTED = /^r(bash|zsh|m?ksh\d*)$/;

// Shells offered when they are installed, whether or not anything registers
// them, and where they are found: the system's own folders, then Homebrew
// (both kinds of Mac, and Linux) and snap.
const KNOWN_SHELLS = ['zsh', 'bash', 'fish', 'sh', 'ksh', 'tcsh', 'csh', 'dash', 'pwsh', 'nu'];
const SHELL_FOLDERS = [
  '/bin',
  '/usr/bin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/home/linuxbrew/.linuxbrew/bin',
  '/snap/bin',
];

// What starts a root login shell, and where it is found. doas where a system
// has it instead of sudo (it has no login-shell flag: -s is root's shell).
const ELEVATORS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['sudo', ['-i']],
  ['doas', ['-s']],
];
const ELEVATOR_FOLDERS = ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin', '/usr/sbin'];

function PosixShells(Machine: ShellEnvironment): ShellSpec[] {
  // The user's own shell leads. Failing that, the one the system gives a new
  // account: zsh on macOS, bash elsewhere, and sh where there is nothing else.
  const Fallback = Machine.Platform === 'darwin' ? ['/bin/zsh'] : ['/bin/bash', '/bin/sh'];
  const Candidates: Array<string | null | undefined> = [
    Machine.LoginShell,
    Machine.Env.SHELL,
    ...Fallback,
    ...(Machine.Registered ?? []),
  ];
  for (const Name of KNOWN_SHELLS) {
    for (const Folder of SHELL_FOLDERS) Candidates.push(path.posix.join(Folder, Name));
  }

  const Resolve = (File: string): string => {
    try {
      return (Machine.Resolve ? Machine.Resolve(File) : File) || File;
    } catch {
      return File;
    }
  };
  const Shells: ShellSpec[] = [];
  const Files = new Set<string>();
  for (const Candidate of Candidates) {
    if (Shells.length >= MAX_SHELLS) break;
    if (typeof Candidate !== 'string' || !path.posix.isAbsolute(Candidate)) continue;
    const Name = path.posix.basename(Candidate);
    if (!Name || NOT_OFFERED.has(Name) || RESTRICTED.test(Name)) continue;
    // The name the administrator's shell goes by is not an ordinary shell's.
    if (Name === ELEVATED_SHELL_ID) continue;
    // The server names a shell by this, and takes nothing unusual in it.
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(Name)) continue;
    if (Shells.some((Shell) => Shell.ID === Name)) continue;
    if (!Machine.Exists(Candidate)) continue;
    // One program under two names (sh is dash on Debian and Ubuntu, bash is in
    // /bin and /usr/bin) is listed once, under the name met first.
    const Real = Resolve(Candidate);
    if (Files.has(Real)) continue;
    Files.add(Real);
    Shells.push({
      ID: Name,
      Label: POSIX_LABELS[Name] ?? Name,
      File: Candidate,
      Args: [...(LOGIN_ARGS[Name] ?? [])],
    });
  }

  // A root shell, the way an administrator at the machine would get one: sudo
  // asks for the password in the terminal if it wants one, and refuses an
  // account that may not. Nothing here that typing "sudo -i" would not do;
  // what it adds is that the session is known, and recorded, as one.
  //
  // With the administrator helper installed the root shell comes from that
  // instead: root's own login shell, and no password is asked for.
  if (Machine.Elevated !== true && Shells.length > 0 && Machine.Helper === true) {
    Shells.push({
      ID: ELEVATED_SHELL_ID,
      Label: 'Administrator',
      File: '',
      Args: [],
      Elevated: true,
      Helper: 'login',
    });
  } else if (Machine.Elevated !== true && Shells.length > 0) {
    for (const [Name, Args] of ELEVATORS) {
      const File = ELEVATOR_FOLDERS.map((Folder) => path.posix.join(Folder, Name)).find((Known) =>
        Machine.Exists(Known)
      );
      if (!File) continue;
      Shells.push({
        ID: ELEVATED_SHELL_ID,
        Label: `Administrator (${Name})`,
        File,
        Args: [...Args],
        Elevated: true,
      });
      break;
    }
  }
  return Shells;
}

/** The shells to offer, the default first. Empty when there is none to start. */
export function ListShells(Machine: ShellEnvironment): ShellSpec[] {
  const Shells = Machine.Platform === 'win32' ? WindowsShells(Machine) : PosixShells(Machine);
  // An app that already has administrator rights hands them to every shell it
  // starts: said of each, so nobody opens one thinking it is an ordinary one.
  if (Machine.Elevated === true) return Shells.map((Shell) => ({ ...Shell, Elevated: true }));
  return Shells;
}

/** The shell a request names, or the default when it names none. Null when unknown. */
export function PickShell(Shells: ShellSpec[], ID: unknown): ShellSpec | null {
  if (ID === undefined || ID === null || ID === '') return Shells[0] ?? null;
  return Shells.find((Shell) => Shell.ID === ID) ?? null;
}

/** What the server is told of a shell: never where it is or how it starts. */
export function DescribeShell(Shell: ShellSpec): TerminalShell {
  return Shell.Elevated === true
    ? { ID: Shell.ID, Label: Shell.Label, Elevated: true }
    : { ID: Shell.ID, Label: Shell.Label };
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

/** The user's own environment, whatever this app itself was started from or with. */
export function UserEnvironment(Env: NodeJS.ProcessEnv): Record<string, string> {
  const Result: Record<string, string> = {};
  for (const [Key, Value] of Object.entries(Env)) {
    if (typeof Value !== 'string') continue;
    if (IsLeftOut(Key)) continue;
    Result[Key] = Value;
  }
  // Electron on Linux changes XDG_CURRENT_DESKTOP for its own use and keeps
  // the real one beside it. Programs started from here want the real one.
  const Desktop = Env.ORIGINAL_XDG_CURRENT_DESKTOP;
  if (typeof Desktop === 'string' && Desktop && Desktop !== 'undefined') {
    Result.XDG_CURRENT_DESKTOP = Desktop;
  }
  return Result;
}

/** The environment a shell starts with: the user's, as a terminal window would give it. */
export function ShellEnvironmentFor(
  Platform: NodeJS.Platform,
  Env: NodeJS.ProcessEnv,
  Account: ShellAccount = {}
): Record<string, string> {
  const Result = UserEnvironment(Env);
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
