// Starting the administrator helper on macOS and Linux: sudo runs it, told on
// its standard input where the client is listening. (Windows asks Task
// Scheduler instead: see system.StartTask.)
//
// Kept apart from the questions ./system asks, because this one process is not
// background work: it is what the show's scripts will run under, at the
// priority this app itself has, so it is the one program here whose priority
// is left alone.
import { spawn } from 'child_process';

import type { HelperCommand } from './launcher';
import type { Rendezvous } from './wire';

export interface StartedHelper {
  /**
   * Called once if what was started ends, with what it said on its way out.
   * After the helper has connected that is its ordinary end, and nobody asks.
   */
  OnEnded(Listener: (Why: string) => void): void;
}

const STDERR_KEPT_CHARS = 2000;

/** What sudo, or the helper, said: the last line that says anything. */
function LastLine(Text: string): string {
  const Lines = Text.split(/\r?\n/)
    .map((Line) => Line.trim())
    .filter((Line) => Line.length > 0);
  return Lines[Lines.length - 1] ?? '';
}

export function StartWithSudo(
  Sudo: string | null,
  Command: HelperCommand,
  Meeting: Rendezvous,
  Env: NodeJS.ProcessEnv
): StartedHelper {
  let Listener: ((Why: string) => void) | null = null;
  let Ended: string | null = null;
  const End = (Why: string): void => {
    if (Ended !== null) return;
    Ended = Why;
    if (Listener) Listener(Why);
  };

  // -n: never ask for a password. There is nobody to type one, and a prompt
  // nobody answers would hold the script that is waiting on this.
  const File = Sudo ?? Command.File;
  const Args = Sudo ? ['-n', '--', Command.File, ...Command.Args] : Command.Args;
  // The helper is this app started as an app. Run from a developer's shell
  // that tells Electron to behave as plain Node, it would not be one.
  const Environment = { ...Env };
  delete Environment.ELECTRON_RUN_AS_NODE;
  try {
    const Child = spawn(File, Args, { stdio: ['pipe', 'ignore', 'pipe'], env: Environment });
    let Said = '';
    Child.stderr?.on('data', (Data: Buffer) => {
      if (Said.length < STDERR_KEPT_CHARS) Said += Data.toString();
    });
    Child.on('error', (Err) => End(Err.message));
    Child.on('exit', (Code) => {
      const Line = LastLine(Said);
      End(
        /password is required|a terminal is required/i.test(Said)
          ? 'sudo wants a password for it: the administrator helper is not installed'
          : Line || `it ended with code ${Code ?? 'none'}`
      );
    });
    Child.stdin?.on('error', () => {
      // It ended before reading: 'exit' says why.
    });
    Child.stdin?.end(`${JSON.stringify(Meeting)}\n`);
  } catch (Err) {
    End(Err instanceof Error ? Err.message : String(Err));
  }

  return {
    OnEnded(Next: (Why: string) => void): void {
      Listener = Next;
      if (Ended !== null) Next(Ended);
    },
  };
}
