// Starting what the client asks the administrator helper for: a program with
// its output piped back, or a shell on a pseudo-terminal, each with the
// environment that suits the account it runs as.
import type { ChildProcess } from 'child_process';

import type { HelperDependencies, HelperPty } from './helper-core';
import {
  Hold,
  Reason,
  Send,
  type HelperState,
  type PipeEntry,
  type PtyEntry,
} from './helper-entries';
import type { ToHelper } from './wire';

// What a login shell of the helper's own account is given. From the helper's
// environment (the clean one the system gave an administrator): where to look
// for programs, the locale and the time zone. From the client: what describes
// the terminal at the far end, and the locale where the helper has none.
const LOGIN_FROM_HELPER = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'];
const LOGIN_FROM_CLIENT = [
  'TERM',
  'COLORTERM',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
];
// What a program started as another account is not handed from the client's
// environment: each names somewhere that belongs to whoever uses the client (a
// runtime folder, their settings and caches, their temporary folder, their
// session bus). Told of them, a program running as root writes there, and
// leaves files behind that their owner can no longer change or remove.
const NOT_FOR_ANOTHER_ACCOUNT = [
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'TMPDIR',
  'DBUS_SESSION_BUS_ADDRESS',
];

function CleanEnvironment(Value: unknown): Record<string, string> {
  const Result: Record<string, string> = {};
  if (!Value || typeof Value !== 'object') return Result;
  for (const [Name, Text] of Object.entries(Value as Record<string, unknown>)) {
    if (typeof Text === 'string' && Name.length > 0 && !Name.includes('=')) Result[Name] = Text;
  }
  return Result;
}

/**
 * The environment a program is started with: the one the client asked for
 * (its own, with the show's variables), and on macOS and Linux the identity
 * of the account that will run it, without what points into the folders of
 * whoever uses the client. A program told it is root while HOME names
 * somebody else's folder leaves root-owned files there.
 */
function EnvironmentFor(
  Deps: HelperDependencies,
  Asked: Record<string, string>
): Record<string, string> {
  const Result: Record<string, string> = { ...Asked, SHOWTRAK_ELEVATED: '1' };
  if (Deps.Platform === 'win32') return Result;
  for (const Name of NOT_FOR_ANOTHER_ACCOUNT) delete Result[Name];
  if (Deps.Identity.Home) Result.HOME = Deps.Identity.Home;
  if (Deps.Identity.User) {
    Result.USER = Deps.Identity.User;
    Result.LOGNAME = Deps.Identity.User;
  }
  // Who asked, the way sudo says it: scripts written to be run with sudo
  // look for these.
  for (const Name of ['SUDO_USER', 'SUDO_UID', 'SUDO_GID']) {
    const Value = Deps.Env[Name];
    if (typeof Value === 'string' && Value.length > 0) Result[Name] = Value;
  }
  return Result;
}

function LoginEnvironment(
  Deps: HelperDependencies,
  Asked: Record<string, string>
): Record<string, string> {
  const Result: Record<string, string> = {};
  for (const Name of LOGIN_FROM_HELPER) {
    const Value = Deps.Env[Name];
    if (typeof Value === 'string' && Value.length > 0) Result[Name] = Value;
  }
  for (const Name of LOGIN_FROM_CLIENT) {
    const Value = Asked[Name];
    if (typeof Value === 'string' && Value.length > 0 && !Result[Name]) Result[Name] = Value;
  }
  return Result;
}

export function StartPipe(State: HelperState, Message: Extract<ToHelper, { T: 'spawn' }>): void {
  const { Deps, Entries } = State;
  const { ID } = Message;
  if (typeof Message.File !== 'string' || Message.File.length === 0) {
    Send(State, { T: 'error', ID, Message: 'No program was named' });
    return;
  }
  let Child: ChildProcess;
  try {
    Child = Deps.Spawn(Message.File, Message.Args, {
      cwd: Message.Cwd || Deps.Identity.Home || undefined,
      env: EnvironmentFor(Deps, CleanEnvironment(Message.Env)),
      windowsHide: true,
      windowsVerbatimArguments: Message.Verbatim === true,
    });
  } catch (Err) {
    Send(State, { T: 'error', ID, Message: Reason(Err) });
    return;
  }
  const Entry: PipeEntry = { Kind: 'pipe', Child, Listens: Message.Listens === true };
  // It may end while something is on its way to it. Its end is said below.
  Child.stdin?.on('error', () => {});
  Entries.set(ID, Entry);
  if (State.Congested) Hold(Entry);

  Child.on('spawn', () => Send(State, { T: 'started', ID, Pid: Child.pid ?? null }));
  // Output is read for as long as anything holds it open, whether or not
  // anybody is still listening: a program the script started can inherit
  // these pipes, and would block (or be handed EPIPE) the moment we stopped.
  Child.stdout?.on('data', (Data: Buffer) =>
    Send(State, { T: 'data', ID, S: 'o', D: Data.toString('base64') })
  );
  Child.stderr?.on('data', (Data: Buffer) =>
    Send(State, { T: 'data', ID, S: 'e', D: Data.toString('base64') })
  );
  Child.on('error', (Err) => {
    // Never started (a started process reports its end through 'close').
    if (Child.pid === undefined) Entries.delete(ID);
    Send(State, { T: 'error', ID, Message: Reason(Err) });
  });
  Child.on('exit', (Code, Signal) => Send(State, { T: 'exit', ID, Code, Signal }));
  Child.on('close', (Code, Signal) => {
    Entries.delete(ID);
    Send(State, { T: 'close', ID, Code, Signal });
  });
}

export function StartPty(State: HelperState, Message: Extract<ToHelper, { T: 'spawn' }>): void {
  const { Deps, Entries } = State;
  const { ID } = Message;
  // No program named: a login shell of the account this runs as, which is
  // what "sudo -i" gives.
  // Named only by text: anything else in its place is no name at all, and
  // gets the account's own shell started its own way, not that shell with
  // whatever arguments and environment came along.
  const Named = typeof Message.File === 'string' && Message.File.length > 0 ? Message.File : null;
  const File = Named ?? (Deps.Identity.Shell || (Deps.Platform === 'win32' ? null : '/bin/sh'));
  if (!File) {
    Send(State, { T: 'error', ID, Message: 'No shell was named' });
    return;
  }
  const OwnShell = Named === null;
  const Args = OwnShell ? Deps.LoginArgs(File) : Message.Args;
  const Asked = CleanEnvironment(Message.Env);
  // The account's own login shell starts the way "sudo -i" starts it: from
  // a clean environment, not the one of whoever uses the client. Nothing of
  // theirs (a runtime folder, a session bus, an agent socket) is then
  // written to as root. A named program keeps what the client asked for.
  const Env = EnvironmentFor(
    Deps,
    OwnShell && Deps.Platform !== 'win32' ? LoginEnvironment(Deps, Asked) : Asked
  );
  if (Deps.Platform !== 'win32') Env.SHELL = File;
  let Pty: HelperPty;
  try {
    Pty = Deps.SpawnPty(File, Args, {
      name: 'xterm-256color',
      cols: Number.isInteger(Message.Cols) ? (Message.Cols as number) : 80,
      rows: Number.isInteger(Message.Rows) ? (Message.Rows as number) : 24,
      cwd: Message.Cwd || Deps.Identity.Home || process.cwd(),
      env: Env,
    });
  } catch (Err) {
    Send(State, { T: 'error', ID, Message: Reason(Err) });
    return;
  }
  const Entry: PtyEntry = { Kind: 'pty', Pty, Paused: false };
  Entries.set(ID, Entry);
  if (State.Congested) Hold(Entry);
  Pty.onData((Data) => {
    if (typeof Data === 'string' && Data.length > 0)
      Send(State, { T: 'data', ID, S: 't', D: Data });
  });
  Pty.onExit((Event) => {
    Entries.delete(ID);
    Send(State, {
      T: 'exit',
      ID,
      Code: Number.isInteger(Event.exitCode) ? Event.exitCode : null,
      Signal: Event.signal ? Event.signal : null,
    });
  });
  Send(State, { T: 'started', ID, Pid: Pty.pid ?? null });
}
