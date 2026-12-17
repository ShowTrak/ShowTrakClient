// Running one script file: starting it (from this process, or through the
// administrator helper), relaying its console, and the one outcome each run has
// - it exits, fails to start, times out or is stopped when the app quits.
import fs from 'fs';
import path from 'path';

import type {
  ScriptCatalogWireEntry,
  ScriptConsoleFilter,
  VariableEnvironment,
} from '@showtrak/protocol';
import { CreateLogger } from '../Logger';
import { Manager as Elevation } from '../Elevation';
import { ResolveLauncher } from './paths';

const Logger = CreateLogger('ScriptManager');

/** Progress reporter passed through to the server's execution modal. */
export type ProgressReporter = (progress: number, statusText: string) => void;
/** Receives a running script's raw console output (for the server's console view). */
export type OutputReporter = (Stream: 'stdout' | 'stderr', Text: string) => void;

/** Applied when a script carries no usable Timeout; matches the Server's default. */
const DEFAULT_SCRIPT_TIMEOUT_MS = 15000;
/**
 * How long a script run through the administrator helper may take to start.
 * The helper may have to be started first (the broker gives that 30 seconds and
 * says so when it fails); this is for a helper that connects and then never
 * starts the script. The script's own Timeout only counts once it is running.
 */
const HELPER_START_LIMIT_MS = 40000;
/** How long a timed-out script gets to exit on SIGTERM before it is SIGKILLed. */
const SCRIPT_KILL_GRACE_MS = 3000;
/** How much of a failing script's stderr is surfaced as its error. */
const SCRIPT_ERROR_TAIL_LENGTH = 500;

/**
 * A script process that is still running, and how to stop it.
 *
 * Tracked so the app can stop its own scripts on quit rather than leaving them
 * orphaned. `Abort` kills the DIRECT child only and fails the run with the
 * given message - see KillDirectChild for why it never kills the tree.
 */
interface RunningScript {
  Child: ScriptProcess;
  Abort: (Message: string) => void;
}

/**
 * The part of a child process a run uses: one this app started itself, or one
 * the administrator helper started for it (Modules/Elevation).
 */
interface ScriptProcess {
  stdout: { on(Event: 'data', Listener: (Data: Buffer) => void): unknown };
  stderr: { on(Event: 'data', Listener: (Data: Buffer) => void): unknown };
  on(Event: 'spawn', Listener: () => void): unknown;
  on(Event: 'error', Listener: (Err: Error) => void): unknown;
  on(
    Event: 'close',
    Listener: (Code: number | null, Signal: NodeJS.Signals | null) => void
  ): unknown;
  kill(Signal?: NodeJS.Signals): boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

export const RunningScripts = new Set<RunningScript>();

// Compile a script's optional ConsoleFilter ({ Mode, Pattern }) into a line
// predicate, or return null when no filtering should be applied. Filtering is
// intentionally done on the CLIENT so scripts control what console output the
// server ever sees. Mode "none" (or an empty pattern) disables the filter; an
// uncompilable regex is treated as "no filter" so a bad pattern never silences
// all output.
export function CompileConsoleFilter(
  ConsoleFilter: ScriptConsoleFilter | null | undefined
): ((line: string) => boolean) | null {
  if (!ConsoleFilter || typeof ConsoleFilter !== 'object') return null;
  const Mode = String(ConsoleFilter.Mode || 'none');
  const Pattern = typeof ConsoleFilter.Pattern === 'string' ? ConsoleFilter.Pattern.trim() : '';
  if (Mode === 'none' || !Pattern) return null;

  if (Mode === 'startsWith') return (line: string) => line.startsWith(Pattern);
  if (Mode === 'regex') {
    let Regex: RegExp;
    try {
      Regex = new RegExp(Pattern);
    } catch (Err) {
      Logger.warn(
        `Invalid console filter regex "${Pattern}" (${(Err as Error).message}); filter disabled`
      );
      return null;
    }
    return (line: string) => Regex.test(line);
  }
  // Default / "includes".
  return (line: string) => line.includes(Pattern);
}

// Compile a script's optional ConsoleFilter into a strip transform, or return
// null when nothing should be stripped. When ConsoleFilter.Strip is true the
// matched text is removed from a surfaced line, leaving only the remainder
// (trimmed). Only applied to lines that already passed CompileConsoleFilter.
// An uncompilable regex disables stripping (the whole line is surfaced as-is).
export function CompileConsoleStrip(
  ConsoleFilter: ScriptConsoleFilter | null | undefined
): ((line: string) => string) | null {
  if (!ConsoleFilter || typeof ConsoleFilter !== 'object') return null;
  if (ConsoleFilter.Strip !== true) return null;
  const Mode = String(ConsoleFilter.Mode || 'none');
  const Pattern = typeof ConsoleFilter.Pattern === 'string' ? ConsoleFilter.Pattern.trim() : '';
  if (Mode === 'none' || !Pattern) return null;

  if (Mode === 'startsWith') {
    return (line: string) => (line.startsWith(Pattern) ? line.slice(Pattern.length).trim() : line);
  }
  if (Mode === 'regex') {
    let Regex: RegExp;
    try {
      Regex = new RegExp(Pattern, 'g');
    } catch (Err) {
      Logger.warn(
        `Invalid console filter regex "${Pattern}" (${(Err as Error).message}); strip disabled`
      );
      return null;
    }
    return (line: string) => line.replace(Regex, '').trim();
  }
  // Default / "includes": remove every occurrence of the pattern.
  return (line: string) => line.split(Pattern).join('').trim();
}

// The timeout a script runs under: its own Timeout when that is a positive
// number (the same rule the Server applies when it arms its watchdog),
// otherwise the default.
export function ResolveTimeoutMs(Script: ScriptCatalogWireEntry | null | undefined): number {
  const Timeout = Script ? Script.Timeout : undefined;
  return typeof Timeout === 'number' && Number.isFinite(Timeout) && Timeout > 0
    ? Timeout
    : DEFAULT_SCRIPT_TIMEOUT_MS;
}

// "15s", "1.5s" - the timeout as an operator would write it.
export function FormatTimeout(TimeoutMs: number): string {
  return `${Number((TimeoutMs / 1000).toFixed(1))}s`;
}

// The end of a script's stderr, which is where the reason it failed almost
// always is. Capped so a chatty script cannot flood the execution panel (the
// Server also truncates errors, at 2048 characters).
export function TailText(Text: string, MaxLength = SCRIPT_ERROR_TAIL_LENGTH): string {
  const Trimmed = String(Text || '').trim();
  if (Trimmed.length <= MaxLength) return Trimmed;
  return `…${Trimmed.slice(-MaxLength).trimStart()}`;
}

// Stop a script process - the DIRECT child only, never its process tree.
//
// This is deliberate. Show scripts routinely exist to launch the show itself
// (QLab, a media server, a kiosk browser), and those applications are
// descendants of the script process. A tree kill on timeout or on quit would
// take the show down with the script, which is far worse than a script that
// overstayed its timeout. So only the launcher process we spawned is
// signalled; anything it started is left running.
//
// POSIX gets SIGTERM first so a script can clean up, then SIGKILL if it is
// still alive after a short grace. On Windows, kill() is already a hard
// TerminateProcess of that one process.
export function KillDirectChild(Child: ScriptProcess): void {
  try {
    Child.kill();
  } catch (Err) {
    Logger.warn(`Failed to stop script process: ${(Err as Error).message}`);
  }
  if (process.platform === 'win32') return;
  const Escalation = setTimeout(() => {
    if (Child.exitCode !== null || Child.signalCode !== null) return;
    try {
      Child.kill('SIGKILL');
    } catch (Err) {
      Logger.warn(`Failed to force-stop script process: ${(Err as Error).message}`);
    }
  }, SCRIPT_KILL_GRACE_MS);
  if (typeof Escalation.unref === 'function') Escalation.unref();
}

// Start the script: from this process, or through the administrator helper.
function StartScriptProcess(
  ScriptPath: string,
  ExtraArgs: string[],
  Variables: VariableEnvironment | null,
  ThroughHelper: boolean
): ScriptProcess {
  const { spawn } = require('child_process') as typeof import('child_process');

  const Launcher = ResolveLauncher(ScriptPath);

  // Ensure the script is executable on POSIX platforms before launching it.
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(ScriptPath, 0o755);
    } catch (chmodError) {
      Logger.warn(
        `Unable to set executable bit on ${ScriptPath}: ${(chmodError as Error).message}`
      );
    }
  }

  // Show variables are injected here and ONLY here, which is what makes them
  // reach every execution path - server dispatch, the tray menu and the
  // run-on-launch action all arrive at this one spawn.
  //
  // process.env must be spread in: passing `env` at all means we own the
  // whole block, and a script that lost PATH would fail in a way that looks
  // nothing like a variable problem. Show variables go last so they win, but
  // every name is prefixed SHOWTRAK_VAR_ (enforced in Modules/Variables), so
  // in practice they cannot collide with anything the OS provides.
  const ScriptEnvironment = { ...process.env, ...(Variables || {}) };

  // The same launcher, arguments, folder and environment either way. Run
  // by the helper, the script is the helper's child: stopping it (on
  // timeout, or when this app quits) is asked of the helper, and reaches
  // the same one process.
  const Child: ScriptProcess = ThroughHelper
    ? Elevation.SpawnPipe({
        File: Launcher.command,
        Args: Launcher.args.concat(ExtraArgs),
        Cwd: path.dirname(ScriptPath),
        Env: ScriptEnvironment as Record<string, string>,
      })
    : spawn(Launcher.command, Launcher.args.concat(ExtraArgs), {
        cwd: path.dirname(ScriptPath),
        windowsHide: true,
        env: ScriptEnvironment,
      });
  return Child;
}

interface ConsoleTail {
  Queue: (Chunk: string) => void;
  Cancel: () => void;
}

// Tail the console: surface the most recent non-empty output line as the
// running StatusText so it shows inline in the server's execution modal.
// Emits are throttled (trailing edge) so chatty scripts don't flood the
// socket, and capped in length (the server also enforces a 512-char limit).
// When the script defines a ConsoleFilter, only lines matching it are
// surfaced (see CompileConsoleFilter); non-matching output is still captured
// in StdOut/StdErr but never becomes the live status tail.
function CreateConsoleTail(
  ConsoleFilter: ScriptConsoleFilter | null,
  Report: ProgressReporter
): ConsoleTail {
  const MatchesConsoleFilter = CompileConsoleFilter(ConsoleFilter);
  const StripConsoleFilter = CompileConsoleStrip(ConsoleFilter);
  let LatestLine = '';
  let LastSentLine = '';
  let FlushTimer: NodeJS.Timeout | null = null;
  const ExtractLastLine = (text: string): string => {
    const lines = String(text).split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const trimmed = (lines[i] ?? '').trim();
      if (!trimmed) continue;
      if (MatchesConsoleFilter && !MatchesConsoleFilter(trimmed)) continue;
      if (StripConsoleFilter) {
        // Surface only the remainder after removing the matched text; an
        // empty remainder means nothing useful to show, so keep scanning
        // earlier lines for the most recent meaningful tail.
        const stripped = StripConsoleFilter(trimmed);
        if (!stripped) continue;
        return stripped;
      }
      return trimmed;
    }
    return '';
  };
  const FlushLine = () => {
    FlushTimer = null;
    if (!LatestLine || LatestLine === LastSentLine) return;
    LastSentLine = LatestLine;
    Report(65, LatestLine.slice(0, 200));
  };
  const QueueOutput = (chunk: string) => {
    const line = ExtractLastLine(chunk);
    if (!line) return;
    LatestLine = line;
    if (FlushTimer) return;
    FlushTimer = setTimeout(FlushLine, 200);
    if (FlushTimer && typeof FlushTimer.unref === 'function') FlushTimer.unref();
  };
  return {
    Queue: QueueOutput,
    Cancel: () => {
      if (FlushTimer) clearTimeout(FlushTimer);
    },
  };
}

export async function RunScriptFile(
  ScriptPath: string,
  ExtraArgs: string[] = [],
  OnProgress?: ProgressReporter,
  ConsoleFilter: ScriptConsoleFilter | null = null,
  Variables: VariableEnvironment | null = null,
  TimeoutMs: number = DEFAULT_SCRIPT_TIMEOUT_MS,
  OnOutput: OutputReporter | null = null,
  // Start it through the administrator helper instead of from this process.
  ThroughHelper = false
): Promise<string> {
  const Report: ProgressReporter = typeof OnProgress === 'function' ? OnProgress : () => {};
  return new Promise((resolve, reject) => {
    const Child = StartScriptProcess(ScriptPath, ExtraArgs, Variables, ThroughHelper);

    // Exactly one outcome per run, whichever of close / error / timeout / quit
    // gets there first.
    let Settled = false;
    let TimeoutTimer: NodeJS.Timeout | null = null;
    const Tracked: RunningScript = {
      Child,
      Abort: (Message: string) => {
        if (Settled) return;
        KillDirectChild(Child);
        Fail(new Error(Message));
      },
    };
    const Finish = () => {
      Settled = true;
      if (TimeoutTimer) clearTimeout(TimeoutTimer);
      Tail.Cancel();
      RunningScripts.delete(Tracked);
    };
    const Fail = (Err: Error) => {
      if (Settled) return;
      Finish();
      reject(Err);
    };
    const Succeed = (Output: string) => {
      if (Settled) return;
      Finish();
      resolve(Output);
    };
    RunningScripts.add(Tracked);

    // The process is now live - the server treats the Running stage (progress
    // >= 50) as the spinner state; StatusText from here on is live console tail.
    Child.on('spawn', () => Report(65, 'Running'));

    let StdOut = '';
    let StdErr = '';

    const Tail = CreateConsoleTail(ConsoleFilter, Report);

    // Output keeps being READ after the run has settled, but is discarded. A
    // process the script launched can inherit these pipes and outlive it; if
    // we stopped draining them it would block the moment it wrote, and
    // destroying them would hand it EPIPE - either of which can take down the
    // very show application the script started.
    //
    // No encoding is set on these pipes, so each chunk arrives as a Buffer.
    Child.stdout.on('data', (data: Buffer) => {
      if (Settled) return;
      const text = data.toString();
      StdOut += text;
      Tail.Queue(text);
      if (OnOutput) OnOutput('stdout', text);
    });
    Child.stderr.on('data', (data: Buffer) => {
      if (Settled) return;
      const text = data.toString();
      StdErr += text;
      Tail.Queue(text);
      if (OnOutput) OnOutput('stderr', text);
    });

    Child.on('error', (error) => {
      if (Settled) return;
      Logger.error(`Error executing script: ${error.message}`);
      Fail(error);
    });

    Child.on('close', (code, signal) => {
      // Stop tailing; the Complete response now owns the final StatusText.
      if (Settled) return;
      if (code === 0) {
        Logger.success(`Script executed successfully: ${StdOut}`);
        Succeed(StdOut);
        return;
      }
      // A non-zero exit is a failed run. Its stderr is usually the reason, so
      // that is what the operator sees; the exit code is the fallback.
      const Message =
        TailText(StdErr) ||
        (code === null && signal
          ? `Script was stopped by ${signal}.`
          : `Script exited with code ${code}.`);
      Logger.warn(`Script exited non-zero (${code ?? signal}): ${Message}`);
      Fail(new Error(Message));
    });

    // The script's Timeout is enforced here, so it applies to every run path
    // (server dispatch, tray, run-on-launch). On expiry the run fails at once
    // rather than waiting for 'close': a process the script launched can hold
    // the output pipes open indefinitely, so 'close' may never come.
    const Arm = (Limit: number, Message: string, Note: string): void => {
      if (TimeoutTimer) clearTimeout(TimeoutTimer);
      TimeoutTimer = setTimeout(() => {
        Logger.warn(`${Note} after ${Limit}ms; stopping it: ${ScriptPath}`);
        Tracked.Abort(Message);
      }, Limit);
      if (typeof TimeoutTimer.unref === 'function') TimeoutTimer.unref();
    };
    const ArmScriptTimeout = (): void => {
      const Limit = Math.max(1, Number(TimeoutMs) || DEFAULT_SCRIPT_TIMEOUT_MS);
      Arm(Limit, `Script timed out after ${FormatTimeout(Limit)}.`, 'Script timed out');
    };
    if (!Settled) {
      if (ThroughHelper) {
        // The helper may have to be started before it can start the script,
        // and that is not the script's time: a script given three seconds
        // would otherwise fail whenever the helper was not already running.
        // Its own clock starts when it does. (Stopped before then, it is
        // never started at all: see the broker.)
        Arm(
          HELPER_START_LIMIT_MS,
          'The administrator helper did not start the script in time.',
          'The administrator helper had not started the script'
        );
        Child.on('spawn', () => {
          if (!Settled) ArmScriptTimeout();
        });
      } else {
        ArmScriptTimeout();
      }
    }
  });
}
