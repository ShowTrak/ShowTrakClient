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
import { ResolveCommand } from './paths';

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
/**
 * How long a run waits for its output to close once the script's own process
 * has ended, before it ends with what that process's exit code says.
 *
 * The output closes ('close') when nothing holds the pipes any more, which is
 * at once for a script that leaves nothing running. A program the script
 * started inherits the pipes, though (`start "" app.exe` in a batch file,
 * `app &` in a shell script), and holds them for as long as it runs: a script
 * that started the show and exited was reported as timed out for that.
 *
 * The wait is not time the pipes need. A write to a pipe (Windows) or to the
 * socket pair Node uses as one (macOS, Linux) is finished when it returns, so
 * a process that has ended has nothing still on its way, and Node has read
 * what was waiting by the time it reports the exit. Measured on 2026-12-25
 * with a started program holding the pipes and up to 1 MB written: in all 225
 * runs the script's last line was read before its exit was reported, by 0.03
 * to 1.5 ms on Linux and macOS and by 3 to 7 ms on Windows 11.
 *
 * The administrator helper is where the order can turn round: it stops
 * reading a script's output while this app catches up with what it has sent,
 * and reports the exit meanwhile. In 516 runs through it the last of the
 * output came after the exit eight times, by 5 ms and 64 KB at the most. So
 * this is a margin for a helper that is slow to get its turn on a busy
 * machine, the same on every system. Only a run whose output is still held
 * open pays it, and such a run used to wait for its whole Timeout.
 */
const EXIT_GRACE_MS = 250;
/** How much of a failing script's stderr is surfaced as its error. */
const SCRIPT_ERROR_TAIL_LENGTH = 500;

/**
 * A script process that is still running, and how to stop it.
 *
 * Tracked so the app can stop its own scripts on quit rather than leaving them
 * orphaned. `Abort` kills the DIRECT child only and fails the run with the
 * given message - see KillDirectChild for why it never kills the tree. A
 * script whose process has already ended is not stopped: its run ends with the
 * result it has.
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
    Event: 'exit' | 'close',
    Listener: (Code: number | null, Signal: NodeJS.Signals | null) => void
  ): unknown;
  kill(Signal?: NodeJS.Signals): boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

/** How a script's own process ended: its exit code, or the signal that stopped it. */
interface ScriptEnd {
  Code: number | null;
  Signal: NodeJS.Signals | null;
}

/** What a script has written while its run was going. */
interface ScriptOutput {
  StdOut: string;
  StdErr: string;
}

export const RunningScripts = new Set<RunningScript>();

/**
 * The progress a run is at once its process is going. Below it the script has
 * not started, and a run that ends there never ran it.
 */
export const RUNNING_PROGRESS = 65;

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

  const Command = ResolveCommand(ScriptPath, ExtraArgs);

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

  // The same command, arguments, folder and environment either way. Run
  // by the helper, the script is the helper's child: stopping it (on
  // timeout, or when this app quits) is asked of the helper, and reaches
  // the same one process.
  const Child: ScriptProcess = ThroughHelper
    ? Elevation.SpawnPipe({
        File: Command.command,
        Args: Command.args,
        Verbatim: Command.verbatim,
        Cwd: path.dirname(ScriptPath),
        Env: ScriptEnvironment as Record<string, string>,
      })
    : spawn(Command.command, Command.args, {
        cwd: path.dirname(ScriptPath),
        windowsHide: true,
        windowsVerbatimArguments: Command.verbatim,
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
    Report(RUNNING_PROGRESS, LatestLine.slice(0, 200));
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

// Collects what the script writes while its run is going (`Going` answers
// whether it still is), handing each piece to `OnText` as it arrives.
//
// Output keeps being READ after the run has settled, but is discarded. A
// process the script launched can inherit these pipes and outlive it; if
// we stopped draining them it would block the moment it wrote, and
// destroying them would hand it EPIPE - either of which can take down the
// very show application the script started.
//
// No encoding is set on these pipes, so each chunk arrives as a Buffer.
function CollectOutput(
  Child: ScriptProcess,
  Going: () => boolean,
  OnText: OutputReporter
): ScriptOutput {
  const Output: ScriptOutput = { StdOut: '', StdErr: '' };
  Child.stdout.on('data', (data: Buffer) => {
    if (!Going()) return;
    const text = data.toString();
    Output.StdOut += text;
    OnText('stdout', text);
  });
  Child.stderr.on('data', (data: Buffer) => {
    if (!Going()) return;
    const text = data.toString();
    Output.StdErr += text;
    OnText('stderr', text);
  });
  return Output;
}

// What a run whose process ended this way failed with, or null when it
// worked; the log is told which. A non-zero exit is a failed run. Its stderr
// is usually the reason, so that is what the operator sees; the exit code is
// the fallback.
function FailureOf(End: ScriptEnd, Output: ScriptOutput): string | null {
  if (End.Code === 0) {
    Logger.success(`Script executed successfully: ${Output.StdOut}`);
    return null;
  }
  const Message =
    TailText(Output.StdErr) ||
    (End.Code === null && End.Signal
      ? `Script was stopped by ${End.Signal}.`
      : `Script exited with code ${End.Code}.`);
  Logger.warn(`Script exited non-zero (${End.Code ?? End.Signal}): ${Message}`);
  return Message;
}

// Calls `Then` once what a process wrote before it ended has had its chance to
// arrive (see EXIT_GRACE_MS), and answers how to call that off.
//
// A timer alone would not do. It runs before anything is read, so one that
// came due while this app was busy with something else would end the run
// ahead of output that had been waiting to be read all along. `Then` is
// therefore called one turn of the event loop after the timer, which is a turn
// in which everything that has arrived is read first.
function AfterExitGrace(Then: () => void): () => void {
  let Turn: NodeJS.Immediate | null = null;
  const Timer = setTimeout(() => {
    Turn = setImmediate(Then);
  }, EXIT_GRACE_MS);
  return () => {
    clearTimeout(Timer);
    if (Turn) clearImmediate(Turn);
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

    // Exactly one outcome per run, whichever of close / exit / error / timeout
    // / quit gets there first.
    let Settled = false;
    let TimeoutTimer: NodeJS.Timeout | null = null;
    // How the script's own process ended, once it has. That is the run's
    // result from then on: only its output is still waited for, briefly.
    let Ended: ScriptEnd | null = null;
    let StopWaitingForOutput: (() => void) | null = null;
    const Tracked: RunningScript = {
      Child,
      Abort: (Message: string) => {
        if (Settled) return;
        // It has ended by itself: there is nothing left to stop.
        if (Ended) return Conclude(Ended);
        KillDirectChild(Child);
        Fail(new Error(Message));
      },
    };
    const Finish = () => {
      Settled = true;
      if (TimeoutTimer) clearTimeout(TimeoutTimer);
      if (StopWaitingForOutput) StopWaitingForOutput();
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
    // The run's result, from how the script's process ended.
    const Conclude = (End: ScriptEnd) => {
      if (Settled) return;
      const Failure = FailureOf(End, Output);
      if (Failure === null) Succeed(Output.StdOut);
      else Fail(new Error(Failure));
    };
    RunningScripts.add(Tracked);

    // The process is now live - the server treats the Running stage (progress
    // >= 50) as the spinner state; StatusText from here on is live console tail.
    Child.on('spawn', () => Report(RUNNING_PROGRESS, 'Running'));

    const Tail = CreateConsoleTail(ConsoleFilter, Report);
    const Output = CollectOutput(
      Child,
      () => !Settled,
      (Stream, Text) => {
        Tail.Queue(Text);
        if (OnOutput) OnOutput(Stream, Text);
      }
    );

    Child.on('error', (error) => {
      if (Settled) return;
      // Only the way to its output has gone (the administrator helper
      // stopped): the script itself had already ended.
      if (Ended) return Conclude(Ended);
      Logger.error(`Error executing script: ${error.message}`);
      Fail(error);
    });

    // The process has ended and nothing holds its output open any more: the
    // usual end of a run, and all of its output is in.
    Child.on('close', (Code, Signal) => Conclude({ Code, Signal }));

    // The process has ended. Unless 'close' comes first, the run ends a moment
    // from now with what the exit code says: something the script started may
    // hold its output open, and 'close' waits for that too (see
    // EXIT_GRACE_MS). The pipes stay open and are still read (see
    // CollectOutput), and nothing is stopped.
    Child.on('exit', (Code, Signal) => {
      if (Settled || Ended) return;
      const End: ScriptEnd = { Code, Signal };
      Ended = End;
      // The Timeout was the script's, and the script has ended within it.
      if (TimeoutTimer) clearTimeout(TimeoutTimer);
      StopWaitingForOutput = AfterExitGrace(() => {
        Logger.log(`Script ended; something it started still has its output open: ${ScriptPath}`);
        Conclude(End);
      });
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
          if (!Settled && !Ended) ArmScriptTimeout();
        });
      } else {
        ArmScriptTimeout();
      }
    }
  });
}
