// Installing and removing the Windows desktop service (see ./service-record for
// what it is). Installing takes administrator rights: through the administrator
// helper where that is installed, which asks nobody, and otherwise with one question
// from Windows to whoever is at the machine. Removing takes none: the service does it
// itself. Only ever started from the config window, or as the client is uninstalled.
//
// Loaded on first use, never at startup.
import fs from 'fs';
import path from 'path';

import { Manager as AppDataManager } from '../AppData';
import { Manager as Elevation } from '../Elevation';
import { ParseWhoAmI } from '../Elevation/launcher';
import { Run, RunElevatedWindows, type RunResult } from '../Elevation/system';
import { CreateLogger } from '../Logger';
import { ErrorMessage } from '../Utils';
import { FindProgram } from './program';
import { ReadRecord } from './service-record';

const Logger = CreateLogger('RemoteDesktop');

// Of RunElevatedWindows, and of the program itself when it has not got the rights.
const NOT_APPROVED = 1223;
const NO_RIGHTS = 5;
const HELPER_LIMIT_MS = 30_000;

/** Through the administrator helper. Rejects when that will not start. */
function RunThroughHelper(File: string, Args: string[], LimitMs: number): Promise<RunResult> {
  return new Promise((Resolve, Reject) => {
    const Child = Elevation.SpawnPipe({
      File,
      Args,
      Cwd: null,
      // All of it: it is the whole environment the program gets.
      Env: { ...process.env } as Record<string, string>,
    });
    let Stderr = '';
    const Limit = setTimeout(() => {
      Child.kill();
      Reject(new Error('It took too long'));
    }, LimitMs);
    Child.stderr.on('data', (Chunk: Buffer) => {
      Stderr += Chunk.toString('utf8');
    });
    Child.on('error', (Err: Error) => {
      clearTimeout(Limit);
      Reject(Err);
    });
    Child.on('close', (Code: number | null) => {
      clearTimeout(Limit);
      Resolve({ Code, Stdout: '', Stderr });
    });
  });
}

async function RunAsAdministrator(File: string, Args: string[]): Promise<RunResult> {
  const Mode = Elevation.Mode();
  if (Mode === 'native') return Run(File, Args, HELPER_LIMIT_MS);
  if (Mode === 'helper') {
    try {
      return await RunThroughHelper(File, Args, HELPER_LIMIT_MS);
    } catch (Err) {
      // Somebody is at the machine and waiting: Windows can still ask them.
      Logger.warn(`The administrator helper could not do it: ${ErrorMessage(Err)}`);
    }
  }
  return RunElevatedWindows(process.env, File, Args);
}

/** Why it did not work, or null when it did. */
function FailureOf(Result: RunResult, What: string): string | null {
  if (Result.Code === 0) return null;
  if (Result.Code === NOT_APPROVED) return 'Approval was not given.';
  if (Result.Code === NO_RIGHTS) return `${What} It takes administrator rights.`;
  const Said = Result.Stderr.trim().split(/\r?\n/).pop();
  return Said ? `${What} ${Said}` : What;
}

/** Who is signed in here: the one account that may then use the service. */
async function OwnAccount(): Promise<string> {
  const WhoAmI = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
  const Answer = await Run(WhoAmI, ['/user', '/fo', 'csv', '/nh']);
  const Account = ParseWhoAmI(Answer.Stdout);
  if (!Account) throw new Error('Windows did not say which account this is.');
  return Account.Sid;
}

/**
 * Install the service, or put this version in the place of an older one. It is
 * held to the server this client is connected to now.
 */
export async function InstallService(Certificate: string | null): Promise<void> {
  const Program = FindProgram();
  if (!Program)
    throw new Error('The desktop service is missing from this copy of ShowTrak Client.');
  if (!Certificate) {
    throw new Error('Connect to ShowTrak Server over an encrypted connection first.');
  }
  const User = await OwnAccount();
  const File = path.join(AppDataManager.GetProfileDirectory(), 'RemoteDesktopServer.pem');
  fs.writeFileSync(File, Certificate);
  try {
    const Result = await RunAsAdministrator(Program, [
      'service',
      'install',
      '--certificate-file',
      File,
      '--user',
      User,
    ]);
    const Failure = FailureOf(Result, 'The desktop service was not installed.');
    if (Failure) throw new Error(Failure);
    Logger.log('Desktop service installed');
  } finally {
    fs.rmSync(File, { force: true });
  }
}

export async function RemoveService(): Promise<void> {
  const Program = FindProgram();
  if (!Program)
    throw new Error('The desktop service is missing from this copy of ShowTrak Client.');
  const Args = ['service', 'uninstall'];
  // The service removes itself for the account it was installed for. Only where that
  // does not work does it take an administrator.
  let Result = await Run(Program, Args, HELPER_LIMIT_MS);
  if (Result.Code !== 0) Result = await RunAsAdministrator(Program, Args);
  const Failure = FailureOf(Result, 'The desktop service was not removed.');
  if (Failure) throw new Error(Failure);
  Logger.log('Desktop service removed');
}

/**
 * As the client is uninstalled. Asks nobody: the service removes itself, and where
 * that fails the administrator helper does it, if there is one. So this has to run
 * before the helper itself is removed. Answers whether the service is gone.
 */
export async function RemoveServiceForUninstall(LimitMs: number): Promise<boolean> {
  const Program = FindProgram();
  if (!ReadRecord() || !Program) return ReadRecord() === null;
  const Deadline = Date.now() + LimitMs;
  const Args = ['service', 'uninstall'];
  const Left = (): number => Math.max(500, Deadline - Date.now());
  await Run(Program, Args, Left());
  if (ReadRecord() === null) return true;
  await Elevation.Refresh();
  if (Elevation.Mode() === 'helper') await RunThroughHelper(Program, Args, Left());
  return ReadRecord() === null;
}
