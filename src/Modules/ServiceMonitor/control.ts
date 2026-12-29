// Starting, stopping and restarting a service because the server asked for it.
//
// The server names a service and nothing else: only one this client has just
// reported, by the name it was reported under, and never as part of a command's
// text. What needs administrator rights gets them under the same rule as a script
// that runs as administrator (see Elevation's Availability), and nobody at this
// machine is asked anything.
import type {
  ClientService,
  ServiceControlRequest,
  ServiceControlResult,
} from '@showtrak/protocol';
import { ErrorText } from '../AudioMonitor/shared';
import { Manager as Elevation } from '../Elevation';
import { CreateLogger } from '../Logger';
import { Wait } from '../Utils';
import { RunHere, RunOnceThroughHelper } from './administrator';
import { ServiceKey, type RunAction, type ServiceCollector } from './shared';

const Logger = CreateLogger('ServiceMonitor');

/** The server gives up on an answer after 75 seconds. */
const ANSWER_WITHIN_MS = 60 * 1000;
/** How long the answer waits for the new state to have been reported first. */
const REPORT_WITHIN_MS = 5 * 1000;

/** The services something is being done to, by key. */
const InProgress = new Set<string>();

function ParseRequest(Request: unknown): ServiceControlRequest | null {
  if (!Request || typeof Request !== 'object') return null;
  const { Name, Scope, Action } = Request as Record<string, unknown>;
  if (typeof Name !== 'string' || !Name) return null;
  if (Scope !== 'system' && Scope !== 'user') return null;
  if (Action !== 'start' && Action !== 'stop' && Action !== 'restart') return null;
  return { Name, Scope, Action };
}

/** How the service's commands are to be run, or why they cannot be. */
function RightsFor(Service: ClientService, Encrypted: boolean): RunAction | string {
  // The account's own, everywhere but on Windows, where they belong to the system.
  if (Service.Scope === 'user' && process.platform !== 'win32') return RunHere;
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

export interface ControlContext {
  Collector: ServiceCollector | undefined;
  /** The services in the last report; null while there is none. */
  Services: ClientService[] | null;
  Encrypted: boolean;
  /** Read again and report, now that something was done to this service. */
  ReportAgain(Service: ClientService): Promise<void>;
}

export async function ControlService(
  Request: unknown,
  { Collector, Services, Encrypted, ReportAgain }: ControlContext
): Promise<ServiceControlResult> {
  const Refuse = (Why: string): ServiceControlResult => ({ Success: false, Error: Why });
  const Wanted = ParseRequest(Request);
  if (!Wanted) return Refuse('Invalid service request');
  if (!Collector || !Services) return Refuse('The services of this client are not known right now');
  const { Action } = Wanted;
  const Key = ServiceKey(Wanted);
  const Service = Services.find((Known) => ServiceKey(Known) === Key);
  if (!Service) return Refuse('That service is no longer on this client');
  if (Service.BuiltIn) return Refuse('The services of macOS itself cannot be started or stopped');
  if (Service.Startup === 'disabled' && Action !== 'stop') {
    return Refuse(`It is disabled on this client, so it cannot be ${Action}ed`);
  }
  if (InProgress.has(Key)) return Refuse('This service is already being started or stopped');
  const Run = RightsFor(Service, Encrypted);
  if (typeof Run === 'string') return Refuse(Run);

  const What = `${Action} of service "${Service.Name}"`;
  Logger.log(`The server asked for a ${What}`);
  InProgress.add(Key);
  const Working = Collector.Control(Service, Action, Run)
    .catch((Err: unknown) => ErrorText(Err, 'It did not work, for a reason that is not known'))
    .then(async (Failure) => {
      InProgress.delete(Key);
      if (Failure) Logger.warn(`The ${What} failed: ${Failure}`);
      else Logger.success(`The ${What} is done`);
      const Reported = ReportAgain(Service).catch(() => {});
      await Promise.race([Reported, Wait(REPORT_WITHIN_MS)]);
      return Failure ? Refuse(Failure) : { Success: true, Error: null };
    });
  // Never cut short: a restart that is ended half way is a stop.
  let Timer: NodeJS.Timeout | undefined;
  const TooLong = new Promise<ServiceControlResult>((Resolve) => {
    Timer = setTimeout(() => {
      Logger.warn(`The ${What} is taking long`);
      Resolve(
        Refuse('This is taking longer than usual. It carries on, and its state here keeps updating')
      );
    }, ANSWER_WITHIN_MS);
  });
  return Promise.race([Working, TooLong]).finally(() => clearTimeout(Timer));
}

export const _constants = { ANSWER_WITHIN_MS, REPORT_WITHIN_MS };
