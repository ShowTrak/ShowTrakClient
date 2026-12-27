// How a broker gets its helper and keeps it: the socket it listens on, the
// proofs both ends give before anything is asked, one more try after a start
// that failed quickly, and letting a helper go when nothing is asked of it.
import fs from 'fs';
import net from 'net';
import path from 'path';

import type { BrokerDependencies } from './broker';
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

export interface Connection {
  Socket: net.Socket;
  Handlers: Map<number, { Message(Message: FromHelper): void; Lost(Why: string): void }>;
  /** Set while nothing is asked of it: lets it go when it runs out. */
  IdleTimer: NodeJS.Timeout | null;
}

/** What one broker keeps: what it was given, and its helper. */
export interface BrokerState {
  readonly Deps: BrokerDependencies;
  connection: Connection | null;
  connecting: Promise<Connection> | null;
  nextID: number;
  /** The process of the helper that connected last, which may have ended since. */
  helperPid: number | null;
}

// Called whenever what is asked of a helper changes. With nothing left, the
// clock starts; with something, it stops.
export function NoteWork(State: BrokerState, Current: Connection): void {
  const { Deps } = State;
  if (Current.IdleTimer) {
    clearTimeout(Current.IdleTimer);
    Current.IdleTimer = null;
  }
  if (State.connection !== Current || Current.Handlers.size > 0) return;
  Current.IdleTimer = setTimeout(() => {
    Current.IdleTimer = null;
    if (State.connection !== Current || Current.Handlers.size > 0) return;
    // Not used for anything new from here on: what is asked next gets a
    // helper of its own. This one ends once this end has gone.
    State.connection = null;
    Deps.Log('Administrator helper let go: nothing to do');
    Current.Socket.end();
  }, Deps.IdleCloseMs ?? IDLE_CLOSE_MS);
  if (typeof Current.IdleTimer.unref === 'function') Current.IdleTimer.unref();
}

function Listen(
  Deps: BrokerDependencies
): Promise<{ Server: net.Server; Address: string; Folder: string | null }> {
  return new Promise((Resolve, Reject) => {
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
}

async function Connect(State: BrokerState): Promise<Connection> {
  const { Deps } = State;
  const { Server, Address, Folder } = await Listen(Deps);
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
            State.connection = Current;
            State.helperPid = Message.Pid;
            Deps.Log(`Administrator helper connected (process ${Message.Pid})`);
            Resolve(Current);
            // Whoever it was started for may have changed their mind.
            NoteWork(State, Current);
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
        if (State.connection === Current) State.connection = null;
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
}

export function Connected(State: BrokerState): Promise<Connection> {
  const { Deps } = State;
  if (State.connection) return Promise.resolve(State.connection);
  if (!State.connecting) {
    const Began = Date.now();
    State.connecting = Connect(State)
      .catch((Err: unknown) => {
        const Why = Err instanceof Error ? Err.message : String(Err);
        if (Date.now() - Began >= (Deps.QuickFailureMs ?? QUICK_FAILURE_MS)) throw Err;
        Deps.Log(`${Why}; trying once more`);
        return Connect(State);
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
        State.connecting = null;
      });
  }
  return State.connecting;
}

export function Send(Target: Connection, Message: ToHelper): void {
  if (Target.Socket.writable) Target.Socket.write(Encode(Message));
}
