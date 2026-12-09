// The client's end of the administrator helper: gets one started when
// something needs administrator rights, and hands back things that behave like
// a process or a pseudo-terminal this app started itself, so the script
// runner and the Live Terminal use them as they use their own.
//
// The meeting works the same on every system. The client listens on a socket
// only this account can reach, under a name made up on the spot, and makes a
// secret. The helper is started and told both (see ./start, and the note the
// Windows task reads). It connects; each end proves it holds the secret before
// anything is asked. The secret is used for that one start and forgotten.
import { EventEmitter } from 'events';
import fs from 'fs';
import net from 'net';
import path from 'path';

import type { PtyLike } from '../Terminal/session';
import {
  CreateReader,
  Encode,
  NewNonce,
  NewSecret,
  ProofIsValid,
  Prove,
  WIRE_VERSION,
  type FromHelper,
  type Rendezvous,
  type ToHelper,
} from './wire';

/** How long a helper gets to start and connect. An app is starting, as root. */
const CONNECT_TIMEOUT_MS = 30 * 1000;
// A start that fails this soon is tried once more straight away: Task
// Scheduler and sudo both have moments of saying no (the task still marked
// as running from the helper that has just ended, say). One that took longer
// has already used up most of what whoever is waiting will wait.
const QUICK_FAILURE_MS = 5 * 1000;
/**
 * How long a helper is kept with nothing asked of it before it is let go: an
 * idle program with administrator rights is not left running. Decided at this
 * end, which knows what it is about to ask: a helper that left by itself could
 * do so just as a request was on its way to it (it does have a limit of its
 * own, a longer one, should this end forget it: see helper-process).
 */
export const IDLE_CLOSE_MS = 2 * 60 * 1000;
/**
 * The longest a folder's path (with the `st-helper-` it starts with) may be
 * for a socket inside it to be one the system accepts: macOS stops at 104
 * characters for the whole path, Linux at 108, and after this come six made-up
 * characters and `/s`.
 */
const SOCKET_PREFIX_LIMIT = 90;

export interface BrokerDependencies {
  Platform: NodeJS.Platform;
  /** A folder of this account's own, for the socket (macOS, Linux). */
  TempDirectory: string;
  /**
   * Start the helper, telling it where to connect. `OnEnded` is called if what
   * was started ends: before the helper has connected, that is a failure.
   */
  Start(Meeting: Rendezvous, OnEnded: (Why: string) => void): void;
  /** Whatever `Start` left for the helper to read is no longer needed. */
  Cleanup?(): void;
  Log(Message: string): void;
  /**
   * True only when trying things out from source: a helper that says it has
   * no administrator rights is then used anyway.
   */
  AllowUnelevated?(): boolean;
  /**
   * The helper could not be started, a second try included. Told once for each
   * failure, however many things were waiting for it.
   */
  OnStartFailed?(Why: string): void;
  /** A helper has started and proved itself. */
  OnStarted?(): void;
  ConnectTimeoutMs?: number;
  IdleCloseMs?: number;
  QuickFailureMs?: number;
}

/** The part of a child process the script runner uses. */
export interface ElevatedProcess extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  pid: number | undefined;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(Signal?: NodeJS.Signals): boolean;
}

/** A pseudo-terminal in the helper. `Started` settles once it is known to run. */
export type ElevatedPty = PtyLike & { Started: Promise<void> };

export interface SpawnRequest {
  File: string;
  Args: string[];
  Cwd: string | null;
  Env: Record<string, string>;
}

export interface PtyRequest {
  /** Null: the login shell of the account the helper runs as. */
  File: string | null;
  Args: string[];
  Cwd: string | null;
  Env: Record<string, string>;
  Cols: number;
  Rows: number;
}

export interface Broker {
  SpawnPipe(Request: SpawnRequest): ElevatedProcess;
  SpawnPty(Request: PtyRequest): ElevatedPty;
  IsConnected(): boolean;
  /** Start the helper now, with nothing for it to do yet. Rejects when it will not start. */
  Try(): Promise<void>;
  /** Let the helper go. It ends once nothing it started is left. */
  Close(): void;
}

interface Connection {
  Socket: net.Socket;
  Handlers: Map<number, { Message(Message: FromHelper): void; Lost(Why: string): void }>;
  /** Set while nothing is asked of it: lets it go when it runs out. */
  IdleTimer: NodeJS.Timeout | null;
}

function CleanEnvironment(Env: NodeJS.ProcessEnv | Record<string, string>): Record<string, string> {
  const Result: Record<string, string> = {};
  for (const [Name, Value] of Object.entries(Env)) {
    if (typeof Value === 'string') Result[Name] = Value;
  }
  return Result;
}

export function CreateBroker(Deps: BrokerDependencies): Broker {
  let connection: Connection | null = null;
  let connecting: Promise<Connection> | null = null;
  let nextID = 1;

  // Called whenever what is asked of a helper changes. With nothing left, the
  // clock starts; with something, it stops.
  const NoteWork = (Current: Connection): void => {
    if (Current.IdleTimer) {
      clearTimeout(Current.IdleTimer);
      Current.IdleTimer = null;
    }
    if (connection !== Current || Current.Handlers.size > 0) return;
    Current.IdleTimer = setTimeout(() => {
      Current.IdleTimer = null;
      if (connection !== Current || Current.Handlers.size > 0) return;
      // Not used for anything new from here on: what is asked next gets a
      // helper of its own. This one ends once this end has gone.
      connection = null;
      Deps.Log('Administrator helper let go: nothing to do');
      Current.Socket.end();
    }, Deps.IdleCloseMs ?? IDLE_CLOSE_MS);
    if (typeof Current.IdleTimer.unref === 'function') Current.IdleTimer.unref();
  };

  const Listen = (): Promise<{ Server: net.Server; Address: string; Folder: string | null }> =>
    new Promise((Resolve, Reject) => {
      const Server = net.createServer();
      let Folder: string | null = null;
      let Address: string;
      if (Deps.Platform === 'win32') {
        Address = `\\\\.\\pipe\\showtrak-client-helper-${NewNonce()}`;
      } else {
        // A folder only this account can enter, so nobody else can reach the
        // socket in it, or put one of their own in its place. A socket's path
        // can only be so long (about a hundred characters): where this
        // account's temporary folder is deeper than that, the folder is made
        // in /tmp instead, closed to everybody else just the same.
        const Prefix = path.join(Deps.TempDirectory, 'st-helper-');
        Folder = fs.mkdtempSync(
          Prefix.length > SOCKET_PREFIX_LIMIT ? path.join('/tmp', 'st-helper-') : Prefix
        );
        Address = path.join(Folder, 's');
      }
      Server.once('error', (Err) => {
        // Nothing will ever listen there: the folder made for it goes too.
        if (Folder) fs.rm(Folder, { recursive: true, force: true }, () => {});
        Reject(new Error(`The administrator helper has nowhere to connect to: ${Err.message}`));
      });
      Server.listen(Address, () => {
        Server.removeAllListeners('error');
        Resolve({ Server, Address, Folder });
      });
    });

  const Connect = async (): Promise<Connection> => {
    const { Server, Address, Folder } = await Listen();
    const Meeting: Rendezvous = { Socket: Address, Secret: NewSecret() };

    return new Promise<Connection>((Resolve, Reject) => {
      let Settled = false;
      let Candidate: net.Socket | null = null;

      const Tidy = (): void => {
        clearTimeout(Timer);
        Server.close();
        if (Folder) fs.rm(Folder, { recursive: true, force: true }, () => {});
        try {
          Deps.Cleanup?.();
        } catch {
          // A note left behind is only a name and a secret nobody will use.
        }
      };
      const Fail = (Why: string): void => {
        if (Settled) return;
        Settled = true;
        Tidy();
        Candidate?.destroy();
        Reject(new Error(Why));
      };
      const Timer = setTimeout(
        () => Fail('The administrator helper did not start in time'),
        Deps.ConnectTimeoutMs ?? CONNECT_TIMEOUT_MS
      );

      Server.on('connection', (Socket) => {
        // One helper was started: anything after the first is not it.
        if (Candidate) {
          Socket.destroy();
          return;
        }
        Candidate = Socket;
        const Nonce = NewNonce();
        let Ready = false;
        const Current: Connection = { Socket, Handlers: new Map(), IdleTimer: null };

        const Read = CreateReader<FromHelper>(
          (Message) => {
            if (!Ready) {
              if (
                Message.T !== 'hello' ||
                Message.Version !== WIRE_VERSION ||
                typeof Message.Nonce !== 'string' ||
                !ProofIsValid(Meeting.Secret, 'helper', Nonce, Message.Proof)
              ) {
                Fail('What connected was not the administrator helper');
                return;
              }
              if (Message.Elevated !== true && Deps.AllowUnelevated?.() !== true) {
                Fail('The administrator helper started without administrator rights');
                return;
              }
              Socket.write(
                Encode({ T: 'welcome', Proof: Prove(Meeting.Secret, 'client', Message.Nonce) })
              );
              Ready = true;
              Settled = true;
              Tidy();
              connection = Current;
              Deps.Log(`Administrator helper connected (process ${Message.Pid})`);
              Resolve(Current);
              // Whoever it was started for may have changed their mind.
              NoteWork(Current);
              return;
            }
            if ('ID' in Message) Current.Handlers.get(Message.ID)?.Message(Message);
          },
          (Reason) => {
            Deps.Log(`Administrator helper sent ${Reason}; closing`);
            Socket.destroy();
          }
        );
        Socket.on('data', Read);
        Socket.on('error', () => {
          // 'close' follows, and is where it is dealt with.
        });
        Socket.on('close', () => {
          if (!Ready) {
            Fail('The administrator helper closed the connection');
            return;
          }
          if (connection === Current) connection = null;
          if (Current.IdleTimer) clearTimeout(Current.IdleTimer);
          Current.IdleTimer = null;
          const Open = [...Current.Handlers.values()];
          Current.Handlers.clear();
          for (const Handler of Open) Handler.Lost('The administrator helper stopped');
          Deps.Log('Administrator helper disconnected');
        });
        Socket.write(Encode({ T: 'challenge', Nonce, Version: WIRE_VERSION }));
      });

      try {
        Deps.Start(Meeting, (Why) => {
          // After it has connected, the starter ending is the helper's own end.
          if (!Settled) Fail(`The administrator helper could not be started: ${Why}`);
        });
      } catch (Err) {
        Fail(
          `The administrator helper could not be started: ${Err instanceof Error ? Err.message : String(Err)}`
        );
      }
    });
  };

  const Connected = (): Promise<Connection> => {
    if (connection) return Promise.resolve(connection);
    if (!connecting) {
      const Began = Date.now();
      connecting = Connect()
        .catch((Err: unknown) => {
          const Why = Err instanceof Error ? Err.message : String(Err);
          if (Date.now() - Began >= (Deps.QuickFailureMs ?? QUICK_FAILURE_MS)) throw Err;
          Deps.Log(`${Why}; trying once more`);
          return Connect();
        })
        .then(
          (Current) => {
            Deps.OnStarted?.();
            return Current;
          },
          (Err: unknown) => {
            Deps.OnStartFailed?.(Err instanceof Error ? Err.message : String(Err));
            throw Err;
          }
        )
        .finally(() => {
          connecting = null;
        });
    }
    return connecting;
  };

  const Send = (Target: Connection, Message: ToHelper): void => {
    if (Target.Socket.writable) Target.Socket.write(Encode(Message));
  };

  return {
    SpawnPipe(Request: SpawnRequest): ElevatedProcess {
      const ID = nextID++;
      const Child = new EventEmitter() as ElevatedProcess;
      Child.stdout = new EventEmitter();
      Child.stderr = new EventEmitter();
      Child.pid = undefined;
      Child.exitCode = null;
      Child.signalCode = null;
      let Target: Connection | null = null;
      let Over = false;

      const Finish = (): void => {
        Over = true;
        if (Target) {
          Target.Handlers.delete(ID);
          NoteWork(Target);
        }
      };

      Child.kill = (Signal?: NodeJS.Signals): boolean => {
        if (Over) return false;
        if (!Target) {
          // Asked to stop before the helper had even been asked to start it
          // (the helper itself may still be starting): it is never started.
          // Whoever stopped it has moved on, and a run reported as stopped
          // must not begin afterwards, as administrator, with nobody waiting.
          Over = true;
          Child.signalCode = Signal ?? 'SIGTERM';
          setImmediate(() => {
            Child.emit('exit', null, Child.signalCode);
            Child.emit('close', null, Child.signalCode);
          });
          return true;
        }
        Send(Target, { T: 'kill', ID, ...(Signal ? { Signal } : {}) });
        return true;
      };

      Connected()
        .then((Current) => {
          if (Over) return;
          Target = Current;
          Current.Handlers.set(ID, {
            Message(Message: FromHelper): void {
              if (Over) return;
              switch (Message.T) {
                case 'started':
                  Child.pid = Message.Pid ?? undefined;
                  Child.emit('spawn');
                  return;
                case 'data': {
                  const Stream = Message.S === 'e' ? Child.stderr : Child.stdout;
                  Stream.emit('data', Buffer.from(Message.D, 'base64'));
                  return;
                }
                case 'exit':
                  Child.exitCode = Message.Code;
                  Child.signalCode =
                    typeof Message.Signal === 'string' ? (Message.Signal as NodeJS.Signals) : null;
                  Child.emit('exit', Child.exitCode, Child.signalCode);
                  return;
                case 'close':
                  Finish();
                  Child.emit('close', Message.Code, Message.Signal);
                  return;
                case 'error':
                  Finish();
                  Child.emit('error', new Error(Message.Message));
                  return;
              }
            },
            Lost(Why: string): void {
              if (Over) return;
              Over = true;
              Child.emit('error', new Error(Why));
            },
          });
          NoteWork(Current);
          Send(Current, {
            T: 'spawn',
            ID,
            Kind: 'pipe',
            File: Request.File,
            Args: Request.Args,
            Cwd: Request.Cwd,
            Env: CleanEnvironment(Request.Env),
          });
        })
        .catch((Err: unknown) => {
          if (Over) return;
          Over = true;
          Child.emit('error', Err instanceof Error ? Err : new Error(String(Err)));
        });

      return Child;
    },

    SpawnPty(Request: PtyRequest): ElevatedPty {
      const ID = nextID++;
      let Target: Connection | null = null;
      let Over = false;
      let DataListener: ((Data: string) => void) | null = null;
      let ExitListener: ((Event: { exitCode: number; signal?: number }) => void) | null = null;
      // What arrives before anybody is listening is kept: the first thing a
      // shell prints is its prompt.
      let EarlyData = '';
      let EarlyExit: { exitCode: number; signal?: number } | null = null;

      const Tell = (Message: ToHelper): void => {
        if (Target && !Over) Send(Target, Message);
      };
      const Forget = (): void => {
        if (!Target) return;
        Target.Handlers.delete(ID);
        NoteWork(Target);
      };
      const Exit = (Event: { exitCode: number; signal?: number }): void => {
        if (Over) return;
        Over = true;
        Forget();
        if (ExitListener) ExitListener(Event);
        else EarlyExit = Event;
      };

      const Started = Connected().then(
        (Current) =>
          new Promise<void>((Resolve, Reject) => {
            Target = Current;
            let Running = false;
            Current.Handlers.set(ID, {
              Message(Message: FromHelper): void {
                switch (Message.T) {
                  case 'started':
                    Running = true;
                    Resolve();
                    return;
                  case 'data':
                    if (DataListener) DataListener(Message.D);
                    else EarlyData += Message.D;
                    return;
                  case 'exit':
                    Exit({
                      exitCode: typeof Message.Code === 'number' ? Message.Code : 0,
                      ...(typeof Message.Signal === 'number' ? { signal: Message.Signal } : {}),
                    });
                    return;
                  case 'error':
                    Over = true;
                    Forget();
                    Reject(new Error(Message.Message));
                    return;
                }
              },
              Lost(Why: string): void {
                if (!Running) {
                  Over = true;
                  Reject(new Error(Why));
                  return;
                }
                Exit({ exitCode: 1 });
              },
            });
            NoteWork(Current);
            Send(Current, {
              T: 'spawn',
              ID,
              Kind: 'pty',
              File: Request.File,
              Args: Request.Args,
              Cwd: Request.Cwd,
              Env: CleanEnvironment(Request.Env),
              Cols: Request.Cols,
              Rows: Request.Rows,
            });
          })
      );
      // Whoever opened it is told through `Started`; nothing else may throw.
      Started.catch(() => {});

      return {
        Started,
        onData(Listener: (Data: string) => void): void {
          DataListener = Listener;
          if (EarlyData.length > 0) {
            const Kept = EarlyData;
            EarlyData = '';
            Listener(Kept);
          }
        },
        onExit(Listener: (Event: { exitCode: number; signal?: number }) => void): void {
          ExitListener = Listener;
          if (EarlyExit) Listener(EarlyExit);
        },
        write: (Data: string) => Tell({ T: 'input', ID, Data }),
        resize: (Cols: number, Rows: number) => Tell({ T: 'resize', ID, Cols, Rows }),
        pause: () => Tell({ T: 'pause', ID }),
        resume: () => Tell({ T: 'resume', ID }),
        kill: (Signal?: string) => Tell({ T: 'kill', ID, ...(Signal ? { Signal } : {}) }),
      };
    },

    IsConnected(): boolean {
      return connection !== null;
    },

    Try(): Promise<void> {
      return Connected().then(() => undefined);
    },

    Close(): void {
      const Current = connection;
      if (!Current) return;
      // Not used for anything new from here on: what is asked next gets a
      // helper of its own. What has been said is still sent before it closes.
      connection = null;
      if (Current.IdleTimer) clearTimeout(Current.IdleTimer);
      Current.IdleTimer = null;
      Current.Socket.end();
    },
  };
}
