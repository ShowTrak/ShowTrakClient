// Windows services, read through the shared WMI PowerShell host with a compiled
// shim (./windows-shim). What the system hides from this account is read as
// administrator with sc.exe, which prints the same facts in the same order in
// every language of Windows, and is taken apart by that order and its numbers.
import type { ClientService, ServiceStartup, ServiceState } from '@showtrak/protocol';
import type { Result } from '../../types/client';
import { Hosts, ParseOutput, RunPowerShell, type PowerShellPrelude } from '../PowerShell';
import {
  ADMINISTRATOR_INTERVAL_MS,
  type RunAsAdministrator,
  type ServiceCollector,
  type ServiceReading,
} from './shared';
import { ControlWindowsService } from './windows-control';
import { WINDOWS_SERVICES_SHIM } from './windows-shim';

// It takes milliseconds. A deadline that passes ends a PowerShell the other
// monitors use too, which on a machine that is only busy makes things worse.
const QUERY_TIMEOUT_MS = 20000;
const SHIM_COMPILE_ALLOWANCE_MS = 15000;
const FALLBACK_TIMEOUT_MS = 20000;
/** How long a changed start type may go unnoticed. */
const CONFIG_SECONDS = 60;

const PRELUDE: PowerShellPrelude = {
  Key: 'ShowTrak.ServiceList',
  Script:
    "if (-not ('ShowTrak.ServiceList' -as [type])) { " +
    `Add-Type -ErrorAction Stop -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(WINDOWS_SERVICES_SHIM, 'utf8').toString('base64')}'))) }`,
  ExtraTimeoutMs: SHIM_COMPILE_ALLOWANCE_MS,
};

// Where the shim cannot be compiled (a policy, no compiler): Get-Service, in the
// same rows. No process, no exit code, and nothing about hidden services.
const GET_SERVICE =
  '$rows = @(Get-Service -ErrorAction Stop | ForEach-Object { ' +
  '$start = -1; try { $start = [int]$_.StartType } catch { }; ' +
  "(($_.Name, $_.DisplayName, [int]$_.ServiceType, [int]$_.Status, 0, 0, 0, $start, -1) -join [string][char]9) -replace '[\\r\\n]', ' ' }); " +
  "('services ' + $rows.Count); $rows; 'end'";

export const WINDOWS_SERVICES_QUERY =
  "& { if ('ShowTrak.ServiceList' -as [type]) " +
  `{ [ShowTrak.ServiceList]::Query(${CONFIG_SECONDS}) } else { ${GET_SERVICE} } }`;

const STATES: Record<number, ServiceState> = {
  1: 'stopped',
  2: 'starting',
  3: 'stopping',
  4: 'running',
  5: 'starting', // continue pending
  6: 'stopping', // pause pending
  7: 'paused',
};

/** ERROR_SERVICE_SPECIFIC_ERROR: the service's own exit code says what went wrong. */
const SPECIFIC_ERROR = 1066;
/** ERROR_SERVICE_NEVER_STARTED, since the machine did. Not an error. */
const NEVER_STARTED = 1077;

const TYPE_USER_INSTANCE = 0x80;
const TYPE_USER_TEMPLATE = 0x40;

/** What a service is doing, as both ways of reading it say it. */
interface Status {
  State: ServiceState;
  Pid: number | null;
  ExitCode: number | null;
}

function StatusOf(State: number, Pid: number, Win32: number, Specific: number): Status {
  const Named = STATES[State] ?? 'unknown';
  const Ended = Named === 'stopped' && Win32 !== NEVER_STARTED;
  const ExitCode = !Ended ? null : Win32 === SPECIFIC_ERROR ? Specific : Win32;
  return {
    State: ExitCode === null || ExitCode === 0 ? Named : 'failed',
    Pid: Pid > 0 ? Pid : null,
    ExitCode,
  };
}

function StartupOf(Start: number, Delayed: number): ServiceStartup | null {
  if (Start === 2) return Delayed === 1 ? 'delayed' : 'automatic';
  if (Start === 3) return 'manual';
  if (Start === 4) return 'disabled';
  return null;
}

/**
 * A per-user service is called after its template with the sign-in's number
 * behind it ("CDPUserSvc_1a2b3"), which is another one at every sign-in. It is
 * reported under the template's name, so that it stays the same service.
 */
function WithoutSignIn(Text: string): string {
  return Text.replace(/_[0-9a-f]+$/i, '');
}

/**
 * Parse the query's rows; throws unless all of them arrived. `Instances` is given
 * the full name of each per-user service, by the name it is reported under.
 */
export function ParseWindowsServices(
  Output: string,
  Instances = new Map<string, string>()
): ClientService[] {
  const Lines = Output.split(/\r?\n/);
  const First = Lines.findIndex((Line) => /^services \d+$/.test(Line));
  const Last = Lines.indexOf('end', First + 1);
  if (First === -1 || Last === -1 || Last - First - 1 !== Number(Lines[First]!.slice(9))) {
    throw new Error('Windows did not answer with a list of services');
  }
  const Found = new Map<string, ClientService>();
  for (const Line of Lines.slice(First + 1, Last)) {
    const Fields = Line.split('\t');
    if (Fields.length !== 9 || !Fields[0]) continue;
    const [Type, State, Pid, Win32, Specific, Start, Delayed] = Fields.slice(2).map(Number) as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const PerUser = (Type & TYPE_USER_INSTANCE) !== 0;
    if (!PerUser && (Type & TYPE_USER_TEMPLATE) !== 0) continue;
    const Name = PerUser ? WithoutSignIn(Fields[0]) : Fields[0];
    const DisplayName = PerUser ? WithoutSignIn(Fields[1]!) : Fields[1]!;
    const Service: ClientService = {
      Name,
      Scope: PerUser ? 'user' : 'system',
      DisplayName: DisplayName && DisplayName !== Name ? DisplayName : null,
      ...StatusOf(State, Pid, Win32, Specific),
      Startup: StartupOf(Start, Delayed),
      ...(State === 0 ? { NeedsAdministrator: true } : {}),
    };
    // Two people signed in have one each: the one that runs is the one to know of.
    const Key = `${Service.Scope}:${Name.toLowerCase()}`;
    const Other = Found.get(Key);
    if (!Other || (Other.State !== 'running' && Service.State === 'running')) {
      Found.set(Key, Service);
      if (PerUser) Instances.set(Name, Fields[0]);
    }
  }
  return [...Found.values()];
}

/**
 * `sc.exe queryex`, by service name in lower case. Each service is a block of
 * "label : value" lines in a fixed order; only the labels are translated.
 */
export function ParseScQuery(Output: string): Map<string, Status> {
  const Found = new Map<string, Status>();
  for (const Block of Output.split(/\r?\n\s*\r?\n/)) {
    const Values = Block.split(/\r?\n/)
      .map((Line) => /^[^:(]+:(.*)$/.exec(Line)?.[1]?.trim())
      .filter((Value) => Value !== undefined);
    const [Name, , Type, State, Win32, Specific, , , Pid] = Values;
    if (!Name || Values.length < 9) continue;
    const Numbers = [Type, State, Win32, Specific, Pid].map((Value) => parseInt(Value!, 10));
    if (Numbers.some((Value) => !Number.isFinite(Value))) continue;
    Found.set(Name.toLowerCase(), StatusOf(Numbers[1]!, Numbers[4]!, Numbers[2]!, Numbers[3]!));
  }
  return Found;
}

/**
 * How often to look at hidden services none of which starts by itself or is
 * doing anything. Windows 11 comes with one of those, and the helper, which is
 * let go after two idle minutes, is not kept running for that alone.
 */
const QUIET_INTERVAL_MS = 5 * 60 * 1000;

/** The hidden services as last read with administrator rights; null while they have not been. */
let AsAdministrator: Map<string, Status> | null = null;

/** The full names of the per-user services in the last read (see WithoutSignIn). */
let UserInstances = new Map<string, string>();

function Merge(Services: ClientService[]): ServiceReading {
  const Hidden = Services.some((Service) => Service.NeedsAdministrator);
  if (!Hidden) return { Services, Hidden, AdministratorEveryMs: null };
  const Read = AsAdministrator;
  if (!Read) return { Services, Hidden, AdministratorEveryMs: ADMINISTRATOR_INTERVAL_MS };
  let Quiet = true;
  const Merged = Services.map((Service) => {
    if (!Service.NeedsAdministrator) return Service;
    const { NeedsAdministrator: _Read, ...Rest } = Service;
    const Status = Read.get(Service.Name.toLowerCase());
    // Closed to administrators as well: unknown, and nothing they could do about it.
    if (!Status) return Rest;
    const StartsItself = Service.Startup === 'automatic' || Service.Startup === 'delayed';
    if (StartsItself || Status.State !== 'stopped') Quiet = false;
    return { ...Rest, ...Status };
  });
  return {
    Services: Merged,
    Hidden,
    AdministratorEveryMs: Quiet ? QUIET_INTERVAL_MS : ADMINISTRATOR_INTERVAL_MS,
  };
}

export const Collector: ServiceCollector = {
  Backend: 'windows',

  IsSupported: () => Promise.resolve(true),

  async Collect(): Promise<Result<ServiceReading>> {
    const Outcome = await RunPowerShell(Hosts.Wmi, WINDOWS_SERVICES_QUERY, {
      TimeoutMs: QUERY_TIMEOUT_MS,
      Native: { Op: 'services' },
      Prelude: PRELUDE,
      Fallback: `& { ${GET_SERVICE} }`,
      FallbackTimeoutMs: FALLBACK_TIMEOUT_MS,
    });
    if (Outcome[0]) return [new Error('Windows did not list its services'), null];
    const Instances = new Map<string, string>();
    const [Failed, Services] = ParseOutput(Outcome, (Output) =>
      ParseWindowsServices(Output, Instances)
    );
    if (Failed || !Services) return [Failed, null];
    UserInstances = Instances;
    return [null, Merge(Services)];
  },

  async ReadAsAdministrator(Run: RunAsAdministrator): Promise<unknown> {
    const Root = process.env.SystemRoot || 'C:\\Windows';
    const [Failed, Output] = await Run(`${Root}\\System32\\sc.exe`, [
      'queryex',
      'type=',
      'service',
      'state=',
      'all',
      'bufsize=',
      '262144', // the most it takes: room for over a thousand services
    ]);
    const Read = Output === null ? null : ParseScQuery(Output);
    AsAdministrator = Read && Read.size > 0 ? Read : null;
    if (AsAdministrator) return null;
    return Failed || new Error('sc.exe listed no services');
  },

  ForgetAdministrator(): void {
    AsAdministrator = null;
  },

  Control(Service, Action, Run): Promise<string | null> {
    const Name = Service.Scope === 'user' ? UserInstances.get(Service.Name) : Service.Name;
    if (!Name) return Promise.resolve('Nobody who has this service is signed in');
    return ControlWindowsService(Name, Service.Startup, Action, Run);
  },
};
