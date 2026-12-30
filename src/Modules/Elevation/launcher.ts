// How the system is asked to start the administrator helper, and what it takes
// to let it: everything here is text and decisions, with nothing run.
//
// The helper is this app, started with one extra flag. What starts it with
// administrator rights, without anybody at the machine being asked each time:
//
//   Windows       a scheduled task that runs with the highest privileges of
//                 the signed-in account. The account starts its own task
//                 whenever it likes; registering the task takes an
//                 administrator's approval, once.
//   macOS, Linux  a sudo rule that lets this account start exactly this
//                 command as root with no password. Writing the rule takes an
//                 administrator's approval, once. An account that already has
//                 sudo without a password needs no rule at all.
//
// Either way the approval is for this account: whatever runs as it can then
// have administrator rights too, the same as for an account with sudo and no
// password. That is said where the helper is installed.
import crypto from 'crypto';
import path from 'path';

import { HELPER_FLAG, RENDEZVOUS_FLAG } from './wire';

export interface HelperCommand {
  File: string;
  Args: string[];
}

export interface CommandOptions {
  Platform: NodeJS.Platform;
  /** The program this app is running as. */
  ExecPath: string;
  /** The app's folder when it is run from source (`electron <folder>`); null once packaged. */
  AppPath: string | null;
  /** Windows: the note the client leaves for the helper (see wire.Rendezvous). */
  RendezvousFile: string | null;
  Exists: (File: string) => boolean;
}

/**
 * Windows installs each version in its own folder and leaves a small program
 * beside them that starts the newest. The task names that one, so it still
 * works after an update.
 */
export function StablePathFor(ExecPath: string, Exists: (File: string) => boolean): string {
  const Folder = path.win32.dirname(ExecPath);
  if (!/^app-\d/i.test(path.win32.basename(Folder))) return ExecPath;
  const Stub = path.win32.join(path.win32.dirname(Folder), path.win32.basename(ExecPath));
  return Exists(Stub) ? Stub : ExecPath;
}

/** The command line that is the helper, on this machine. */
export function HelperCommandFor(Options: CommandOptions): HelperCommand {
  const App = Options.AppPath ? [Options.AppPath] : [];
  if (Options.Platform === 'win32') {
    return {
      File: StablePathFor(Options.ExecPath, Options.Exists),
      Args: [
        ...App,
        HELPER_FLAG,
        ...(Options.RendezvousFile ? [`${RENDEZVOUS_FLAG}${Options.RendezvousFile}`] : []),
      ],
    };
  }
  if (Options.Platform === 'linux') {
    // Chromium refuses to start as root with its sandbox on, and wants a
    // display it will not have: the helper opens no window and loads no page.
    return {
      File: Options.ExecPath,
      Args: ['--no-sandbox', '--ozone-platform=headless', ...App, HELPER_FLAG],
    };
  }
  return { File: Options.ExecPath, Args: [...App, HELPER_FLAG] };
}

// --- macOS and Linux: sudo ---------------------------------------------------

/** Where sudo is found. Never looked up on PATH: PATH is the user's to change. */
export const SUDO_CANDIDATES = [
  '/usr/bin/sudo',
  '/bin/sudo',
  '/usr/local/bin/sudo',
  '/run/wrappers/bin/sudo',
];

/** The folder sudo reads extra rules from. */
export const SUDOERS_FOLDER = '/etc/sudoers.d';

/** The rule's file. A name with a dot in it would be ignored by sudo. */
export function SudoersFileFor(Uid: number): string {
  return path.posix.join(SUDOERS_FOLDER, `showtrak-client-helper-${Uid}`);
}

export interface SudoersOptions {
  /**
   * Write a space in the program's path as `?` (any one character) instead of
   * `\\ `. For sudo-rs, the sudo of Ubuntu from 25.10: it reads a rule with an
   * escaped space, lists it, and then never matches it. `?` is the closest it
   * has. The rule is this account's alone, and the account it lets in already
   * gets everything the helper gives, so a look-alike path gains it nothing.
   */
  SpaceAsWildcard?: boolean;
}

/** Whether `sudo --version` is sudo-rs speaking ("sudo-rs 0.2.13"). */
export function IsSudoRs(VersionOutput: unknown): boolean {
  return typeof VersionOutput === 'string' && /^\s*sudo-rs\b/i.test(VersionOutput);
}

// How a command is written into a rule.
//
// sudo's rule syntax gives a meaning to `, : = #` and to a space; each is
// written with a backslash before it, and that is all a backslash can be put
// before. The rest of what it gives a meaning to cannot be written down as
// itself at all: `* ? [ ]` are wildcards in a command's path, with no way to
// say "this very character", and a backslash is only ever an escape. So a
// command with one of those is not something a rule can name exactly, and no
// rule is offered for it (IsSafeForSudoers). Quotes, `!` and the like are
// ordinary characters in a path and are written as they are: escaped, the rule
// would not parse.
const ESCAPED_IN_RULE = /[,:=#]/g;
const NOT_IN_A_RULE_PATH = /[*?[\]\\]/;
// An argument is matched as text, with wildcards of its own, and one that
// starts `^` is a regular expression. Everything this app ever passes is a
// plain flag or a folder, so anything out of the ordinary is simply refused.
const NOT_IN_A_RULE_ARGUMENT = /[*?[\]\\!'"^$]/;
// Nothing a rule's one line could not hold, and nothing invisible.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

function EscapeForSudoers(Text: string, IsPath: boolean, SpaceAsWildcard = false): string {
  const Escaped = Text.replace(ESCAPED_IN_RULE, (Character) => `\\${Character}`);
  return IsPath ? Escaped.replace(/ /g, SpaceAsWildcard ? '?' : '\\ ') : Escaped;
}

/** True when the command can be written into a rule and mean what it says. */
export function IsSafeForSudoers(Command: HelperCommand): boolean {
  const Plain = (Text: string): boolean =>
    Text.length > 0 && !CONTROL_CHARACTER.test(Text) && Text.trim() === Text;
  if (!Plain(Command.File) || !path.posix.isAbsolute(Command.File)) return false;
  // In the path a space can be written down; a tab or the like cannot.
  if (/[^\S ]/.test(Command.File)) return false;
  if (NOT_IN_A_RULE_PATH.test(Command.File)) return false;
  // An argument with a space in it would read as two.
  return Command.Args.every(
    (Argument) => Plain(Argument) && !/\s/.test(Argument) && !NOT_IN_A_RULE_ARGUMENT.test(Argument)
  );
}

/**
 * The rule itself: this account, this command, as root, no password. Throws
 * for a command a rule cannot name exactly (see IsSafeForSudoers): a rule that
 * meant something else would be worse than none.
 */
export function SudoersRule(
  Uid: number,
  Command: HelperCommand,
  Options: SudoersOptions = {}
): string {
  if (!IsSafeForSudoers(Command)) {
    throw new Error('This command cannot be written into a sudo rule');
  }
  const Line = [
    EscapeForSudoers(Command.File, true, Options.SpaceAsWildcard === true),
    ...Command.Args.map((Argument) => EscapeForSudoers(Argument, false)),
  ].join(' ');
  return [
    '# ShowTrak Client administrator helper.',
    "# Lets this account start ShowTrak Client's helper as root without a",
    '# password, so ShowTrak Server can run scripts and Live Terminal sessions',
    '# as administrator on this machine. Delete this file to take that away.',
    `#${Uid} ALL=(root) NOPASSWD: ${Line}`,
    '',
  ].join('\n');
}

function ShellQuote(Text: string): string {
  return `'${Text.replace(/'/g, `'\\''`)}'`;
}

/**
 * What an administrator runs to put the rule in place: copied from a file this
 * app wrote, checked by sudo's own checker before it is trusted (and not put in
 * place at all where there is no checker), and moved in whole so sudo never
 * reads half of it. Plain `sh`, for any of the three ways
 * it gets run (the system's prompt, pkexec, or by hand).
 */
export function InstallScript(RuleFile: string, Uid: number): string {
  const Target = SudoersFileFor(Uid);
  return [
    'set -e',
    'umask 077',
    `D=${ShellQuote(SUDOERS_FOLDER)}`,
    'if [ ! -d "$D" ]; then echo "sudo on this machine has no $D folder to add a rule to." >&2; exit 3; fi',
    'T="$D/.showtrak-client-helper.$$"',
    `cp ${ShellQuote(RuleFile)} "$T"`,
    'chown 0:0 "$T"',
    'chmod 0440 "$T"',
    'V=""',
    'for P in /usr/sbin/visudo /usr/bin/visudo /sbin/visudo /usr/local/sbin/visudo /run/wrappers/bin/visudo /run/current-system/sw/bin/visudo; do if [ -x "$P" ]; then V="$P"; break; fi; done',
    // Never put in place unchecked: a rule sudo cannot read can stop sudo
    // working for everybody on the machine.
    'if [ -z "$V" ]; then rm -f "$T"; echo "This machine has no visudo to check the rule with, so it was not installed." >&2; exit 5; fi',
    'if ! "$V" -cf "$T" >/dev/null 2>&1; then rm -f "$T"; echo "sudo did not accept the rule." >&2; exit 4; fi',
    `mv -f "$T" ${ShellQuote(Target)}`,
    '',
  ].join('\n');
}

export function RemoveScript(Uid: number): string {
  return ['set -e', `rm -f ${ShellQuote(SudoersFileFor(Uid))}`, ''].join('\n');
}

/** For AppleScript's `do shell script "..."`. */
export function AppleScriptQuote(Text: string): string {
  return `"${Text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// --- Windows: a scheduled task -------------------------------------------------

const TASK_FOLDER = 'ShowTrak';

/**
 * The task's name. One per account, and per place the client keeps its data:
 * two copies of the client pointed at different folders (a test beside the
 * real one) each have their own.
 */
export function TaskNameFor(User: string, RendezvousFile: string, DefaultFile: string): string {
  const Clean = User.replace(/[\\/:*?"<>|]/g, '_').slice(0, 64) || 'user';
  const Base = `${TASK_FOLDER}\\Client Administrator Helper (${Clean})`;
  if (RendezvousFile.toLowerCase() === DefaultFile.toLowerCase()) return Base;
  const Tag = crypto.createHash('sha256').update(RendezvousFile.toLowerCase()).digest('hex');
  return `${Base} ${Tag.slice(0, 8)}`;
}

/** One argument, quoted the way Windows programs read their command line. */
export function QuoteWindowsArgument(Argument: string): string {
  if (Argument.length > 0 && !/[\s"]/.test(Argument)) return Argument;
  // Backslashes only matter before a quote (or the closing one): doubled there.
  const Escaped = Argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${Escaped}"`;
}

function XmlEscape(Text: string): string {
  return Text.replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Which command a task was written for, in plain letters. schtasks writes a task
 * out in the console's code page, so the path of an account called José does not
 * come back as it was put in, and one in another alphabet comes back as `???`.
 */
function TaskMark(Command: HelperCommand): string {
  const Line = [Command.File.toLowerCase(), ...Command.Args].join('\n');
  return `ShowTrak Client ${crypto.createHash('sha256').update(Line).digest('hex').slice(0, 16)}`;
}

/**
 * The task, as Task Scheduler stores one. Started only on demand, as the
 * signed-in account with the most rights it has, at normal priority (a task's
 * default is below normal, and the show's own programs are started from here),
 * for as long as it likes, however many at once.
 */
export function TaskXml(Sid: string, Command: HelperCommand): string {
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Author>ShowTrak Client</Author>',
    `    <Source>${TaskMark(Command)}</Source>`,
    '    <Description>Lets ShowTrak Client run scripts and Live Terminal sessions as administrator, control services and applications, and reach every file, when ShowTrak Server asks for it, without a prompt at this machine. Delete this task to take that away.</Description>',
    '  </RegistrationInfo>',
    '  <Triggers />',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${XmlEscape(Sid)}</UserId>`,
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>HighestAvailable</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>false</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <IdleSettings>',
    '      <StopOnIdleEnd>false</StopOnIdleEnd>',
    '      <RestartOnIdle>false</RestartOnIdle>',
    '    </IdleSettings>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>4</Priority>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${XmlEscape(Command.File)}</Command>`,
    `      <Arguments>${XmlEscape(Command.Args.map(QuoteWindowsArgument).join(' '))}</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
}

function XmlUnescape(Text: string): string {
  return Text.replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function TagText(Xml: string, Tag: string): string | null {
  const Match = new RegExp(`<${Tag}>([\\s\\S]*?)</${Tag}>`, 'i').exec(Xml);
  return Match && typeof Match[1] === 'string' ? XmlUnescape(Match[1].trim()) : null;
}

export interface RegisteredTask {
  Command: string | null;
  Arguments: string | null;
  RunLevel: string | null;
  /** Set by this app (TaskMark); missing from a task registered before it was. */
  Source?: string;
  Enabled: boolean;
}

/** What `schtasks /query /xml` says of a task. */
export function ParseTaskXml(Xml: unknown): RegisteredTask | null {
  if (typeof Xml !== 'string' || !/<Task[\s>]/i.test(Xml)) return null;
  const Source = TagText(Xml, 'Source');
  return {
    Command: TagText(Xml, 'Command'),
    Arguments: TagText(Xml, 'Arguments'),
    RunLevel: TagText(Xml, 'RunLevel'),
    ...(Source === null ? {} : { Source }),
    // Absent means enabled.
    Enabled: (TagText(Xml, 'Enabled') ?? 'true').toLowerCase() !== 'false',
  };
}

/** Whether the registered task is the one this app would register now. */
export function TaskMatches(Task: RegisteredTask | null, Command: HelperCommand): boolean {
  if (!Task || !Task.Enabled) return false;
  if ((Task.RunLevel ?? '').toLowerCase() !== 'highestavailable') return false;
  if (Task.Source === TaskMark(Command)) return true;
  // Registered before tasks carried the mark.
  if ((Task.Command ?? '').toLowerCase() !== Command.File.toLowerCase()) return false;
  return (Task.Arguments ?? '') === Command.Args.map(QuoteWindowsArgument).join(' ');
}

/**
 * `whoami /user /fo csv /nh`: "machine\name","S-1-5-21-..."
 * `Domain` is where the name is said to be from: this machine's own name for a
 * local account, a domain's for one of its accounts; null when none is given.
 */
export function ParseWhoAmI(
  Output: unknown
): { Name: string; Domain: string | null; Sid: string } | null {
  if (typeof Output !== 'string') return null;
  const Match = /"([^"]+)"\s*,\s*"(S-1-[0-9-]+)"/.exec(Output);
  if (!Match || !Match[1] || !Match[2]) return null;
  const Cut = Match[1].lastIndexOf('\\');
  const Name = Cut === -1 ? Match[1] : Match[1].slice(Cut + 1);
  const Domain = Cut > 0 ? Match[1].slice(0, Cut) : null;
  return { Name, Domain, Sid: Match[2] };
}

/**
 * What an account is called in its task's name. A local account goes by its
 * name alone; one from anywhere else carries where it is from, so that a
 * domain's `sam` and this machine's own `sam` each have a task of their own.
 */
export function AccountLabel(Name: string, Domain: string | null, Machine: string | null): string {
  if (!Domain || (Machine && Domain.toLowerCase() === Machine.toLowerCase())) return Name;
  return `${Name}@${Domain}`;
}

// The local Administrators group, by number: in the token of every member,
// listed as "deny only" for one who is not running elevated.
const ADMINISTRATORS = /\bS-1-5-32-544\b/;

/** Whether `whoami /groups` shows an account that is an administrator. */
export function ParseIsAdministrator(Output: unknown): boolean {
  return typeof Output === 'string' && ADMINISTRATORS.test(Output);
}
