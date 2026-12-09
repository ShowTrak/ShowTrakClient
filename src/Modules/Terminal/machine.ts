// What a Live Terminal needs to know about this machine that takes asking
// another program, so cannot be known the moment the app starts.
//
// Asked once, in the background, the first time anything wants to know. Until
// the answer is in, the cautious one stands (nothing extra is offered), and
// when it arrives whoever is listening is told what the machine offers changed.
import { execFile } from 'child_process';
import path from 'path';

import { LowerChildPriority } from '../Utils/process-priority';

export interface MachineFacts {
  /** A Linux distribution is installed under WSL for this user (Windows). */
  Wsl: boolean;
}

const UNKNOWN: MachineFacts = { Wsl: false };

// Where Windows keeps the WSL distributions a user has installed: one key
// each, with the name it goes by.
const LXSS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss';

/** Whether `reg query <Lxss> /s /v DistributionName` found a distribution. */
export function ParseWslQuery(Output: unknown): boolean {
  return typeof Output === 'string' && /^\s*DistributionName\s+REG_SZ\s+\S/im.test(Output);
}

export type RunProgram = (File: string, Args: string[]) => Promise<string>;

const Run: RunProgram = (File, Args) =>
  new Promise((Resolve, Reject) => {
    const Child = execFile(
      File,
      Args,
      { windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024 },
      (Err, Stdout) => (Err ? Reject(Err) : Resolve(String(Stdout)))
    );
    // Background work on a machine whose real job is the show.
    LowerChildPriority(Child);
  });

/** Ask the machine. Never rejects: what cannot be found out stays unknown. */
export async function ProbeMachine(
  Platform: NodeJS.Platform,
  Env: NodeJS.ProcessEnv,
  RunProgram: RunProgram = Run
): Promise<MachineFacts> {
  const Facts: MachineFacts = { ...UNKNOWN };
  if (Platform !== 'win32') return Facts;
  const Root = Env.SystemRoot || Env.windir || 'C:\\Windows';
  try {
    // reg.exe exits with an error when the key is not there: no WSL.
    Facts.Wsl = ParseWslQuery(
      await RunProgram(path.win32.join(Root, 'System32', 'reg.exe'), [
        'query',
        LXSS_KEY,
        '/s',
        '/v',
        'DistributionName',
      ])
    );
  } catch {
    Facts.Wsl = false;
  }
  return Facts;
}

let known: MachineFacts = UNKNOWN;
let asked = false;

/**
 * What is known so far. The first call starts the asking; `OnChange` is called
 * if the answer turns out to differ from what was assumed meanwhile.
 */
export function GetMachineFacts(OnChange?: () => void): MachineFacts {
  if (!asked) {
    asked = true;
    ProbeMachine(process.platform, process.env)
      .then((Facts) => {
        const Changed = JSON.stringify(Facts) !== JSON.stringify(known);
        known = Facts;
        if (Changed && OnChange) OnChange();
      })
      .catch(() => {
        // ProbeMachine does not reject; nothing to do if it somehow did.
      });
  }
  return known;
}
