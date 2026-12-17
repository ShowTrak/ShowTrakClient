import { spawn, type ChildProcess } from 'child_process';

import type { Result } from '../../types/client';
import { CreateLogger, type Logger } from '../Logger';
import { LowerChildPriority } from '../Utils/process-priority';

/**
 * A long-lived helper process that takes one command per stdin line and answers
 * on stdout, for the macOS samplers that poll a command-line tool every few
 * seconds.
 *
 * Why this exists: a process start is most of what such a poll costs. Starting
 * `lsappinfo` is ~2.5ms of CPU for an answer launchservicesd gives in well under
 * one, and starting `osascript` is ~60ms for a volume reading that takes 0.2ms
 * once it is running. Kept alive, a poll is a pipe write and a pipe read.
 *
 * Framing: each request is written as the command and then something that makes
 * the helper print the request's token (see `Frame`); the answer is everything
 * the helper printed before the line holding that token. Tokens are unique per
 * request, so a stray line from a request that timed out can never complete the
 * next one (and a timeout replaces the process anyway).
 *
 * Requests are queued and sent one at a time. The deadline starts when a request
 * is sent, not when it is queued.
 *
 * Failure handling follows the PowerShell host's (../PowerShell/host.ts): every
 * caller treats a failed Run() as "ask the old way" and spawns the tool once, so
 * a helper that dies, hangs or never starts degrades to the one-shot behaviour
 * the samplers had before. A helper that cannot start at all, or that never
 * answers its first request (a macOS release whose tool no longer speaks this
 * protocol), is given up on for the session: retrying it would cost a deadline
 * on every poll.
 *
 * An idle helper exits after `IdleMs` without a request, and one whose client
 * goes away exits with it: its stdin closes, which both helpers treat as the end.
 */

export interface CommandHostOptions {
  Command: string;
  Args: string[];
  /** The text to write for one request: `Command`, then whatever makes the helper print `Token`. */
  Frame(Command: string, Token: string): string;
  /** Stop the helper after this long without a request. 0 keeps it running. */
  IdleMs?: number;
  /** Extra deadline for the first request into a fresh helper. */
  StartupAllowanceMs?: number;
}

export interface CommandHost {
  readonly Name: string;
  /** Resolves `[error, null]` - never rejects - when the helper is unavailable, busy or late. */
  Run(Command: string, TimeoutMs: number): Promise<Result<string>>;
  /** Stop the helper now. Queued requests fail; the next Run() starts a fresh one. */
  Dispose(): void;
  IsRunning(): boolean;
  /** True once the helper has been given up on for this session. */
  IsUnavailable(): boolean;
  /** Test seam: forget the "given up" latch and stop the helper. */
  _reset(): void;
}

const DEFAULT_IDLE_MS = 60 * 1000;
const DEFAULT_STARTUP_ALLOWANCE_MS = 5000;
/** Requests waiting beyond this many is a helper that is not keeping up: refuse more. */
const MAX_QUEUED = 16;
/** An answer this long is not one: the helper is printing something else. */
const MAX_BUFFER = 1024 * 1024;

interface QueuedRequest {
  Command: string;
  TimeoutMs: number;
  Resolve: (value: Result<string>) => void;
}

interface ActiveRequest {
  Token: string;
  Resolve: (value: Result<string>) => void;
  Timer: NodeJS.Timeout;
}

interface HostState {
  readonly Name: string;
  readonly Logger: Logger;
  readonly Options: Required<CommandHostOptions>;
  child: ChildProcess | null;
  buffer: string;
  active: ActiveRequest | null;
  readonly queue: QueuedRequest[];
  /** True until the running helper has answered once. */
  cold: boolean;
  idleTimer: NodeJS.Timeout | null;
  unavailable: boolean;
  sequence: number;
}

function clearIdle(Host: HostState): void {
  if (Host.idleTimer) clearTimeout(Host.idleTimer);
  Host.idleTimer = null;
}

function armIdle(Host: HostState): void {
  clearIdle(Host);
  if (!Host.Options.IdleMs || !Host.child) return;
  Host.idleTimer = setTimeout(() => {
    Host.idleTimer = null;
    if (Host.active || Host.queue.length || !Host.child) return;
    stopChild(Host, `${Host.Name} idle`);
  }, Host.Options.IdleMs);
  // Never the reason the app cannot quit.
  if (typeof Host.idleTimer.unref === 'function') Host.idleTimer.unref();
}

function settle(Host: HostState, result: Result<string>): void {
  const request = Host.active;
  Host.active = null;
  if (!request) return;
  clearTimeout(request.Timer);
  request.Resolve(result);
}

function stopChild(Host: HostState, reason: string): void {
  const dying = Host.child;
  Host.child = null;
  Host.buffer = '';
  Host.cold = true;
  if (dying) {
    dying.removeAllListeners();
    if (dying.stdout) dying.stdout.removeAllListeners();
    if (dying.stderr) dying.stderr.removeAllListeners();
    // kill() reports a signal it could not deliver (EPERM) as an 'error' event,
    // which with no listener left would throw out of the main process.
    dying.on('error', () => {});
    try {
      dying.kill();
    } catch (_error) {
      // Already gone.
    }
  }
  settle(Host, [new Error(reason), null]);
}

/**
 * The helper failed under the active request. One that never answered anything
 * is given up on (see the header); requests still queued were never sent, so
 * they get a fresh helper, or the unavailable answer, rather than this error.
 */
function failActive(Host: HostState, reason: string): void {
  if (Host.cold && !Host.unavailable) {
    Host.unavailable = true;
    Host.Logger.warn(`${reason}; using one-shot ${Host.Options.Command} calls from now on`);
  }
  stopChild(Host, reason);
  setImmediate(pump, Host);
}

function consumeBuffer(Host: HostState): void {
  const request = Host.active;
  if (!request) {
    // Nothing is waiting on output; there should be none.
    Host.buffer = '';
    return;
  }
  const tokenAt = Host.buffer.indexOf(request.Token);
  if (tokenAt === -1) {
    if (Host.buffer.length > MAX_BUFFER) failActive(Host, `${Host.Name} answer too long`);
    return;
  }
  // The answer is every whole line before the one holding the token.
  const lineStart = Host.buffer.lastIndexOf('\n', tokenAt) + 1;
  const body = Host.buffer.slice(0, lineStart);
  const lineEnd = Host.buffer.indexOf('\n', tokenAt);
  Host.buffer = lineEnd === -1 ? '' : Host.buffer.slice(lineEnd + 1);
  Host.cold = false;
  settle(Host, [null, body]);
  pump(Host);
}

function ensureChild(Host: HostState): ChildProcess | null {
  if (Host.child) return Host.child;
  if (Host.unavailable) return null;
  const { Command, Args } = Host.Options;
  let spawned: ChildProcess;
  try {
    spawned = spawn(Command, Args, { stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    Host.unavailable = true;
    Host.Logger.warn(`Could not start ${Command}; using one-shot calls`, error);
    return null;
  }
  if (!spawned || !spawned.stdin || !spawned.stdout) {
    Host.unavailable = true;
    Host.Logger.warn(`${Command} started without usable pipes; using one-shot calls`);
    try {
      if (spawned) spawned.kill();
    } catch (_error) {
      // Nothing useful to do.
    }
    return null;
  }
  spawned.stdout.setEncoding('utf8');
  spawned.stdout.on('data', (chunk: string) => {
    Host.buffer += chunk;
    consumeBuffer(Host);
  });
  // Drained, never surfaced: left unread, a chatty helper would block on a full pipe.
  if (spawned.stderr) spawned.stderr.resume();
  // A write to a helper that has just exited raises EPIPE on stdin; the exit
  // handler below deals with the helper, so this only keeps it from throwing.
  spawned.stdin.on('error', () => {});
  spawned.on('error', (error: Error) => {
    if (spawned === Host.child) failActive(Host, `${Host.Name} error: ${error.message}`);
  });
  spawned.on('exit', () => {
    if (spawned === Host.child) failActive(Host, `${Host.Name} exited`);
  });
  Host.child = spawned;
  Host.cold = true;
  // Background work on a show machine: the show wins any contention.
  LowerChildPriority(spawned);
  Host.Logger.debug(`${Host.Name} started`);
  return spawned;
}

/** Send the next queued request, if the helper is free. */
function pump(Host: HostState): void {
  if (Host.active) return;
  const next = Host.queue.shift();
  if (!next) {
    armIdle(Host);
    return;
  }
  clearIdle(Host);
  const running = ensureChild(Host);
  if (!running || !running.stdin) {
    next.Resolve([new Error(`${Host.Name} unavailable`), null]);
    setImmediate(pump, Host);
    return;
  }
  Host.sequence += 1;
  // Never a prefix of a later token ("ShowTrak1End" is not in "ShowTrak10End").
  const Token = `ShowTrak${Host.sequence}End`;
  const timeoutMs =
    Math.max(1, Number(next.TimeoutMs) || 0) + (Host.cold ? Host.Options.StartupAllowanceMs : 0);
  const Timer = setTimeout(() => {
    failActive(Host, `${Host.Name} timed out after ${timeoutMs}ms`);
  }, timeoutMs);
  if (typeof Timer.unref === 'function') Timer.unref();
  Host.active = { Token, Resolve: next.Resolve, Timer };
  try {
    running.stdin.write(Host.Options.Frame(next.Command, Token));
  } catch (error) {
    failActive(Host, `${Host.Name} write failed: ${(error as Error).message}`);
  }
}

/** Create an independent helper. Nothing is started until the first Run(). */
export function CreateCommandHost(Name: string, Options: CommandHostOptions): CommandHost {
  const Host: HostState = {
    Name,
    Logger: CreateLogger(Name),
    Options: {
      ...Options,
      IdleMs: Options.IdleMs ?? DEFAULT_IDLE_MS,
      StartupAllowanceMs: Options.StartupAllowanceMs ?? DEFAULT_STARTUP_ALLOWANCE_MS,
    },
    child: null,
    buffer: '',
    active: null,
    queue: [],
    cold: true,
    idleTimer: null,
    unavailable: false,
    sequence: 0,
  };

  const Dispose = (): void => {
    clearIdle(Host);
    const pending = Host.queue.splice(0);
    if (Host.child) stopChild(Host, `${Name} disposed`);
    for (const request of pending) request.Resolve([new Error(`${Name} disposed`), null]);
  };

  return {
    Name,

    Run(Command: string, TimeoutMs: number): Promise<Result<string>> {
      if (Host.unavailable && !Host.child) {
        return Promise.resolve([new Error(`${Name} unavailable`), null]);
      }
      if (Host.queue.length >= MAX_QUEUED) {
        return Promise.resolve([new Error(`${Name} is busy`), null]);
      }
      return new Promise<Result<string>>((resolve) => {
        Host.queue.push({ Command, TimeoutMs, Resolve: resolve });
        pump(Host);
      });
    },

    Dispose,

    IsRunning(): boolean {
      return Host.child !== null;
    },

    IsUnavailable(): boolean {
      return Host.unavailable;
    },

    _reset(): void {
      Dispose();
      Host.unavailable = false;
    },
  };
}
