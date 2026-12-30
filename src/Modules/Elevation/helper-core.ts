// What the administrator helper does with what it is asked: start a program
// with its output piped back, or a shell on a pseudo-terminal, as the account
// the helper itself runs as.
//
// Handed everything it touches (how to start a process, how to get a
// pseudo-terminal, where to send messages), so it runs under `node --test`
// without administrator rights, without Electron and without node-pty.
//
// The helper is split by concern: what it has running and how their output
// reaches the client (./helper-entries), and starting a program or a shell
// (./helper-start).
import type { ChildProcess, SpawnOptions } from 'child_process';

import { Kill, LetGo, Quietly, Send, type HelperState, type PtyEntry } from './helper-entries';
import { StartPipe, StartPty } from './helper-start';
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
  /**
   * Answers false when the client is not keeping up and what was sent is
   * waiting in memory: nothing more is read from what is running until
   * `Drained` is called.
   */
  Send(Message: FromHelper): boolean | void;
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
  /** The client has caught up with what was sent (see `Send`). */
  Drained(): void;
  /** Nothing running, and nothing still holding output open. */
  IsIdle(): boolean;
}

// How long a shell gets to go once its terminal has gone, before it is killed.
const PTY_KILL_GRACE_MS = 3000;

function IsStringArray(Value: unknown): Value is string[] {
  return Array.isArray(Value) && Value.every((Item) => typeof Item === 'string');
}

export function CreateHelper(Deps: HelperDependencies): Helper {
  const State: HelperState = {
    Deps,
    Entries: new Map(),
    Connected: true,
    Congested: false,
  };
  const { Entries } = State;

  return {
    Handle(Message: ToHelper): void {
      if (!Message || typeof Message !== 'object') return;
      if (Message.T === 'spawn') {
        // Nothing new is started for a client that has gone.
        if (!State.Connected) return;
        if (!Number.isInteger(Message.ID) || Entries.has(Message.ID)) return;
        if (!IsStringArray(Message.Args)) {
          Send(State, {
            T: 'error',
            ID: Message.ID,
            Message: 'The arguments were not a list of text',
          });
          return;
        }
        if (Message.Kind === 'pty') StartPty(State, Message);
        else if (Message.Kind === 'pipe') StartPipe(State, Message);
        else
          Send(State, {
            T: 'error',
            ID: Message.ID,
            Message: 'Not something the helper can start',
          });
        return;
      }
      if (!('ID' in Message)) return;
      const Entry = Entries.get(Message.ID);
      if (!Entry) return;
      if (Message.T === 'kill') {
        Kill(State, Entry, Message.Signal);
        return;
      }
      if (Entry.Kind === 'pipe') {
        const { stdin } = Entry.Child;
        if (!Entry.Listens) return;
        if (Message.T === 'end') Quietly(() => stdin?.end());
        else if (Message.T === 'input' && typeof Message.Data === 'string') {
          Quietly(() => stdin?.write(Message.Data));
        }
        return;
      }
      if (Message.T === 'input') {
        if (typeof Message.Data === 'string') Quietly(() => Entry.Pty.write(Message.Data));
      } else if (Message.T === 'resize') {
        if (Number.isInteger(Message.Cols) && Number.isInteger(Message.Rows)) {
          Quietly(() => Entry.Pty.resize(Message.Cols, Message.Rows));
        }
      } else if (Message.T === 'pause') {
        Entry.Paused = true;
        Quietly(() => Entry.Pty.pause());
      } else if (Message.T === 'resume') {
        Entry.Paused = false;
        if (!State.Congested) Quietly(() => Entry.Pty.resume());
      }
    },

    Disconnect(): void {
      if (!State.Connected) return;
      State.Connected = false;
      // Nothing is sent any more, so nothing waits: programs are read to their
      // end again, as they must be (see StartPipe).
      State.Congested = false;
      for (const Entry of Entries.values()) {
        if (Entry.Kind !== 'pipe') continue;
        LetGo(Entry);
        if (Entry.Listens) Quietly(() => Entry.Child.stdin?.end());
      }
      const Terminals = [...Entries.values()].filter(
        (Entry): Entry is PtyEntry => Entry.Kind === 'pty'
      );
      for (const Entry of Terminals) {
        // Held back for a reader that has gone: let it run to its end.
        Quietly(() => Entry.Pty.resume());
        Kill(State, Entry, undefined);
      }
      if (Terminals.length === 0 || Deps.Platform === 'win32') return;
      // A shell that ignores the hang-up is not left behind as root.
      const Escalation = setTimeout(() => {
        for (const Entry of Terminals) {
          if ([...Entries.values()].includes(Entry)) Kill(State, Entry, 'SIGKILL');
        }
      }, PTY_KILL_GRACE_MS);
      if (typeof Escalation.unref === 'function') Escalation.unref();
    },

    Drained(): void {
      if (!State.Congested) return;
      State.Congested = false;
      for (const Entry of Entries.values()) LetGo(Entry);
    },

    IsIdle(): boolean {
      return Entries.size === 0;
    },
  };
}
