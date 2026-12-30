// Running the collectors' commands: reading, with administrator rights, what the
// system hides from the account the client runs as, and starting and stopping
// services, with those rights or without. They come from the administrator helper,
// when that is installed: the commands are the collectors' own, the most that is
// ever put in one is the name of a service this client found itself, and nobody
// at this machine is asked or shown anything.
import { spawn } from 'node:child_process';
import type { EventEmitter } from 'node:events';

import type { ServiceAdministratorAccess } from '@showtrak/protocol';
import type { Result } from '../../types/client';
import { Manager as Elevation } from '../Elevation';
import { CLocaleEnv } from '../StorageMonitor/df';
import { LowerChildPriority } from '../Utils/process-priority';
import type { ActionOutput, RunAction, ServiceReading } from './shared';

/** The helper gets 30 seconds to start; what it is then asked takes well under one. */
const TIMEOUT_MS = 45 * 1000;
/** Ten times what a thousand Windows services take. */
const MAX_OUTPUT = 4 * 1024 * 1024;

/** While something is hidden and there is no helper, it is looked for this often. */
const LOOK_INTERVAL_MS = 60 * 1000;
let lookedAt = -Infinity;

/** Whether the helper can be asked now. One that would not start is tried again by itself. */
export function HelperIsReady(): boolean {
  return Elevation.Mode() === 'helper' && !Elevation.StartFailing();
}

/** Run a program through the helper and answer what it printed. Never rejects. */
export function RunThroughHelper(File: string, Args: string[]): Promise<Result<string>> {
  return new Promise((resolve) => {
    const Child = Elevation.SpawnPipe({ File, Args, Cwd: null, Env: {} });
    const Chunks: Buffer[] = [];
    let Size = 0;
    const Finish = (Outcome: Result<string>): void => {
      clearTimeout(Timer);
      resolve(Outcome);
    };
    const GiveUp = (Why: string): void => {
      Finish([new Error(Why), null]);
      Child.kill('SIGKILL');
    };
    const Timer = setTimeout(() => GiveUp('The administrator helper did not answer'), TIMEOUT_MS);
    if (typeof Timer.unref === 'function') Timer.unref();
    Child.stdout.on('data', (Chunk: Buffer) => {
      Size += Chunk.length;
      if (Size > MAX_OUTPUT) return GiveUp('The administrator helper answered too much');
      Chunks.push(Chunk);
    });
    Child.on('error', (Err: Error) => Finish([Err, null]));
    Child.on('close', (Code: number | null) =>
      Finish(
        Code === 0
          ? [null, Buffer.concat(Chunks).toString('utf8')]
          : [new Error(`It ended with code ${Code}`), null]
      )
    );
  });
}

/** An action's output is a line or two; the rest of an endless one is not kept. */
const MAX_ACTION_OUTPUT = 64 * 1024;

/** Wait for a program to end, however long it takes. It is never stopped half way. */
function Finished(
  Child: EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }
): Promise<ActionOutput> {
  return new Promise((resolve, reject) => {
    const Keep = (Stream: EventEmitter): (() => string) => {
      const Chunks: Buffer[] = [];
      let Size = 0;
      Stream.on('data', (Chunk: Buffer) => {
        Size += Chunk.length;
        if (Size <= MAX_ACTION_OUTPUT) Chunks.push(Chunk);
      });
      return () => Buffer.concat(Chunks).toString('utf8');
    };
    const Output = Keep(Child.stdout);
    const Errors = Keep(Child.stderr);
    Child.on('error', reject);
    Child.on('close', (Code: number | null) =>
      resolve({ Code, Output: Output(), Errors: Errors() })
    );
  });
}

/** Run a program that does something, as administrator, through the helper. */
export function RunOnceThroughHelper(File: string, Args: string[]): Promise<ActionOutput> {
  return Finished(Elevation.SpawnPipe({ File, Args, Cwd: null, Env: { LC_ALL: 'C' } }));
}

/** The same with the rights the client itself has. */
export function RunHere(File: string, Args: string[]): Promise<ActionOutput> {
  const Child = spawn(File, Args, {
    env: CLocaleEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // The service itself is started by the system, at its own priority.
  LowerChildPriority(Child);
  return Finished(Child);
}

/**
 * How something the server asked for is run as administrator, or why it cannot be:
 * the rule a script that runs as administrator has.
 */
export function AdministratorRights(Encrypted: boolean): RunAction | string {
  const { Available, Mode, Reason } = Elevation.Availability(Encrypted);
  if (Available) return Mode === 'native' ? RunHere : RunOnceThroughHelper;
  switch (Reason) {
    case 'unencrypted':
      return 'This needs administrator rights, which are only used over an encrypted connection';
    case 'start-failed':
      return 'This needs administrator rights, and the administrator helper on this client does not start';
    case 'unsupported':
      return 'This needs administrator rights, which ShowTrak Client cannot get on this machine';
    default:
      return 'This needs administrator rights, and the administrator helper is not installed on this client';
  }
}

/**
 * The server is being told to have the helper installed: notice when somebody does
 * so without this app (from a terminal, or by deployment). Only on Windows, where
 * it is a look at Task Scheduler: sudo writes every such question in its log.
 */
export function LookForHelper(): void {
  if (process.platform !== 'win32' || Elevation.Status().Busy) return;
  if (Date.now() - lookedAt < LOOK_INTERVAL_MS) return;
  lookedAt = Date.now();
  void Elevation.Refresh().catch(() => {});
}

/** What the server is told about how the hidden services were read. */
export function AdministratorAccess(Reading: ServiceReading): ServiceAdministratorAccess {
  if (!Reading.Hidden) {
    // An administrator is shown everything, and is not told what others are not.
    return Elevation.Mode() === 'native' && process.platform !== 'linux' ? 'used' : 'not-needed';
  }
  if (Reading.AdministratorEveryMs === null) return 'used';
  // Until the system has answered whether the helper is there, nobody is told
  // that it is missing.
  if (!Elevation.Checked()) return 'used';
  const { Available, Reason } = Elevation.Availability(true);
  if (Available) return 'used';
  return Reason === 'start-failed' || Reason === 'unsupported' ? Reason : 'not-installed';
}
