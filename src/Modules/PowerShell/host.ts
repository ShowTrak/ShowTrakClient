import { spawn, type ChildProcess } from 'child_process';

import type { Result } from '../../types/client';
import { CreateLogger, type Logger } from '../Logger';
import { LowerChildPriority } from '../Utils/process-priority';

/**
 * A long-lived `powershell.exe` that evaluates scripts fed over stdin.
 *
 * Why this exists: a cold PowerShell start is ~300-800ms of CPU and ~40MB of
 * RSS before it runs a single statement. Keeping one host alive moves that cost
 * to once per session: later requests are a stdin write and a stdout read.
 *
 * Requests are QUEUED and run one at a time, in order. Every Windows sampler
 * used to own a host of its own (seven powershell.exe processes, plus a conhost
 * each, on a connected client) because a host refused a second concurrent
 * request; a queue lets a handful of samplers on unrelated timers share one.
 * A request's deadline starts when it is sent to PowerShell, not when it is
 * queued, so a slow neighbour delays a request but never times it out.
 *
 * Session setup (compiling a C# shim, defining a function) rides along as a
 * request's `Prelude`: it is sent once per powershell.exe, ahead of the first
 * request that needs it, rather than with every request.
 *
 * An idle host shuts itself down after `IdleMs` without a request, so a client
 * that lost its server stops holding the process - but one that reconnects
 * within that window (the common case: a switch reboot, a server restart) keeps
 * its warm session and compiled shims.
 *
 * The host is deliberately failure-tolerant rather than clever. Every call site
 * treats a failed Run() as "no sample this time" (see ./index.ts for the shared
 * fallback policy), so a host that dies, hangs or never starts degrades to the
 * old one-shot behaviour instead of blinding the monitor.
 */

// Emitted around each script so the reader can find the payload regardless of
// any banner, prompt or progress noise PowerShell decides to write. The tokens
// are deliberately unlikely to occur in a process name.
const BEGIN_TOKEN = '<<<ShowTrak:BEGIN>>>';
const END_TOKEN = '<<<ShowTrak:END>>>';
const ERROR_PREFIX = '<<<ShowTrak:ERROR>>>';

// Written once when the host starts. Without the encoding line, process names
// containing non-ASCII characters arrive mojibaked on any non-UTF-8 codepage.
const INIT_SCRIPT = [
  '$ProgressPreference = "SilentlyContinue"',
  '$ErrorActionPreference = "Continue"',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
].join('; ');

/** A cold powershell.exe spends this long starting before it reads its first line. */
const STARTUP_ALLOWANCE_MS = 10000;
/** Requests waiting beyond this many is a host that is not keeping up: refuse more. */
const MAX_QUEUED = 16;
const DEFAULT_IDLE_MS = 5 * 60 * 1000;

/**
 * Set as `code` on the error a Run() resolves with when the script itself was the
 * problem - it ran past its deadline, or raised - rather than the host. A fresh
 * powershell.exe would only do the same again, so callers skip their one-shot
 * fallback for these.
 */
export const SCRIPT_TIMED_OUT = 'ETIMEDOUT';
export const SCRIPT_FAILED = 'ESCRIPT';
/** The queue is full. A one-shot spawn would only add to the load, so no fallback either. */
export const HOST_BUSY = 'EBUSY';

/** Whether a Run() error came from the script rather than the host. */
export function IsScriptFailure(error: unknown): boolean {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : null;
  return code === SCRIPT_TIMED_OUT || code === SCRIPT_FAILED;
}

/** Whether a fresh one-shot powershell.exe could be expected to do better than the host did. */
export function IsWorthFallingBack(error: unknown): boolean {
  if (IsScriptFailure(error)) return false;
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : null;
  return code !== HOST_BUSY;
}

function TaggedError(message: string, code?: string): Error {
  const error = new Error(message);
  if (code) Object.assign(error, { code });
  return error;
}

/** Session setup a script depends on. Sent once per powershell.exe. */
export interface PowerShellPrelude {
  /** Identifies the prelude; two requests with the same key share one send. */
  Key: string;
  /** One line of PowerShell. Its output is discarded and its errors are swallowed. */
  Script: string;
  /** Extra deadline for the request that carries it (a C# compile takes a second or two). */
  ExtraTimeoutMs?: number;
}

export interface RunOptions {
  TimeoutMs: number;
  Prelude?: PowerShellPrelude;
}

interface QueuedRequest {
  Script: string;
  Options: RunOptions;
  Resolve: (value: Result<string>) => void;
}

interface ActiveRequest {
  Resolve: (value: Result<string>) => void;
  Timer: NodeJS.Timeout | null;
}

/** One host's own: its powershell.exe, and the requests for it. */
interface HostState {
  readonly Logger: Logger;
  readonly IdleMs: number;
  readonly StartupAllowanceMs: number;
  child: ChildProcess | null;
  buffer: string;
  active: ActiveRequest | null;
  readonly queue: QueuedRequest[];
  /** Preludes already sent to the running powershell.exe. Reset with every spawn. */
  preludes: Set<string>;
  /** True until the running powershell.exe has answered once. */
  cold: boolean;
  idleTimer: NodeJS.Timeout | null;
  /**
   * Set when a spawn attempt fails outright (no powershell.exe on PATH, blocked by
   * policy). Once unavailable we stop retrying the spawn on every request - the
   * caller's one-shot fallback would fail for the same reason anyway, and retrying
   * a failing spawn every few seconds is its own performance problem.
   */
  unavailable: boolean;
}

export interface PowerShellHost {
  readonly Name: string;
  Run(Script: string, Options: RunOptions | number): Promise<Result<string>>;
  /** Stop the host now. Queued requests fail; the next Run() starts a fresh one. */
  Dispose(): void;
  /** Whether a powershell.exe is currently running for this host. */
  IsRunning(): boolean;
  /** Test seam: forget the "spawn failed" latch and stop the host. */
  _reset(): void;
}

export interface HostOptions {
  /** Shut down after this long without a request. 0 disables the idle shutdown. */
  IdleMs?: number;
  /** Extra deadline for the first request into a fresh powershell.exe. */
  StartupAllowanceMs?: number;
}

function clearIdle(Host: HostState): void {
  if (Host.idleTimer) clearTimeout(Host.idleTimer);
  Host.idleTimer = null;
}

function armIdle(Host: HostState): void {
  clearIdle(Host);
  if (!Host.IdleMs || !Host.child) return;
  Host.idleTimer = setTimeout(() => {
    Host.idleTimer = null;
    if (Host.active || Host.queue.length) return;
    if (!Host.child) return;
    killChild(Host, 'PowerShell host idle');
    Host.Logger.debug(`PowerShell host stopped after ${Math.round(Host.IdleMs / 1000)}s idle`);
  }, Host.IdleMs);
  // Never the reason the app cannot quit.
  if (typeof Host.idleTimer.unref === 'function') Host.idleTimer.unref();
}

function settle(Host: HostState, result: Result<string>): void {
  const request = Host.active;
  Host.active = null;
  if (!request) return;
  if (request.Timer) clearTimeout(request.Timer);
  request.Resolve(result);
}

function killChild(Host: HostState, reason: string, code?: string): void {
  const dying = Host.child;
  Host.child = null;
  Host.buffer = '';
  Host.preludes = new Set();
  Host.cold = true;
  if (dying) {
    dying.removeAllListeners();
    if (dying.stdout) dying.stdout.removeAllListeners();
    if (dying.stderr) dying.stderr.removeAllListeners();
    try {
      dying.kill();
    } catch (_error) {
      // Already gone; nothing to do.
    }
  }
  settle(Host, [TaggedError(reason, code), null]);
}

/**
 * The host died or was killed under the active request. Requests still queued
 * were never sent, so they get a fresh powershell.exe rather than the error.
 */
function failActive(Host: HostState, reason: string, code?: string): void {
  killChild(Host, reason, code);
  setImmediate(pump, Host);
}

// Drain whole responses out of the rolling stdout buffer. Anything before a
// BEGIN token is noise from the host itself and is discarded.
function consumeBuffer(Host: HostState): void {
  for (;;) {
    const beginAt = Host.buffer.indexOf(BEGIN_TOKEN);
    if (beginAt === -1) {
      // Keep only a token's worth of tail, so a BEGIN split across two chunks
      // still matches while the buffer cannot grow without bound.
      if (Host.buffer.length > BEGIN_TOKEN.length) {
        Host.buffer = Host.buffer.slice(Host.buffer.length - BEGIN_TOKEN.length);
      }
      return;
    }
    const endAt = Host.buffer.indexOf(END_TOKEN, beginAt);
    if (endAt === -1) return; // Response still arriving.

    const body = Host.buffer.slice(beginAt + BEGIN_TOKEN.length, endAt);
    Host.buffer = Host.buffer.slice(endAt + END_TOKEN.length);
    Host.cold = false;

    const errorAt = body.indexOf(ERROR_PREFIX);
    if (errorAt !== -1) {
      const message = body.slice(errorAt + ERROR_PREFIX.length).trim();
      settle(Host, [TaggedError(message || 'PowerShell script failed', SCRIPT_FAILED), null]);
    } else {
      settle(Host, [null, body]);
    }
    pump(Host);
  }
}

function ensureChild(Host: HostState): ChildProcess | null {
  if (Host.child) return Host.child;
  if (Host.unavailable) return null;

  let spawned: ChildProcess;
  try {
    spawned = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );
  } catch (error) {
    Host.unavailable = true;
    Host.Logger.warn(
      'Could not start the PowerShell host; falling back to one-shot samples',
      error
    );
    return null;
  }

  if (!spawned.stdin || !spawned.stdout) {
    Host.unavailable = true;
    Host.Logger.warn(
      'PowerShell host started without usable pipes; falling back to one-shot samples'
    );
    try {
      spawned.kill();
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
  // stderr is drained but not surfaced: PowerShell writes non-terminating error
  // records there, and the script's own try/catch already reports the failures
  // that matter. Leaving it unread would eventually block the child on a full pipe.
  if (spawned.stderr) spawned.stderr.resume();

  spawned.on('error', (error: Error) => {
    if (spawned !== Host.child) return;
    // A spawn-time ENOENT lands here rather than as a throw. An error before
    // the host ever answered means it cannot start here; stop trying.
    if (Host.cold) Host.unavailable = true;
    failActive(Host, `PowerShell host error: ${error.message}`);
  });
  spawned.on('exit', () => {
    // Not marked unavailable: an exit can be a one-off crash, and the next
    // request is allowed to try again.
    if (spawned === Host.child) failActive(Host, 'PowerShell host exited');
  });

  Host.child = spawned;
  Host.preludes = new Set();
  Host.cold = true;
  // The samplers are background work; the show must win any contention for
  // the CPU. The client's own process keeps its priority, since the scripts it
  // launches inherit it.
  LowerChildPriority(spawned);
  try {
    spawned.stdin.write(`${INIT_SCRIPT}\n`);
  } catch (error) {
    killChild(Host, `PowerShell host init failed: ${(error as Error).message}`);
    return null;
  }
  Host.Logger.log('PowerShell host started');
  return spawned;
}

/** Send the next queued request, if the host is free. */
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
    next.Resolve([new Error('PowerShell host unavailable'), null]);
    // Everything else queued would meet the same fate; answer it now.
    setImmediate(pump, Host);
    return;
  }

  const { Script, Options } = next;
  const prelude =
    Options.Prelude && !Host.preludes.has(Options.Prelude.Key) ? Options.Prelude : null;
  const timeoutMs =
    Math.max(1, Number(Options.TimeoutMs) || 0) +
    (Host.cold ? Host.StartupAllowanceMs : 0) +
    (prelude ? Math.max(0, prelude.ExtraTimeoutMs || 0) : 0);

  const timer = setTimeout(() => {
    failActive(Host, `PowerShell host timed out after ${timeoutMs}ms`, SCRIPT_TIMED_OUT);
  }, timeoutMs);
  // Do not hold the event loop open on a sampler's account; the app should
  // still be able to quit between samples.
  if (typeof timer.unref === 'function') timer.unref();
  Host.active = { Resolve: next.Resolve, Timer: timer };

  // One line, so the host evaluates it as a single statement chunk. The
  // try/catch keeps a failing script from taking down a host we want to reuse.
  // A prelude's output is discarded and its failure swallowed: the script that
  // needs it checks for what it provides and says so when it is missing.
  const setup = prelude ? `try { $null = & { ${prelude.Script} } } catch { }; ` : '';
  const wrapped =
    `${setup}Write-Output '${BEGIN_TOKEN}'; ` +
    `try { ${Script} } catch { Write-Output ('${ERROR_PREFIX}' + $_.Exception.Message) }; ` +
    `Write-Output '${END_TOKEN}'\n`;

  if (prelude) Host.preludes.add(prelude.Key);
  try {
    running.stdin.write(wrapped);
  } catch (error) {
    failActive(Host, `PowerShell host write failed: ${(error as Error).message}`);
  }
}

/** Create an independent host. Nothing is spawned until the first Run(). */
export function CreatePowerShellHost(
  Name = 'PowerShellHost',
  Options: HostOptions = {}
): PowerShellHost {
  const Logger = CreateLogger(Name);
  const IdleMs = Options.IdleMs ?? DEFAULT_IDLE_MS;
  const StartupAllowanceMs = Options.StartupAllowanceMs ?? STARTUP_ALLOWANCE_MS;

  const Host: HostState = {
    Logger,
    IdleMs,
    StartupAllowanceMs,
    child: null,
    buffer: '',
    active: null,
    queue: [],
    preludes: new Set<string>(),
    cold: true,
    idleTimer: null,
    unavailable: false,
  };

  return {
    Name,

    /**
     * Evaluate `Script` in the host and resolve with everything it wrote to stdout.
     *
     * Resolves `[error, null]` - never rejects - when the host is unavailable, the
     * script raised, the queue is full, or the deadline elapsed. A timeout also
     * tears the host down, on the assumption that a host which missed one deadline
     * is wedged; anything queued behind it runs in a fresh one.
     */
    Run(Script: string, Options: RunOptions | number): Promise<Result<string>> {
      const RunOptions_: RunOptions =
        typeof Options === 'number' ? { TimeoutMs: Options } : Options;
      if (Host.unavailable && !Host.child) {
        return Promise.resolve([new Error('PowerShell host unavailable'), null]);
      }
      if (Host.queue.length >= MAX_QUEUED) {
        return Promise.resolve([TaggedError('PowerShell host is busy', HOST_BUSY), null]);
      }
      return new Promise<Result<string>>((resolve) => {
        Host.queue.push({ Script, Options: RunOptions_, Resolve: resolve });
        pump(Host);
      });
    },

    Dispose(): void {
      clearIdle(Host);
      const pending = Host.queue.splice(0);
      if (Host.child) {
        killChild(Host, 'PowerShell host disposed');
        Logger.log('PowerShell host stopped');
      }
      for (const request of pending) {
        request.Resolve([new Error('PowerShell host disposed'), null]);
      }
    },

    IsRunning(): boolean {
      return !!Host.child;
    },

    _reset(): void {
      clearIdle(Host);
      const pending = Host.queue.splice(0);
      killChild(Host, 'PowerShell host reset');
      for (const request of pending) {
        request.Resolve([new Error('PowerShell host reset'), null]);
      }
      Host.unavailable = false;
    },
  };
}

export const _constants = { STARTUP_ALLOWANCE_MS, MAX_QUEUED, DEFAULT_IDLE_MS };
