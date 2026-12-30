// The machine's background services: Windows services, systemd units, launchd
// jobs. The whole list on connect and every few minutes, what changed in between,
// and an empty change as a sign of life. Only ever started for a server that says
// it accepts them (see StartTelemetry). And starting and stopping one, when that
// server asks for it (./control).
import type {
  ClientService,
  CollectorStatus,
  ServiceControlResult,
  ServicesSnapshot,
} from '@showtrak/protocol';
import type { ShowTrakSocket } from '../../types/socket';
import { ErrorText } from '../AudioMonitor/shared';
import { Manager as BroadcastManager } from '../Broadcast';
import { CreateLogger } from '../Logger';
import { DiffByKey, IsEmptyDiff } from '../Utils';
import {
  AdministratorAccess,
  HelperIsReady,
  LookForHelper,
  RunThroughHelper,
} from './administrator';
import { ControlService } from './control';
import { Collector as Launchd } from './macos';
import { Collector as Systemd } from './linux';
import { ServiceKey, type ServiceCollector, type ServiceReading } from './shared';
import { Collector as Windows } from './windows';

const Logger = CreateLogger('ServiceMonitor');

const POLL_INTERVAL_MS = 5000;
// A read that takes long is repeated less often: the wait after it is this many
// times what it took, so a slow or busy machine is never kept busy by this.
const REST_FACTOR = 20;
const KEEPALIVE_INTERVAL_MS = 20000;
const FULL_RESYNC_INTERVAL_MS = 5 * 60 * 1000;
const MAX_REPORTED_SERVICES = 2000;

const COLLECTORS: Partial<Record<NodeJS.Platform, ServiceCollector>> = {
  win32: Windows,
  linux: Systemd,
  darwin: Launchd,
};

/** What the server was last told, and when. */
interface Reported {
  Items: ClientService[];
  /** The status and the administrator access, which change by themselves. */
  Signature: string;
  At: number;
  FullAt: number;
}

let activeSocket: ShowTrakSocket | null = null;
let timer: NodeJS.Timeout | null = null;
// Null until a connection has had its first list, and again after a failure: the
// next good read then goes out in full.
let reported: Reported | null = null;
// The last list any server was sent. After a short drop the server still shows it,
// buttons and all, while the first read of the new connection is under way.
let known: ClientService[] | null = null;
let failedAt = -Infinity;
let failure: string | null = null;
let administratorAt = -Infinity;
let administratorBusy = false;
let administratorFailure: string | null = null;
// Something was done to a service since the last read as administrator began.
let administratorStale = false;
// Every Start and Stop begins another session; what was still being read for the
// one before is thrown away.
let session = 0;
let listening = false;
/** The read that is under way, or the last one. */
let polling: Promise<void> = Promise.resolve();

/** Everything that counts as a change. Another process alone does not. */
export function ServiceSignature(Service: ClientService): string {
  return JSON.stringify([
    Service.Name,
    Service.DisplayName,
    Service.State,
    Service.Startup,
    Service.ExitCode,
    !!Service.BuiltIn,
    !!Service.NeedsAdministrator,
  ]);
}

/** In a fixed order, and within the limit: the system's own services go first. */
export function LimitServices(
  Services: ClientService[],
  Limit = MAX_REPORTED_SERVICES
): Pick<ServicesSnapshot, 'Items' | 'Truncated'> {
  const Rank = (Service: ClientService) => Number(!!Service.BuiltIn);
  const Items = Services.map((Service) => ({ Service, Key: ServiceKey(Service) }))
    .sort(
      (A, B) => Rank(A.Service) - Rank(B.Service) || (A.Key < B.Key ? -1 : Number(A.Key > B.Key))
    )
    .map(({ Service }) => Service);
  return { Items: Items.slice(0, Limit), Truncated: Items.length > Limit };
}

function Report(Socket: ShowTrakSocket, Backend: string, Reading: ServiceReading): void {
  const Now = Date.now();
  const Status: CollectorStatus = {
    State: 'ok',
    Message: null,
    Platform: process.platform,
    Backend,
  };
  const Administrator = AdministratorAccess(Reading);
  const { Items, Truncated } = LimitServices(Reading.Services);
  const Signature = `${Administrator} ${Truncated}`;
  failure = null;
  known = Items;

  if (!reported || Now - reported.FullAt >= FULL_RESYNC_INTERVAL_MS) {
    reported = { Items, Signature, At: Now, FullAt: Now };
    Socket.emit('Services', { SampledAt: Now, Status, Administrator, Items, Truncated });
    return;
  }
  const Difference = DiffByKey(reported.Items, Items, ServiceKey, ServiceSignature);
  if (
    IsEmptyDiff(Difference) &&
    Signature === reported.Signature &&
    Now - reported.At < KEEPALIVE_INTERVAL_MS
  ) {
    return;
  }
  const Gone = new Set(Difference.Removed);
  const Removed = reported.Items.filter((Service) => Gone.has(ServiceKey(Service)));
  reported = { ...reported, Items, Signature, At: Now };
  Socket.emit('ServiceDelta', {
    SampledAt: Now,
    Status,
    Administrator,
    Changed: [...Difference.Added, ...Difference.Changed],
    Removed: Removed.map(({ Name, Scope }) => ({ Name, Scope })),
  });
}

/** Nothing was read: said, with an empty list the server does not take for one. */
function ReportFailure(
  Socket: ShowTrakSocket,
  State: 'error' | 'unsupported',
  Message: string
): void {
  const Now = Date.now();
  if (failure !== Message && State === 'error') Logger.warn(`Reading failed: ${Message}`);
  if (failure === Message && Now - failedAt < KEEPALIVE_INTERVAL_MS) return;
  failure = Message;
  failedAt = Now;
  reported = null;
  Socket.emit('Services', {
    SampledAt: Now,
    Status: { State, Message, Platform: process.platform, Backend: null },
    Administrator: 'not-needed',
    Items: [],
    Truncated: false,
  });
}

/** In the background: starting the helper can take seconds. The next poll has the answer. */
function ReadAsAdministrator(Collector: ServiceCollector, EveryMs: number): void {
  if (administratorBusy || Date.now() - administratorAt < EveryMs) return;
  administratorBusy = true;
  const Awaited = administratorStale;
  administratorStale = false;
  void Collector.ReadAsAdministrator(RunThroughHelper)
    .catch((Err: unknown) => Err)
    .then((Failed) => {
      const Why = Failed ? ErrorText(Failed, 'unknown error') : null;
      if (Why && Why !== administratorFailure) {
        Logger.warn(`Reading services as administrator failed: ${Why}`);
      }
      administratorFailure = Why;
      administratorAt = administratorStale ? -Infinity : Date.now();
      administratorBusy = false;
      if (Awaited || administratorStale) void ReadNow();
    });
}

async function Sample(Collector: ServiceCollector | undefined): Promise<void> {
  const Session = session;
  const Wanted = (): ShowTrakSocket | null =>
    Session === session && activeSocket?.connected ? activeSocket : null;

  if (!Collector || !(await Collector.IsSupported())) {
    const Socket = Wanted();
    if (Socket) {
      const Reason =
        process.platform === 'linux'
          ? 'This machine does not use systemd'
          : `Services cannot be read on ${process.platform}`;
      ReportFailure(Socket, 'unsupported', Reason);
    }
    return;
  }
  const Ready = HelperIsReady();
  if (!Ready) Collector.ForgetAdministrator();
  const [Failed, Reading] = await Collector.Collect();
  const Socket = Wanted();
  if (!Socket) return;
  if (!Reading) {
    ReportFailure(Socket, 'error', ErrorText(Failed, 'Services could not be read'));
    return;
  }
  Report(Socket, Collector.Backend, Reading);
  if (AdministratorAccess(Reading) === 'not-installed') LookForHelper();
  if (Reading.AdministratorEveryMs !== null && Ready) {
    ReadAsAdministrator(Collector, Reading.AdministratorEveryMs);
  }
}

/** Read, and again after a rest, for as long as this session lasts. */
function Poll(First = false): Promise<void> {
  polling = ReadAndRest(First);
  return polling;
}

/** Without waiting for the next turn: after the read under way, which may be of before. */
function ReadNow(): Promise<void> {
  const Session = session;
  polling = polling.then(() => {
    if (Session !== session || !activeSocket) return;
    if (timer) clearTimeout(timer);
    return ReadAndRest();
  });
  return polling;
}

async function ReadAndRest(First = false): Promise<void> {
  const Session = session;
  const Began = Date.now();
  try {
    await Sample(COLLECTORS[process.platform]);
  } catch (Err) {
    Logger.warn(`Sample threw: ${ErrorText(Err, 'unknown error')}`);
  }
  if (Session !== session) return;
  // The first read starts PowerShell and compiles the shim: no measure of the next.
  const Took = First ? 0 : Date.now() - Began;
  const Rest = Math.min(KEEPALIVE_INTERVAL_MS, Math.max(POLL_INTERVAL_MS, Took * REST_FACTOR));
  timer = setTimeout(() => void Poll(), Rest);
  if (typeof timer.unref === 'function') timer.unref();
}

function BeginSession(Socket: ShowTrakSocket | null): void {
  if (timer) clearTimeout(timer);
  timer = null;
  session += 1;
  activeSocket = Socket;
  reported = null;
  failure = null;
  // What was read as administrator may be hours old by the next connection.
  COLLECTORS[process.platform]?.ForgetAdministrator();
  administratorAt = -Infinity;
  administratorStale = false;
}

/** Something was done to a service: report it whatever it is doing now, and at once. */
function ReportAgain(Service: ClientService): Promise<void> {
  const Key = ServiceKey(Service);
  if (reported) {
    // Restarted, it looks as it did before, and is another process.
    reported.Items = reported.Items.map((Item) =>
      ServiceKey(Item) === Key ? { ...Item, State: 'unknown' } : Item
    );
  }
  administratorStale = true;
  administratorAt = -Infinity;
  return ReadNow();
}

export const Manager = {
  /** Begin reporting on a freshly connected socket. Resolves after the first report. */
  Start(Socket: ShowTrakSocket): Promise<void> {
    if (!listening) {
      listening = true;
      // The helper was installed, removed or starts again: the next poll, seconds
      // away, reads what it can now without waiting its turn.
      BroadcastManager.on('ElevationChanged', () => {
        administratorAt = -Infinity;
      });
    }
    BeginSession(Socket);
    return Poll(true);
  },

  /**
   * Start, stop or restart a service because the server asked for it. Answers in
   * every case, within a minute, usually after the new state has been reported.
   */
  Control(Request: unknown, Encrypted: boolean): Promise<ServiceControlResult> {
    return ControlService(Request, {
      Collector: COLLECTORS[process.platform],
      Services: known,
      Encrypted,
      ReportAgain,
    });
  },

  /** Stop reporting (the connection dropped, or the client is shutting down). */
  Stop(): void {
    BeginSession(null);
  },
};

export const _constants = {
  POLL_INTERVAL_MS,
  REST_FACTOR,
  KEEPALIVE_INTERVAL_MS,
  FULL_RESYNC_INTERVAL_MS,
  MAX_REPORTED_SERVICES,
};
