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
//
// The broker is split in two: getting a helper and keeping it
// (./broker-connection), and what is started through it (./broker-spawn).
import type { EventEmitter } from 'events';

import type { PtyLike } from '../Terminal/session';
import { IsRunning } from '../Utils';
import { Connected, type BrokerState } from './broker-connection';
import { SpawnPipe, SpawnPty } from './broker-spawn';
import type { Rendezvous } from './wire';

export { IDLE_CLOSE_MS } from './broker-connection';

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
  /** For one that `Listens`: say something to it. */
  Say(Text: string): void;
  /** For one that `Listens`: that was all. */
  EndInput(): void;
}

/** A pseudo-terminal in the helper. `Started` settles once it is known to run. */
export type ElevatedPty = PtyLike & { Started: Promise<void> };

export interface SpawnRequest {
  File: string;
  Args: string[];
  /** Windows: the arguments are quoted already, and go to the program as they are. */
  Verbatim?: boolean;
  /** It is spoken to on its standard input, and ends when that does. */
  Listens?: boolean;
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
  /** Resolves once the helper that was let go is no longer running. */
  Ended(): Promise<void>;
}

const ENDED_CHECK_MS = 50;

export function CreateBroker(Deps: BrokerDependencies): Broker {
  const State: BrokerState = {
    Deps,
    connection: null,
    connecting: null,
    nextID: 1,
    helperPid: null,
  };

  return {
    SpawnPipe: (Request) => SpawnPipe(State, Request),
    SpawnPty: (Request) => SpawnPty(State, Request),

    IsConnected(): boolean {
      return State.connection !== null;
    },

    Try(): Promise<void> {
      return Connected(State).then(() => undefined);
    },

    Close(): void {
      const Current = State.connection;
      if (!Current) return;
      // Not used for anything new from here on: what is asked next gets a
      // helper of its own. What has been said is still sent before it closes.
      State.connection = null;
      if (Current.IdleTimer) clearTimeout(Current.IdleTimer);
      Current.IdleTimer = null;
      Current.Socket.end();
    },

    async Ended(): Promise<void> {
      while (State.helperPid !== null && IsRunning(State.helperPid)) {
        await new Promise((Resolve) => setTimeout(Resolve, ENDED_CHECK_MS));
      }
    },
  };
}
