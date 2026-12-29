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
/** launchd ends a job that does not end by itself after some seconds, or as many as the job asks for. */
const STOP_LIMIT_MS = 5 * 60 * 1000;
/** kickstart waits until launchd runs the job, at most ten seconds after its last run. */
const KICK_LIMIT_MS = 2 * 60 * 1000;
/** bootstrap: loaded already, disabled, or a property list launchd does not take. */
const NOT_ACCEPTED = 5;
const IN_PROGRESS = 36;
/** How a job ends whose program launchd could not run (EX_CONFIG). */
const NOT_LAUNCHED = 78;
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
  if (Code === NOT_ACCEPTED) return 'launchd did not accept its launchd file, or it is disabled';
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
  const First = await Look();
  await Wait(WATCH_MS);
  const Job = await Look();
  if (!Job) return 'It did not stay running: launchd no longer has it';
  if (EndedInError(Job)) {
    const Code = Job.ExitCode!;
    const How = Code < 0 ? `was ended by signal ${-Code}` : `ended with exit code ${Code}`;
    return `It did not stay running: it ${How}`;
  }
  if (Job.Pid && First && Job.Pid !== First.Pid && (First.Pid || EndedInError(First))) {
    return 'It did not stay running: it ended, and launchd started it again';
  }
  return null;
}

/** Run a loaded job now. Null when launchctl has not answered in time. */
async function Kick({ Label, Domain, Run }: JobControl, Again: boolean): Promise<number | null> {
  let Timer: NodeJS.Timeout | undefined;
  const TooLong = new Promise<null>((resolve) => {
    Timer = setTimeout(() => resolve(null), KICK_LIMIT_MS);
  });
  const Answer = Run(['kickstart', ...(Again ? ['-k'] : []), `${Domain}/${Label}`]);
  return Promise.race([Answer.then(({ Code }) => Code), TooLong]).finally(() =>
    clearTimeout(Timer)
  );
}

export async function ControlJob(Control: JobControl): Promise<string | null> {
  const { Domain, File, Action, Run, Look } = Control;
  if (Action === 'stop') return Stop(Control);
  let Job = await Look();
  if (Job?.Pid && Action === 'start') return null;
  if (Job && !Job.Pid && Job.ExitCode === NOT_LAUNCHED) {
    if (!File) return CouldNot(Action, 'its launchd file was not found');
    // Told to run it again, launchd would wait for the program to appear, however
    // long that takes. Loaded anew it is tried at once.
    const Failure = await Stop(Control);
    if (Failure) return Failure;
    Job = null;
  }
  // Loading one that starts by itself may be all it takes; running it a second
  // time would do its work twice.
  let Needed = true;
  if (!Job) {
    if (!File) return CouldNot(Action, 'its launchd file was not found');
    const { Code } = await Run(['bootstrap', Domain, File]);
    Job = await Look();
    if (!Job) return CouldNot(Action, Why(Code));
    Needed = !Job.Pid && Job.ExitCode === null;
  }
  if (Needed) {
    // -k only for one that runs: it would end the run it has just begun otherwise.
    const Code = await Kick(Control, Action === 'restart' && !!Job.Pid);
    if (Code !== 0) {
      const Pid = (await Look())?.Pid;
      if (!Pid || Pid === Job?.Pid)
        return CouldNot(Action, Code === null ? 'it did not respond in time' : Why(Code));
    }
  }
  return Watch(Look);
}
