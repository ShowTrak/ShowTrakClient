// Closing, ending and opening an application on Windows, by the shim in
// ./windows-control-shim. What it is about goes in as base64, so nothing in it is
// ever read as PowerShell.
import { existsSync } from 'node:fs';
import path from 'node:path';

import { Hosts, RunPowerShell, type PowerShellPrelude, type ReaderQuestion } from '../PowerShell';
import type { RunAction } from '../ServiceMonitor/shared';
import {
  IsShowTrakServer,
  NOT_INSTALLED,
  STOPS_SHOWTRAK,
  WhyNotByItself,
  type ApplicationControls,
  type Asked,
  type Opened,
} from './control';
import { WINDOWS_CONTROL_SHIM } from './windows-control-shim';

/** Opening one can take Windows seconds, on a busy machine or while it is checked for viruses. */
const TIMEOUT_MS = 15 * 1000;
const NEEDS_ADMINISTRATOR = 740;

// Windows' own: closed, they come back or take something of the desktop with them.
const PART_OF_WINDOWS = new Set([
  'dwm',
  'explorer',
  'lockapp',
  'logonui',
  'searchapp',
  'searchhost',
  'shellexperiencehost',
  'startmenuexperiencehost',
  'textinputhost',
  'winlogon',
]);

const PRELUDE: PowerShellPrelude = {
  Key: 'ShowTrak.ApplicationControl',
  Script:
    "if (-not ('ShowTrak.ApplicationControl' -as [type])) { " +
    `Add-Type -ErrorAction Stop -TypeDefinition (${Text(WINDOWS_CONTROL_SHIM)}) }`,
  ExtraTimeoutMs: 15 * 1000,
};

/** PowerShell for this text, whatever is in it. */
function Text(Value: string): string {
  const Encoded = Buffer.from(Value, 'utf8').toString('base64');
  return `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Encoded}'))`;
}

/** The same for the native reader, which takes it as it is. */
function ForReader(Method: Method, [First, Second]: string[]): ReaderQuestion {
  if (Method === 'Open') return { Op: 'application-open', Fields: { path: First, folder: Second } };
  if (Method === 'Activate') return { Op: 'application-activate', Fields: { app: First } };
  return { Op: `application-${Method.toLowerCase()}`, Fields: { name: First } };
}

type Method = 'Close' | 'End' | 'Open' | 'Activate';

interface Answer {
  /** Windows' number for what went wrong; 0 when nothing did. */
  Code: number;
  Pids: number[];
}

/** Have the shim do something: in the Desktop host, or with `Run` as administrator. */
async function Ask(Method: Method, Arguments: string[], Run: RunAction | null): Promise<Answer> {
  const Call = `[ShowTrak.ApplicationControl]::${Method}(${Arguments.map((Value) => `(${Text(Value)})`).join(', ')})`;
  let Output: string | null;
  if (Run) {
    const Root = process.env.SystemRoot || 'C:\\Windows';
    // No longer than a command line may be: see the test.
    ({ Output } = await Run(`${Root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `${PRELUDE.Script}; ${Call}`,
    ]));
  } else {
    [, Output] = await RunPowerShell(Hosts.Desktop, Call, {
      TimeoutMs: TIMEOUT_MS,
      Native: ForReader(Method, Arguments),
      Prelude: PRELUDE,
      FallbackTimeoutMs: TIMEOUT_MS,
    });
  }
  const Match = /^(ok|error)((?: -?\d+)*)\s*$/m.exec(Output ?? '');
  if (!Match) throw new Error('Windows did not answer');
  const Numbers = Match[2]!.split(' ').filter(Boolean).map(Number);
  return Match[1] === 'ok' ? { Code: 0, Pids: Numbers } : { Code: Numbers[0] || -1, Pids: [] };
}

const REASONS: Record<number, string> = {
  2: NOT_INSTALLED,
  3: NOT_INSTALLED,
  5: 'Windows refused access',
  1260: 'it is blocked by a policy of this machine',
  4551: 'it is blocked by a policy of this machine',
};

function Why(Code: number): string | null {
  if (!Code) return null;
  return REASONS[Code] ?? `Windows error ${Code < 0 ? `0x${(Code >>> 0).toString(16)}` : Code}`;
}

export const Controls: ApplicationControls = {
  WhyNotStopped(Name) {
    if (IsShowTrakServer(Name)) return STOPS_SHOWTRAK;
    return PART_OF_WINDOWS.has(Name.toLowerCase())
      ? `${Name} is part of Windows and always runs`
      : null;
  },

  WhyNotOpened({ Path, AppId }) {
    // The folder of a Store app changes with its version.
    if (AppId) return null;
    return existsSync(Path) ? WhyNotByItself(path.win32.basename(Path)) : NOT_INSTALLED;
  },

  async Close(Name, Run): Promise<Asked> {
    const { Code, Pids } = await Ask('Close', [Name], Run);
    return { Failure: Why(Code), Pids };
  },

  async End(Name, Run): Promise<Asked> {
    const { Code, Pids } = await Ask('End', [Name], Run);
    return { Failure: Why(Code), Pids };
  },

  async Open({ Path, AppId }, Rights): Promise<Opened> {
    const Method = AppId ? 'Activate' : 'Open';
    const Arguments = AppId ? [AppId] : [Path, path.win32.dirname(Path)];
    let { Code, Pids } = await Ask(Method, Arguments, null);
    if (Code === NEEDS_ADMINISTRATOR) {
      const Run = Rights();
      if (typeof Run === 'string') return { Failure: Run, Pid: null };
      ({ Code, Pids } = await Ask(Method, Arguments, Run));
    }
    return { Failure: Why(Code), Pid: Pids[0] ?? null };
  },
};

/** For the test that keeps an eye on its length. */
export const _constants = { PRELUDE };
