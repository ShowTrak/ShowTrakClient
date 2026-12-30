// Asking the system about the administrator helper, and changing it: whether
// the helper can be started with administrator rights, installing what lets it
// (with an administrator's approval at the machine), and taking that away.
//
// ./launcher has the words (the rule, the task, the scripts); this runs them.
// Every program is handed in through `Run`, so the decisions are tested
// without sudo, Task Scheduler or a prompt on anybody's screen.
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';

import { LowerChildPriority } from '../Utils/process-priority';
import { ParseElevatedGroups } from '../Terminal/machine';
import {
  AccountLabel,
  AppleScriptQuote,
  HelperCommandFor,
  InstallScript,
  IsSafeForSudoers,
  IsSudoRs,
  ParseIsAdministrator,
  ParseTaskXml,
  ParseWhoAmI,
  QuoteWindowsArgument,
  RemoveScript,
  SUDO_CANDIDATES,
  SudoersFileFor,
  SudoersRule,
  TaskMatches,
  TaskNameFor,
  TaskXml,
  type HelperCommand,
  type SudoersOptions,
} from './launcher';

export interface RunResult {
  /** Null when the program could not be started, or was stopped. */
  Code: number | null;
  Stdout: string;
  Stderr: string;
}

export type Runner = (File: string, Args: string[], TimeoutMs?: number) => Promise<RunResult>;

/** Run a program to its end. Never rejects. */
export const Run: Runner = (File, Args, TimeoutMs = 15_000) =>
  new Promise((Resolve) => {
    try {
      const Child = execFile(
        File,
        Args,
        { windowsHide: true, timeout: TimeoutMs, maxBuffer: 1024 * 1024 },
        (Err, Stdout, Stderr) => {
          const Code = Err ? (typeof Err.code === 'number' ? Err.code : null) : 0;
          Resolve({ Code, Stdout: String(Stdout ?? ''), Stderr: String(Stderr ?? '') });
        }
      );
      // Questions asked of the system are background work; the helper itself
      // is started elsewhere (./start), at the priority the show's scripts get.
      LowerChildPriority(Child);
    } catch (Err) {
      Resolve({ Code: null, Stdout: '', Stderr: String(Err) });
    }
  });

export interface SystemFacts {
  Platform: NodeJS.Platform;
  Env: NodeJS.ProcessEnv;
  ExecPath: string;
  /** The app's folder when run from source; null once packaged. */
  AppPath: string | null;
  /** The account's number (macOS, Linux); null on Windows. */
  Uid: number | null;
  HomeDirectory: string;
  /** Where the client keeps its own files: the rule, the task and the note go here. */
  ProfileDirectory: string;
  Exists: (File: string) => boolean;
  WriteFile: (File: string, Contents: string | Buffer, Mode?: number) => void;
  Run: Runner;
}

export interface HelperProbe {
  /** The helper can be started with administrator rights right now. */
  Installed: boolean;
  CanInstall: boolean;
  /** Whether what lets it start is something this app put there. */
  CanRemove: boolean;
  /** One line on where things stand. */
  Detail: string;
  /** What to run as administrator to install it by hand, when that is an option. */
  ManualCommand: string | null;
  /** The system gave no answer (it was too busy, say): worth asking again. */
  Unanswered?: boolean;
}

export interface ChangeResult {
  Ok: boolean;
  /** Why not, in words for the config window. */
  Error: string | null;
}

/** Windows: the note the client leaves for the helper to find. */
export function RendezvousFileFor(Facts: Pick<SystemFacts, 'ProfileDirectory'>): string {
  return path.join(Facts.ProfileDirectory, 'AdministratorHelper.json');
}

export function CommandFor(Facts: SystemFacts): HelperCommand {
  return HelperCommandFor({
    Platform: Facts.Platform,
    ExecPath: Facts.ExecPath,
    AppPath: Facts.AppPath,
    RendezvousFile: Facts.Platform === 'win32' ? RendezvousFileFor(Facts) : null,
    Exists: Facts.Exists,
  });
}

export function FindSudo(Facts: Pick<SystemFacts, 'Exists'>): string | null {
  return SUDO_CANDIDATES.find((File) => Facts.Exists(File)) ?? null;
}

// --- macOS and Linux -----------------------------------------------------------

const INSTALLED_DETAIL =
  'Installed. The server can run scripts and Live Terminal sessions as administrator here, start and stop services and applications that need it, monitor hidden services, and reach files this account cannot.';
const NOT_INSTALLED_DETAIL =
  'Not installed. Scripts and Live Terminal sessions run as this account. System services and applications running as administrator cannot be started or stopped, hidden services cannot be monitored, and files this account cannot reach stay out of reach.';

function PosixFiles(Facts: SystemFacts): { Rule: string; Install: string } {
  return {
    Rule: path.join(Facts.ProfileDirectory, 'AdministratorHelper.sudoers'),
    Install: path.join(Facts.ProfileDirectory, 'AdministratorHelper-install.sh'),
  };
}

/**
 * How the rule has to be written for the sudo on this machine. Only a space in
 * the program's path is written differently, so only then is sudo asked which
 * one it is. `--version` asks nothing of sudo's rules: no password, and nothing
 * noted against the account.
 */
async function SudoersOptionsFor(
  Facts: SystemFacts,
  Sudo: string,
  Command: HelperCommand
): Promise<SudoersOptions> {
  if (!Command.File.includes(' ')) return {};
  const Version = await Facts.Run(Sudo, ['--version']);
  // sudo-rs 0.2.8 (Ubuntu 25.10) says it on stderr, later ones on stdout.
  return { SpaceAsWildcard: IsSudoRs(Version.Stdout) || IsSudoRs(Version.Stderr) };
}

/** Write the rule and the script that installs it; answers the script's path. */
function PreparePosixInstall(
  Facts: SystemFacts,
  Command: HelperCommand,
  Options: SudoersOptions
): string | null {
  if (Facts.Uid === null) return null;
  const Files = PosixFiles(Facts);
  try {
    Facts.WriteFile(Files.Rule, SudoersRule(Facts.Uid, Command, Options), 0o600);
    Facts.WriteFile(Files.Install, InstallScript(Files.Rule, Facts.Uid), 0o700);
    return Files.Install;
  } catch {
    return null;
  }
}

function ShellQuote(Text: string): string {
  return `'${Text.replace(/'/g, `'\\''`)}'`;
}

/**
 * Whether what `sudo -l` lists lets this very command run as root without a
 * password. A command that is only allowed proves nothing by itself: an
 * administrator's account may run anything (with its password), and sudo says so
 * without asking for one as soon as the account has any rule that needs none,
 * whatever that rule is for - another program's, or this helper's from a folder
 * the client has since been moved out of.
 *
 * Read as sudo reads it: the last rule for the command decides, and a tag holds
 * for the rest of its line. To a program, sudo breaks a long line at a space,
 * wherever that is, and goes on eight spaces in.
 */
export function ListsHelperRule(Listing: string, Command: HelperCommand): boolean {
  let WithoutPassword = false;
  for (const Line of Listing.replace(/\r?\n {8}/g, ' ').split(/\r?\n/)) {
    const [, RunAs, Entries] = /^ {4}\(([^)]*)\)(.*)$/.exec(Line) ?? [];
    if (!RunAs || !Entries || !IsForRoot(RunAs)) continue;
    let NoPassword = false;
    for (const Entry of Entries.split(/(?<!\\),/)) {
      let Text = Entry.trim();
      for (let Tag = SUDO_TAG.exec(Text); Tag; Tag = SUDO_TAG.exec(Text)) {
        if (Tag[1] === 'NOPASSWD') NoPassword = true;
        if (Tag[1] === 'PASSWD') NoPassword = false;
        Text = Text.slice(Tag[0].length);
      }
      const Forbidden = Text.startsWith('!');
      if (IsRuleFor(Forbidden ? Text.slice(1) : Text, Command)) {
        WithoutPassword = NoPassword && !Forbidden;
      }
    }
  }
  return WithoutPassword;
}

const SUDO_TAG = /^([A-Z_]+):\s*/;

// Whom a rule lets the account be: `root`, `ALL : ALL`, `www-data, root : adm`.
function IsForRoot(RunAs: string): boolean {
  const Users = RunAs.replace(/:.*$/, '')
    .split(',')
    .map((User) => User.trim());
  return !Users.includes('!root') && Users.some((User) => ['ALL', 'root', '#0'].includes(User));
}

// A rule's command, printed as it was written: with a backslash before a space or
// a comma, and with wildcards (ours has `?` for a space, for a sudo that takes no
// backslash there: see SudoersOptions). One that names no arguments allows any;
// `""` allows none.
function IsRuleFor(Text: string, Command: HelperCommand): boolean {
  if (Text === 'ALL') return true;
  const [, File, Args] = /^((?:\\.|[^\\\s])+)\s*(.*)$/.exec(Text) ?? [];
  if (!File || !WildcardPattern(File, '[^/]').test(Command.File)) return false;
  if (!Args) return true;
  return WildcardPattern(Args === '""' ? '' : Args, '.').test(Command.Args.join(' '));
}

function WildcardPattern(Text: string, AnyCharacter: string): RegExp {
  const Source = Text.replace(/\\(.)|([\s\S])/g, (_All, Escaped?: string, Plain?: string) => {
    if (Plain === '?') return AnyCharacter;
    if (Plain === '*') return `${AnyCharacter}*`;
    return (Escaped ?? Plain ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return new RegExp(`^${Source}$`);
}

async function ProbePosix(Facts: SystemFacts): Promise<HelperProbe> {
  const Sudo = FindSudo(Facts);
  if (!Sudo || Facts.Uid === null) {
    return {
      Installed: false,
      CanInstall: false,
      CanRemove: false,
      Detail: 'This machine has no sudo, so there is nothing to start the helper with.',
      ManualCommand: null,
    };
  }
  const Command = CommandFor(Facts);
  // -n: never ask. -l with a command: would this be allowed? Both answer from
  // the rules alone, without running anything as root. -k: as if no password
  // had been typed lately. Somebody who has just used sudo in a terminal is
  // let through for a few minutes on the strength of that, and it would look
  // exactly like a rule that needs no password (their sign-in is left as it
  // is: with a command, -k only looks past it).
  const [Allowed, Everything, Listed] = await Promise.all([
    Facts.Run(Sudo, ['-n', '-k', '-l', '--', Command.File, ...Command.Args]),
    Facts.Run(Sudo, ['-n', '-k', 'true']),
    Facts.Run(Sudo, ['-n', '-k', '-l']),
  ]);
  if (Everything.Code === 0) {
    return {
      Installed: true,
      CanInstall: false,
      CanRemove: false,
      Detail:
        'This account already has sudo without a password, so nothing needs installing. The server can run scripts and Live Terminal sessions as administrator here.',
      ManualCommand: null,
    };
  }
  // A sudo that will not list its rules leaves only the first answer to go by.
  if (Allowed.Code === 0 && (Listed.Code !== 0 || ListsHelperRule(Listed.Stdout, Command))) {
    return {
      Installed: true,
      CanInstall: false,
      CanRemove: true,
      Detail: INSTALLED_DETAIL,
      ManualCommand: null,
    };
  }
  if (!IsSafeForSudoers(Command)) {
    return {
      Installed: false,
      CanInstall: false,
      CanRemove: false,
      Detail: 'ShowTrak Client is in a folder whose name a sudo rule cannot hold.',
      ManualCommand: null,
    };
  }
  const Script = PreparePosixInstall(Facts, Command, await SudoersOptionsFor(Facts, Sudo, Command));
  return {
    Installed: false,
    CanInstall: Script !== null,
    CanRemove: false,
    Detail: NOT_INSTALLED_DETAIL,
    ManualCommand: Script ? `sudo sh ${ShellQuote(Script)}` : null,
  };
}

// Both places that show this show the command under it.
export const NO_PROMPT_ERROR =
  'This desktop has no way to ask for approval. Run the command below as administrator instead.';

/** Run a script as root by asking whoever is at the machine to approve it. */
async function RunWithApproval(Facts: SystemFacts, Script: string): Promise<ChangeResult> {
  // However long somebody takes to find the password.
  const PROMPT_TIMEOUT_MS = 5 * 60 * 1000;
  if (Facts.Platform === 'darwin') {
    const Source =
      `do shell script ${AppleScriptQuote(`/bin/sh ${ShellQuote(Script)}`)} ` +
      `with prompt ${AppleScriptQuote('ShowTrak Client wants to install its administrator helper.')} ` +
      'with administrator privileges';
    const Result = await Facts.Run('/usr/bin/osascript', ['-e', Source], PROMPT_TIMEOUT_MS);
    if (Result.Code === 0) return { Ok: true, Error: null };
    return {
      Ok: false,
      Error: /-128|cancel/i.test(Result.Stderr)
        ? 'Approval was not given.'
        : Result.Stderr.trim().split('\n').pop() || 'The system refused.',
    };
  }
  const Pkexec = ['/usr/bin/pkexec', '/bin/pkexec'].find((File) => Facts.Exists(File));
  if (!Pkexec) {
    return {
      Ok: false,
      Error: NO_PROMPT_ERROR,
    };
  }
  const Result = await Facts.Run(Pkexec, ['/bin/sh', Script], PROMPT_TIMEOUT_MS);
  if (Result.Code === 0) return { Ok: true, Error: null };
  if (Result.Code === 126) return { Ok: false, Error: 'Approval was not given.' };
  if (Result.Code === 127) {
    return {
      Ok: false,
      Error: NO_PROMPT_ERROR,
    };
  }
  return { Ok: false, Error: Result.Stderr.trim().split('\n').pop() || 'The system refused.' };
}

async function InstallPosix(Facts: SystemFacts): Promise<ChangeResult> {
  const Command = CommandFor(Facts);
  if (!IsSafeForSudoers(Command)) {
    return {
      Ok: false,
      Error: 'ShowTrak Client is in a folder whose name a sudo rule cannot hold.',
    };
  }
  const Sudo = FindSudo(Facts);
  if (!Sudo) return { Ok: false, Error: 'This machine has no sudo to add a rule to.' };
  const Script = PreparePosixInstall(Facts, Command, await SudoersOptionsFor(Facts, Sudo, Command));
  if (!Script) return { Ok: false, Error: 'Could not write the rule to install.' };
  return RunWithApproval(Facts, Script);
}

// --- Windows -------------------------------------------------------------------

interface WindowsAccount {
  /** As the task is named after it: see launcher.AccountLabel. */
  Name: string;
  Sid: string;
  Administrator: boolean;
  Elevated: boolean;
}

function System32(Facts: SystemFacts, Program: string): string {
  const Root = Facts.Env.SystemRoot || Facts.Env.windir || 'C:\\Windows';
  return path.win32.join(Root, 'System32', Program);
}

// `Silent` when Windows gave no answer in time, as against one that names nobody.
async function WindowsAccountOf(
  Facts: SystemFacts,
  Silent: () => void = () => {}
): Promise<WindowsAccount | null> {
  const WhoAmI = System32(Facts, 'whoami.exe');
  const [User, Groups] = await Promise.all([
    Facts.Run(WhoAmI, ['/user', '/fo', 'csv', '/nh']),
    Facts.Run(WhoAmI, ['/groups', '/fo', 'csv', '/nh']),
  ]);
  if (User.Code === null || Groups.Code === null) {
    Silent();
    return null;
  }
  const Parsed = ParseWhoAmI(User.Stdout);
  if (!Parsed) return null;
  return {
    Name: AccountLabel(Parsed.Name, Parsed.Domain, Facts.Env.COMPUTERNAME || null),
    Sid: Parsed.Sid,
    Administrator: ParseIsAdministrator(Groups.Stdout),
    Elevated: ParseElevatedGroups(Groups.Stdout),
  };
}

function DefaultRendezvousFile(Facts: SystemFacts): string {
  return path.win32.join(
    Facts.HomeDirectory,
    'AppData',
    'Roaming',
    'ShowTrakClient',
    'Profile',
    'AdministratorHelper.json'
  );
}

export function TaskNameOf(Facts: SystemFacts, Account: { Name: string }): string {
  return TaskNameFor(Account.Name, RendezvousFileFor(Facts), DefaultRendezvousFile(Facts));
}

function TaskFile(Facts: SystemFacts): string {
  return path.join(Facts.ProfileDirectory, 'AdministratorHelper-task.xml');
}

/** Write the task where schtasks can read it: UTF-16, as it insists. */
function PrepareWindowsInstall(Facts: SystemFacts, Account: WindowsAccount): string | null {
  const File = TaskFile(Facts);
  try {
    const Xml = TaskXml(Account.Sid, CommandFor(Facts));
    Facts.WriteFile(File, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(Xml, 'utf16le')]));
    return File;
  } catch {
    return null;
  }
}

function CreateArguments(TaskName: string, XmlFile: string): string[] {
  return ['/create', '/tn', TaskName, '/xml', XmlFile, '/f'];
}

async function ProbeWindows(Facts: SystemFacts): Promise<HelperProbe> {
  let Unanswered = false;
  const Account = await WindowsAccountOf(Facts, () => (Unanswered = true));
  if (!Account) {
    return {
      Installed: false,
      CanInstall: false,
      CanRemove: false,
      Detail: 'Windows did not say which account this is.',
      ManualCommand: null,
      ...(Unanswered ? { Unanswered } : {}),
    };
  }
  if (!Account.Administrator) {
    return {
      Installed: false,
      CanInstall: false,
      CanRemove: false,
      Detail:
        'This Windows account is not an administrator, so there are no administrator rights for the helper to use.',
      ManualCommand: null,
    };
  }
  const TaskName = TaskNameOf(Facts, Account);
  const Query = await Facts.Run(System32(Facts, 'schtasks.exe'), [
    '/query',
    '/tn',
    TaskName,
    '/xml',
  ]);
  if (Query.Code === null) {
    return {
      Installed: false,
      CanInstall: false,
      CanRemove: false,
      Detail: 'Task Scheduler did not answer.',
      ManualCommand: null,
      Unanswered: true,
    };
  }
  const Task = Query.Code === 0 ? ParseTaskXml(Query.Stdout) : null;
  if (TaskMatches(Task, CommandFor(Facts))) {
    return {
      Installed: true,
      CanInstall: false,
      CanRemove: true,
      Detail: INSTALLED_DETAIL,
      ManualCommand: null,
    };
  }
  const XmlFile = PrepareWindowsInstall(Facts, Account);
  return {
    Installed: false,
    CanInstall: XmlFile !== null,
    CanRemove: false,
    // Another copy's, or this one's from before something changed (the client
    // moved, the task was switched off or lost its rights).
    Detail: Task
      ? 'A helper task is registered, but not one that starts this copy of ShowTrak Client as administrator. Install it again for this one.'
      : NOT_INSTALLED_DETAIL,
    ManualCommand: XmlFile
      ? `schtasks ${CreateArguments(TaskName, XmlFile).map(QuoteWindowsArgument).join(' ')}`
      : null,
  };
}

/**
 * Run a program elevated: Windows asks whoever is at the machine to approve.
 * Exit code 1223 is the answer no (or nobody there to give one).
 */
export async function RunElevatedWindows(
  Env: NodeJS.ProcessEnv,
  File: string,
  Args: string[],
  RunWith: Runner = Run
): Promise<RunResult> {
  const Quote = (Text: string): string => `'${Text.replace(/'/g, "''")}'`;
  const Script =
    `try { $P = Start-Process -FilePath ${Quote(File)} ` +
    `-ArgumentList ${Quote(Args.map(QuoteWindowsArgument).join(' '))} ` +
    '-Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $P.ExitCode } catch { exit 1223 }';
  const PowerShell = path.win32.join(
    Env.SystemRoot || Env.windir || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  return RunWith(
    PowerShell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', Script],
    5 * 60 * 1000
  );
}

/** Run schtasks elevated: Windows asks whoever is at the machine to approve. */
async function RunTaskSchedulerElevated(
  Facts: SystemFacts,
  Account: WindowsAccount,
  Args: string[]
): Promise<ChangeResult> {
  const Schtasks = System32(Facts, 'schtasks.exe');
  if (Account.Elevated) {
    const Direct = await Facts.Run(Schtasks, Args);
    return Direct.Code === 0
      ? { Ok: true, Error: null }
      : { Ok: false, Error: Direct.Stderr.trim() || 'Task Scheduler refused.' };
  }
  const Result = await RunElevatedWindows(Facts.Env, Schtasks, Args, Facts.Run);
  if (Result.Code === 0) return { Ok: true, Error: null };
  if (Result.Code === 1223) return { Ok: false, Error: 'Approval was not given.' };
  return { Ok: false, Error: 'Task Scheduler refused.' };
}

async function InstallWindows(Facts: SystemFacts): Promise<ChangeResult> {
  const Account = await WindowsAccountOf(Facts);
  if (!Account) return { Ok: false, Error: 'Windows did not say which account this is.' };
  if (!Account.Administrator) {
    return { Ok: false, Error: 'This Windows account is not an administrator.' };
  }
  const XmlFile = PrepareWindowsInstall(Facts, Account);
  if (!XmlFile) return { Ok: false, Error: 'Could not write the task to install.' };
  return RunTaskSchedulerElevated(
    Facts,
    Account,
    CreateArguments(TaskNameOf(Facts, Account), XmlFile)
  );
}

/** Windows: ask Task Scheduler to start the helper. No approval: the task is this account's. */
export async function StartTask(Facts: SystemFacts): Promise<ChangeResult> {
  const Account = await WindowsAccountOf(Facts);
  if (!Account) return { Ok: false, Error: 'Windows did not say which account this is.' };
  const Result = await Facts.Run(System32(Facts, 'schtasks.exe'), [
    '/run',
    '/tn',
    TaskNameOf(Facts, Account),
  ]);
  return Result.Code === 0
    ? { Ok: true, Error: null }
    : { Ok: false, Error: (Result.Stderr || Result.Stdout).trim() || 'Task Scheduler refused.' };
}

/**
 * Windows, as the client is uninstalled: delete the helper's task if this account
 * can. Asks nobody. `refused` is the usual answer: the task takes administrator
 * rights to delete, which the helper it starts has (see RemovalCommand).
 */
export async function DeleteTaskAsAccount(
  Facts: SystemFacts
): Promise<'none' | 'deleted' | 'refused'> {
  const Account = await WindowsAccountOf(Facts);
  if (!Account) return 'none';
  const Schtasks = System32(Facts, 'schtasks.exe');
  const Task = ['/tn', TaskNameOf(Facts, Account)];
  const Query = await Facts.Run(Schtasks, ['/query', ...Task]);
  if (Query.Code !== 0) return 'none';
  const Deleted = await Facts.Run(Schtasks, ['/delete', ...Task, '/f']);
  return Deleted.Code === 0 ? 'deleted' : 'refused';
}

// --- Either --------------------------------------------------------------------

export function ProbeHelper(Facts: SystemFacts): Promise<HelperProbe> {
  return Facts.Platform === 'win32' ? ProbeWindows(Facts) : ProbePosix(Facts);
}

export function InstallHelper(Facts: SystemFacts): Promise<ChangeResult> {
  return Facts.Platform === 'win32' ? InstallWindows(Facts) : InstallPosix(Facts);
}

/**
 * What removes the helper, for the helper itself to run: it has the rights,
 * so taking them away needs nobody's approval. Null when there is nothing of
 * this app's to remove.
 */
export async function RemovalCommand(Facts: SystemFacts): Promise<HelperCommand | null> {
  if (Facts.Platform !== 'win32') {
    if (Facts.Uid === null) return null;
    return { File: '/bin/sh', Args: ['-c', RemoveScript(Facts.Uid)] };
  }
  const Account = await WindowsAccountOf(Facts);
  if (!Account) return null;
  return {
    File: System32(Facts, 'schtasks.exe'),
    Args: ['/delete', '/tn', TaskNameOf(Facts, Account), '/f'],
  };
}

/** The real machine. */
export function RealFacts(
  Overrides: Partial<SystemFacts> &
    Pick<SystemFacts, 'ExecPath' | 'AppPath' | 'ProfileDirectory' | 'HomeDirectory'>
): SystemFacts {
  return {
    Platform: process.platform,
    Env: process.env,
    Uid: typeof process.getuid === 'function' ? process.getuid() : null,
    Exists: (File) => fs.existsSync(File),
    WriteFile: (File, Contents, Mode) => {
      fs.mkdirSync(path.dirname(File), { recursive: true });
      fs.writeFileSync(File, Contents, Mode === undefined ? {} : { mode: Mode });
      // An existing file keeps its old mode otherwise.
      if (Mode !== undefined && process.platform !== 'win32') fs.chmodSync(File, Mode);
    },
    Run,
    ...Overrides,
  };
}

// Named for whoever reads a rule back: where this app's own rule would be.
export { SudoersFileFor };
