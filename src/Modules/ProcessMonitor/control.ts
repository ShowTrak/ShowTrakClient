// Starting, stopping, force stopping and restarting an application because the
// server asked for it.
//
// The server names an application and nothing else, by the name this client
// reports it under. What is started is what this client saw running under that
// name itself (./known), without a file or any arguments. Administrator rights are
// used only where the application takes them, under the same rule as for a script
// that runs as administrator, and nobody at this machine is asked anything.
//
// Every answer is looked at: closed is no longer in the list, started is in it.
import type {
  ApplicationAction,
  ApplicationControlRequest,
  ApplicationControlResult,
  RunningApplicationItem,
} from '@showtrak/protocol';
import { ErrorText } from '../AudioMonitor/shared';
import { CreateLogger } from '../Logger';
import { AdministratorRights } from '../ServiceMonitor/administrator';
import type { RunAction } from '../ServiceMonitor/shared';
import { AnswerWithin, IsRunning, TAKES_LONGER, Wait } from '../Utils';
import { Recall, type ApplicationSource } from './known';

const Logger = CreateLogger('ProcessMonitor');

/** The server gives up on an answer after 35 seconds. */
const ANSWER_WITHIN_MS = 25 * 1000;
/** How long the answer waits for the new state to have been reported first. */
const REPORT_WITHIN_MS = 2 * 1000;
/** How long an application gets to close, and to appear. */
const CLOSE_WITHIN_MS = 10 * 1000;
const APPEAR_WITHIN_MS = 10 * 1000;
/** An application that was ended is gone at once; Windows may take a moment over a large one. */
const END_WITHIN_MS = 5 * 1000;
/** How long one that was just started has to stay to count as started. */
const STAY_MS = 1000;
const LOOK_EVERY_MS = 400;
const MAX_NAME = 512;

/** What asking an application to close, or ending it, came to. */
export interface Asked {
  /** Why it did not work, to follow "X could not be stopped: "; null when it did. */
  Failure: string | null;
  /** The processes it was done to. */
  Pids: number[];
}

/** What opening an application came to. */
export interface Opened {
  Failure: string | null;
  /** The process that was started, where that is known. */
  Pid: number | null;
}

/** One platform's way to close, end and open an application. */
export interface ApplicationControls {
  /** Why stopping it would take the desktop or ShowTrak with it; null when it would not. */
  WhyNotStopped(Name: string): string | null | Promise<string | null>;
  /** Why it cannot be opened from what is known of it; null when it can be tried. */
  WhyNotOpened(Source: ApplicationSource): string | null;
  /** Ask all instances to close. `Run` is set when that takes administrator rights. */
  Close(Name: string, Run: RunAction | null): Promise<Asked>;
  /** End all instances now. */
  End(Name: string, Run: RunAction | null): Promise<Asked>;
  /** `Rights` is asked when the program turns out to want to run as administrator. */
  Open(Source: ApplicationSource, Rights: () => RunAction | string): Promise<Opened>;
}

export interface ControlContext {
  Controls: ApplicationControls | undefined;
  Encrypted: boolean;
  /** The application as it is in the list now, null when it is not, undefined when that cannot be told. */
  Look(Name: string): Promise<RunningApplicationItem | null | undefined>;
  /** Read the list and report it, now that something was done. */
  ReportAgain(): Promise<void>;
}

// Programs that run another one: opened by themselves they do nothing, or show
// something else than what ran in them.
const RUNS_ANOTHER =
  /^(python[\d.]*w?|javaw?|node|electron|perl[\d.]*|ruby[\d.]*|php[\d.]*|lua[\d.]*|gjs(-console)?|(ba|da|z|fi|k)?sh|mono(-sgen)?|dotnet|wine(64)?(-preloader)?|[wc]script|mshta|pwsh|powershell|cmd|autohotkey\w*)(\.exe)?$/i;

/** Why a program cannot be opened by itself, without what it was running; null when it can. */
export function WhyNotByItself(Program: string): string | null {
  return RUNS_ANOTHER.test(Program)
    ? `it runs in ${Program}, and ShowTrak only knows that program. Start it with a script instead`
    : null;
}

export const NOT_INSTALLED = 'it is no longer installed on this client';

/** Stopping the server that asks would be the last thing it does. */
export const IsShowTrakServer = (Name: string): boolean =>
  /^showtrak[- ]?server$/i.test(Name.trim());
export const STOPS_SHOWTRAK = 'ShowTrak itself cannot be stopped from here';

/** The applications something is being done to, by lower-cased name. */
const InProgress = new Set<string>();

const DONE: Record<ApplicationAction, string> = {
  start: 'started',
  stop: 'stopped',
  'force-stop': 'force stopped',
  restart: 'restarted',
};

function ParseRequest(Request: unknown): ApplicationControlRequest | null {
  if (!Request || typeof Request !== 'object') return null;
  const { Name, Action } = Request as Record<string, unknown>;
  if (typeof Name !== 'string' || !Name.trim() || Name.length > MAX_NAME) return null;
  if (typeof Action !== 'string' || !Object.hasOwn(DONE, Action)) return null;
  return { Name: Name.trim(), Action: Action as ApplicationAction };
}

type Outcome = Pick<ApplicationControlResult, 'Error' | 'StillRunning'>;
const Failed = (Why: string): Outcome => ({ Error: Why });
const WORKED: Outcome = { Error: null };

/** Look until it is (or is not) in the list. Answers what the last look showed. */
async function LookUntil(
  Name: string,
  Present: boolean,
  LimitMs: number,
  { Look }: ControlContext
): Promise<{ Reached: boolean; Item: RunningApplicationItem | null | undefined }> {
  const End = Date.now() + LimitMs;
  for (;;) {
    const Item = await Look(Name);
    if (Item !== undefined && !!Item === Present) return { Reached: true, Item };
    if (Date.now() >= End) return { Reached: false, Item };
    await Wait(LOOK_EVERY_MS);
  }
}

/** Stop or end all instances of a running application, and see that they are gone. */
async function Close(
  Item: RunningApplicationItem,
  Action: ApplicationAction,
  Context: ControlContext
): Promise<Outcome> {
  const { Controls, Encrypted } = Context;
  const { Name } = Item;
  const Why = await Controls!.WhyNotStopped(Name);
  if (Why) return Failed(Why);
  const Run = Item.Administrator ? AdministratorRights(Encrypted) : null;
  if (typeof Run === 'string') return Failed(Run);

  const Force = Action === 'force-stop';
  const { Failure, Pids } = await (Force ? Controls!.End(Name, Run) : Controls!.Close(Name, Run));
  if (Failure) return Failed(`${Name} could not be ${DONE[Action]}: ${Failure}`);
  const Limit = Date.now() + (Force ? END_WITHIN_MS : CLOSE_WITHIN_MS);
  const Look = await LookUntil(Name, false, Limit - Date.now(), Context);
  if (!Look.Reached) {
    if (Force) return Failed(`${Name} is still running, or was started again right away`);
    const Reason =
      Look.Item?.Responding === false
        ? 'It is not responding.'
        : 'It may be asking about unsaved work.';
    return { Error: `${Name} did not stop. ${Reason}`, StillRunning: true };
  }
  // Its window is gone and it may still be busy closing: started too soon, some
  // find themselves running already. One that stays behind (in the notification
  // area, say) is not waited for any longer than that.
  if (Action === 'restart') {
    while (Pids.some(IsRunning) && Date.now() < Limit) await Wait(LOOK_EVERY_MS);
  }
  return WORKED;
}

async function Open(
  Name: string,
  Source: ApplicationSource,
  Context: ControlContext
): Promise<Outcome> {
  let NoRights: string | null = null;
  const { Failure, Pid } = await Context.Controls!.Open(Source, () => {
    const Rights = AdministratorRights(Context.Encrypted);
    if (typeof Rights === 'string') NoRights = Rights;
    return Rights;
  });
  if (Failure) return Failed(NoRights ?? `${Name} could not be started: ${Failure}`);
  const Look = await LookUntil(Name, true, APPEAR_WITHIN_MS, Context);
  if (!Look.Reached) {
    return Failed(
      Pid !== null && IsRunning(Pid)
        ? `${Name} was started, but has not appeared yet. It may need longer`
        : `${Name} was started, but did not stay open`
    );
  }
  await Wait(STAY_MS);
  if ((await Context.Look(Name)) === null) return Failed(`${Name} closed again right away`);
  return WORKED;
}

/** What to open for it, or why it cannot be started. */
function SourceFor(Name: string, Controls: ApplicationControls): ApplicationSource | string {
  const Source = Recall(Name);
  if (!Source) {
    return `ShowTrak has not seen ${Name} running on this machine yet, so it doesn't know what to open. Open it there once.`;
  }
  const Why = Controls.WhyNotOpened(Source);
  return Why ? `${Name} cannot be started: ${Why}` : Source;
}

async function Carry(
  Name: string,
  Action: ApplicationAction,
  Item: RunningApplicationItem | null,
  Context: ControlContext
): Promise<Outcome> {
  if (Action === 'stop' || Action === 'force-stop') {
    if (Item) return Close(Item, Action, Context);
    // It closed while the server was asking.
    return Recall(Name) ? WORKED : Failed(`${Name} is not running on this client`);
  }
  if (Action === 'start' && Item) return WORKED;
  // Known before anything is closed: a restart that cannot start is a stop.
  const Source = SourceFor(Name, Context.Controls!);
  if (typeof Source === 'string') return Failed(Source);
  if (Item) {
    const Closed = await Close(Item, Action, Context);
    if (Closed.Error) return Closed;
  }
  return Open(Item?.Name ?? Recall(Name)!.Name, Source, Context);
}

/** Answers in every case, within 25 seconds, usually after the new state has been reported. */
export async function ControlApplication(
  Request: unknown,
  Context: ControlContext
): Promise<ApplicationControlResult> {
  const Refuse = (Why: string): ApplicationControlResult => ({ Success: false, Error: Why });
  const Wanted = ParseRequest(Request);
  if (!Wanted) return Refuse('Invalid application request');
  if (!Context.Controls) return Refuse('Applications cannot be controlled on this client');
  const { Name, Action } = Wanted;
  const Key = Name.toLowerCase();
  if (InProgress.has(Key)) return Refuse(`${Name} is already being started or stopped`);

  InProgress.add(Key);
  const What = `${Action} of application ${JSON.stringify(Name)}`;
  Logger.log(`The server asked for a ${What}`);
  const Working = Context.Look(Name)
    .then((Item) =>
      Item === undefined
        ? Failed('The applications of this client cannot be read right now')
        : Carry(Name, Action, Item, Context)
    )
    .catch((Err: unknown) =>
      Failed(ErrorText(Err, 'It did not work, for a reason that is not known'))
    )
    .then(async ({ Error: Why, StillRunning }): Promise<ApplicationControlResult> => {
      InProgress.delete(Key);
      if (Why) Logger.warn(`The ${What} failed: ${Why}`);
      else Logger.success(`The ${What} is done`);
      await Promise.race([Context.ReportAgain().catch(() => {}), Wait(REPORT_WITHIN_MS)]);
      return { Success: !Why, Error: Why, ...(StillRunning ? { StillRunning } : {}) };
    });
  return AnswerWithin(ANSWER_WITHIN_MS, Working, () => {
    Logger.warn(`The ${What} is taking long`);
    return Refuse(TAKES_LONGER);
  });
}

export const _constants = {
  ANSWER_WITHIN_MS,
  REPORT_WITHIN_MS,
  CLOSE_WITHIN_MS,
  APPEAR_WITHIN_MS,
  END_WITHIN_MS,
  STAY_MS,
  LOOK_EVERY_MS,
};
