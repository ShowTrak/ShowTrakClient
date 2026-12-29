// Starting and stopping a launchd job. A job that is only killed is started again
// at once when its property list says so, so stopping one takes it out of launchd
// (bootout) until it is started again or the machine is. launchctl's exit codes
// say little (taking a job out answers "in progress", putting one in that is there
// already an input/output error), so what counts is what launchd lists afterwards.
import type { ServiceAction } from '@showtrak/protocol';
import { Wait } from '../Utils';
import type { Job } from './macos';
import { CouldNot, WATCH_MS, type ActionOutput } from './shared';

const LOOK_EVERY_MS = 500;
/** launchd gives a job 20 seconds to end by itself, unless the job says otherwise. */
const STOP_LIMIT_MS = 5 * 60 * 1000;
const IN_PROGRESS = 36;
const DISABLED = 119;
/** Refused by System Integrity Protection. */
const PROTECTED = 150;

// SIGTERM is how launchd stops a job, and SIGKILL how it ends an idle one.
const ENDED_BY_LAUNCHD = new Set([-15, -9]);

/** Whether a job is not running because its last run ended in an error. */
export function EndedInError(Job: Job): boolean {
  return !Job.Pid && !!Job.ExitCode && !ENDED_BY_LAUNCHD.has(Job.ExitCode);
}

export interface JobControl {
  Label: string;
  /** `system`, or `gui/<uid>` for the signed-in account's. */
  Domain: string;
  /** Its property list, where that is known. */
  File: string | null;
  Action: ServiceAction;
  /** Run launchctl with the rights the job needs. */
  Run(Args: string[]): Promise<ActionOutput>;
  /** The job as launchd lists it now; null when it is not loaded. */
  Look(): Promise<Job | null>;
}

function Why(Code: number | null): string {
  if (Code === DISABLED) return 'it is disabled';
  if (Code === PROTECTED) return 'macOS protects it';
  return `launchctl answered with error ${Code ?? 'unknown'}`;
}

async function Stop({ Label, Domain, File, Run, Look }: JobControl): Promise<string | null> {
  if (!(await Look())) return null;
  if (!File) {
    return 'It was not stopped, because it could not be started again: its launchd file was not found';
  }
  const { Code } = await Run(['bootout', `${Domain}/${Label}`]);
  for (let Waited = 0; await Look(); Waited += LOOK_EVERY_MS) {
    if ((Code !== 0 && Code !== IN_PROGRESS) || Waited >= STOP_LIMIT_MS) {
      return CouldNot('stop', Code ? Why(Code) : 'it did not respond in time');
    }
    await Wait(LOOK_EVERY_MS);
  }
  return null;
}

/** Look whether it stays. One that did its work and ended without an error is fine. */
async function Watch(Look: JobControl['Look']): Promise<string | null> {
  await Wait(WATCH_MS);
  const Job = await Look();
  if (!Job) return 'It did not stay running: launchd no longer has it';
  if (EndedInError(Job)) {
    const Code = Job.ExitCode!;
    const How = Code < 0 ? `was ended by signal ${-Code}` : `ended with exit code ${Code}`;
    return `It did not stay running: it ${How}`;
  }
  return null;
}

export async function ControlJob(Control: JobControl): Promise<string | null> {
  const { Label, Domain, File, Action, Run, Look } = Control;
  if (Action === 'stop') return Stop(Control);
  const Target = `${Domain}/${Label}`;
  let Job = await Look();
  if (Job?.Pid && Action === 'start') return null;
  // Loading one that starts by itself may be all it takes; running it a second
  // time would do its work twice.
  let Kick = true;
  if (!Job) {
    if (!File) return CouldNot(Action, 'its launchd file was not found');
    const { Code } = await Run(['bootstrap', Domain, File]);
    Job = await Look();
    if (!Job) return CouldNot(Action, Why(Code));
    Kick = !Job.Pid && Job.ExitCode === null;
  }
  if (Kick) {
    const Again = Action === 'restart' ? ['-k'] : [];
    const { Code } = await Run(['kickstart', ...Again, Target]);
    if (Code !== 0) {
      const Pid = (await Look())?.Pid;
      if (!Pid || Pid === Job?.Pid) return CouldNot(Action, Why(Code));
    }
  }
  return Watch(Look);
}
