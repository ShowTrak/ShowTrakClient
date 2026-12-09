// What the administrator helper does with what it is asked: start a program
// with its output piped back, or a shell on a pseudo-terminal, as the account
// the helper itself runs as.
//
// Handed everything it touches (how to start a process, how to get a
// pseudo-terminal, where to send messages), so it runs under `node --test`
// without administrator rights, without Electron and without node-pty.
import type { ChildProcess, SpawnOptions } from 'child_process';

import type { FromHelper, ToHelper } from './wire';

/** The part of a node-pty terminal the helper uses. */
export interface HelperPty {
  pid: number;
  onData(Listener: (Data: string) => void): unknown;
  onExit(Listener: (Event: { exitCode: number; signal?: number }) => void): unknown;
  write(Data: string): void;
  resize(Cols: number, Rows: number): void;
  pause(): void;
  resume(): void;
  kill(Signal?: string): void;
}

/** The account the helper runs as: root, or the same user elevated. */
export interface HelperIdentity {
  Home: string | null;
  User: string | null;
  Shell: string | null;
}

export interface HelperDependencies {
  Platform: NodeJS.Platform;
  /** The helper's own environment: what the system gave an administrator. */
  Env: NodeJS.ProcessEnv;
  Identity: HelperIdentity;
  Spawn(File: string, Args: string[], Options: SpawnOptions): ChildProcess;
  /** Throws, with the reason, when this machine has no pseudo-terminal to give. */
  SpawnPty(
    File: string,
    Args: string[],
    Options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }
  ): HelperPty;
  /** How a shell is started as a login shell (see Terminal/shells). */
  LoginArgs(File: string): string[];
  Send(Message: FromHelper): void;
  Log(Message: string): void;
}

export interface Helper {
  Handle(Message: ToHelper): void;
  /**
   * The client has gone. Terminals end with it, as they do with the server's
   * connection. Programs are left to finish: one of them may have started the
   * show.
   */
  Disconnect(): void;
  /** Nothing running, and nothing still holding output open. */
  IsIdle(): boolean;
}

interface PipeEntry {
  Kind: 'pipe';
  Child: ChildProcess;
}

interface PtyEntry {
  Kind: 'pty';
  Pty: HelperPty;
}

const SAFE_SIGNALS = new Set(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP']);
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
// How long a shell gets to go once its terminal has gone, before it is killed.
const PTY_KILL_GRACE_MS = 3000;

function Reason(Err: unknown): string {
  return Err instanceof Error && Err.message ? Err.message : String(Err);
}

function IsStringArray(Value: unknown): Value is string[] {
  return Array.isArray(Value) && Value.every((Item) => typeof Item === 'string');
}

function CleanEnvironment(Value: unknown): Record<string, string> {
  const Result: Record<string, string> = {};
  if (!Value || typeof Value !== 'object') return Result;
  for (const [Name, Text] of Object.entries(Value as Record<string, unknown>)) {
    if (typeof Text === 'string' && Name.length > 0 && !Name.includes('=')) Result[Name] = Text;
  }
  return Result;
}

export function CreateHelper(Deps: HelperDependencies): Helper {
  const Entries = new Map<number, PipeEntry | PtyEntry>();
  let Connected = true;

  const Send = (Message: FromHelper): void => {
    if (!Connected) return;
    try {
      Deps.Send(Message);
    } catch (Err) {
      Deps.Log(`Could not send to the client: ${Reason(Err)}`);
    }
  };

  /**
   * The environment a program is started with: the one the client asked for
   * (its own, with the show's variables), and on macOS and Linux the identity
   * of the account that will run it. A program told it is root while HOME
   * names somebody else's folder leaves root-owned files there.
   */
  const EnvironmentFor = (Asked: Record<string, string>): Record<string, string> => {
    const Result: Record<string, string> = { ...Asked, SHOWTRAK_ELEVATED: '1' };
    if (Deps.Platform === 'win32') return Result;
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
  };

  const LoginEnvironment = (Asked: Record<string, string>): Record<string, string> => {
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
  };

  const StartPipe = (Message: Extract<ToHelper, { T: 'spawn' }>): void => {
    const { ID } = Message;
    if (typeof Message.File !== 'string' || Message.File.length === 0) {
      Send({ T: 'error', ID, Message: 'No program was named' });
      return;
    }
    let Child: ChildProcess;
    try {
      Child = Deps.Spawn(Message.File, Message.Args, {
        cwd: Message.Cwd || Deps.Identity.Home || undefined,
        env: EnvironmentFor(CleanEnvironment(Message.Env)),
        windowsHide: true,
      });
    } catch (Err) {
      Send({ T: 'error', ID, Message: Reason(Err) });
      return;
    }
    const Entry: PipeEntry = { Kind: 'pipe', Child };
    Entries.set(ID, Entry);

    Child.on('spawn', () => Send({ T: 'started', ID, Pid: Child.pid ?? null }));
    // Output is read for as long as anything holds it open, whether or not
    // anybody is still listening: a program the script started can inherit
    // these pipes, and would block (or be handed EPIPE) the moment we stopped.
    Child.stdout?.on('data', (Data: Buffer) =>
      Send({ T: 'data', ID, S: 'o', D: Data.toString('base64') })
    );
    Child.stderr?.on('data', (Data: Buffer) =>
      Send({ T: 'data', ID, S: 'e', D: Data.toString('base64') })
    );
    Child.on('error', (Err) => {
      // Never started (a started process reports its end through 'close').
      if (Child.pid === undefined) Entries.delete(ID);
      Send({ T: 'error', ID, Message: Reason(Err) });
    });
    Child.on('exit', (Code, Signal) => Send({ T: 'exit', ID, Code, Signal }));
    Child.on('close', (Code, Signal) => {
      Entries.delete(ID);
      Send({ T: 'close', ID, Code, Signal });
    });
  };

  const StartPty = (Message: Extract<ToHelper, { T: 'spawn' }>): void => {
    const { ID } = Message;
    // No program named: a login shell of the account this runs as, which is
    // what "sudo -i" gives.
    const File =
      typeof Message.File === 'string' && Message.File.length > 0
        ? Message.File
        : Deps.Identity.Shell || (Deps.Platform === 'win32' ? null : '/bin/sh');
    if (!File) {
      Send({ T: 'error', ID, Message: 'No shell was named' });
      return;
    }
    const OwnShell = !Message.File;
    const Args = OwnShell ? Deps.LoginArgs(File) : Message.Args;
    const Asked = CleanEnvironment(Message.Env);
    // The account's own login shell starts the way "sudo -i" starts it: from
    // a clean environment, not the one of whoever uses the client. Nothing of
    // theirs (a runtime folder, a session bus, an agent socket) is then
    // written to as root. A named program keeps what the client asked for.
    const Env = EnvironmentFor(
      OwnShell && Deps.Platform !== 'win32' ? LoginEnvironment(Asked) : Asked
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
      Send({ T: 'error', ID, Message: Reason(Err) });
      return;
    }
    Entries.set(ID, { Kind: 'pty', Pty });
    Pty.onData((Data) => {
      if (typeof Data === 'string' && Data.length > 0) Send({ T: 'data', ID, S: 't', D: Data });
    });
    Pty.onExit((Event) => {
      Entries.delete(ID);
      Send({
        T: 'exit',
        ID,
        Code: Number.isInteger(Event.exitCode) ? Event.exitCode : null,
        Signal: Event.signal ? Event.signal : null,
      });
    });
    Send({ T: 'started', ID, Pid: Pty.pid ?? null });
  };

  const Quietly = (Step: () => void): void => {
    try {
      Step();
    } catch {
      // Already gone: there is nothing to do about it.
    }
  };

  const Kill = (Entry: PipeEntry | PtyEntry, Signal: unknown): void => {
    const Named = typeof Signal === 'string' && SAFE_SIGNALS.has(Signal) ? Signal : undefined;
    if (Entry.Kind === 'pipe') {
      Quietly(() => Entry.Child.kill(Named as NodeJS.Signals | undefined));
      return;
    }
    // A Windows pseudo-terminal takes no signals: it is simply closed.
    Quietly(() => Entry.Pty.kill(Deps.Platform === 'win32' ? undefined : Named));
  };

  return {
    Handle(Message: ToHelper): void {
      if (!Message || typeof Message !== 'object') return;
      if (Message.T === 'spawn') {
        if (!Number.isInteger(Message.ID) || Entries.has(Message.ID)) return;
        if (!IsStringArray(Message.Args)) {
          Send({ T: 'error', ID: Message.ID, Message: 'The arguments were not a list of text' });
          return;
        }
        if (Message.Kind === 'pty') StartPty(Message);
        else if (Message.Kind === 'pipe') StartPipe(Message);
        else Send({ T: 'error', ID: Message.ID, Message: 'Not something the helper can start' });
        return;
      }
      if (!('ID' in Message)) return;
      const Entry = Entries.get(Message.ID);
      if (!Entry) return;
      if (Message.T === 'kill') {
        Kill(Entry, Message.Signal);
        return;
      }
      if (Entry.Kind !== 'pty') return;
      if (Message.T === 'input') {
        if (typeof Message.Data === 'string') Quietly(() => Entry.Pty.write(Message.Data));
      } else if (Message.T === 'resize') {
        if (Number.isInteger(Message.Cols) && Number.isInteger(Message.Rows)) {
          Quietly(() => Entry.Pty.resize(Message.Cols, Message.Rows));
        }
      } else if (Message.T === 'pause') {
        Quietly(() => Entry.Pty.pause());
      } else if (Message.T === 'resume') {
        Quietly(() => Entry.Pty.resume());
      }
    },

    Disconnect(): void {
      if (!Connected) return;
      Connected = false;
      const Terminals = [...Entries.values()].filter(
        (Entry): Entry is PtyEntry => Entry.Kind === 'pty'
      );
      for (const Entry of Terminals) {
        // Held back for a reader that has gone: let it run to its end.
        Quietly(() => Entry.Pty.resume());
        Kill(Entry, undefined);
      }
      if (Terminals.length === 0 || Deps.Platform === 'win32') return;
      // A shell that ignores the hang-up is not left behind as root.
      const Escalation = setTimeout(() => {
        for (const Entry of Terminals) {
          if ([...Entries.values()].includes(Entry)) Kill(Entry, 'SIGKILL');
        }
      }, PTY_KILL_GRACE_MS);
      if (typeof Escalation.unref === 'function') Escalation.unref();
    },

    IsIdle(): boolean {
      return Entries.size === 0;
    },
  };
}
