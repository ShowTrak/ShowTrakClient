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
  /** This app is itself running elevated, "as administrator" (Windows). */
  Elevated: boolean;
  /**
   * Windows' own sudo is switched on in the mode that runs a program in the
   * terminal it was asked from (Windows 11 24H2 and later).
   */
  SudoInline: boolean;
}

const UNKNOWN: MachineFacts = { Wsl: false, Elevated: false, SudoInline: false };

// Where Windows keeps the WSL distributions a user has installed: one key
// each, with the name it goes by.
const LXSS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss';

/** Whether `reg query <Lxss> /s /v DistributionName` found a distribution. */
export function ParseWslQuery(Output: unknown): boolean {
  return typeof Output === 'string' && /^\s*DistributionName\s+REG_SZ\s+\S/im.test(Output);
}

// How much a process may do is a group in its token: high for one running
// elevated, system for a service. By number, so not in any one language.
const ELEVATED_LEVELS = /\bS-1-16-(12288|16384)\b/;

/** Whether `whoami /groups` shows a process running elevated. */
export function ParseElevatedGroups(Output: unknown): boolean {
  return typeof Output === 'string' && ELEVATED_LEVELS.test(Output);
}

// Where the setting for Windows' sudo is kept, and where an organisation's
// policy caps it. 3 is "inline": the program runs in the asking terminal.
const SUDO_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Sudo';
const SUDO_POLICY_KEY = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\Sudo';
const SUDO_INLINE = 3;

/** The mode `reg query <key> /v Enabled` reports, or null when it reports none. */
export function ParseSudoMode(Output: unknown): number | null {
  if (typeof Output !== 'string') return null;
  const Match = /^\s*Enabled\s+REG_DWORD\s+0x([0-9a-f]+)\s*$/im.exec(Output);
  return Match && Match[1] ? parseInt(Match[1], 16) : null;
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
  const Reg = path.win32.join(Root, 'System32', 'reg.exe');
  // reg.exe exits with an error when a key or value is not there: read as
  // "not set", like anything else that cannot be asked.
  const Ask = (File: string, Args: string[]): Promise<string> =>
    RunProgram(File, Args).catch(() => '');
  const [Lxss, Groups, Sudo, SudoPolicy] = await Promise.all([
    Ask(Reg, ['query', LXSS_KEY, '/s', '/v', 'DistributionName']),
    Ask(path.win32.join(Root, 'System32', 'whoami.exe'), ['/groups', '/fo', 'csv', '/nh']),
    Ask(Reg, ['query', SUDO_KEY, '/v', 'Enabled']),
    Ask(Reg, ['query', SUDO_POLICY_KEY, '/v', 'Enabled']),
  ]);
  Facts.Wsl = ParseWslQuery(Lxss);
  Facts.Elevated = ParseElevatedGroups(Groups);
  // A policy only ever lowers what the setting allows.
  const Policy = ParseSudoMode(SudoPolicy);
  Facts.SudoInline =
    ParseSudoMode(Sudo) === SUDO_INLINE && (Policy === null || Policy === SUDO_INLINE);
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
