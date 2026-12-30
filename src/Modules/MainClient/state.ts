// MainClient's module-level state, in one place. There is one connection to the
// server per process, and the files it is split into (see ./index) share what
// it keeps between events; everything else in them is stateless. Also the
// per-connection context those files are handed.
import type { ClientDisplay, LaunchScriptFailedPayload } from '@showtrak/protocol';
import type { ServerTrustState } from '@showtrak/protocol/client';
import type { ShowTrakSocket } from '../../types/socket';
import { CreateLogger } from '../Logger';
import type { Transport } from './transport';

const Logger = CreateLogger('MainClient');

class MainClientState {
  Socket: ShowTrakSocket | null = null;
  // The connection, when it is the encrypted one: what `IsEncrypted` goes by.
  SecureSocket: ShowTrakSocket | null = null;
  heartbeatInterval: NodeJS.Timeout | null = null;
  sysInfoInterval: NodeJS.Timeout | null = null;
  deviceListInterval: NodeJS.Timeout | null = null;
  displayListInterval: NodeJS.Timeout | null = null;
  usbListenersRegistered = false;
  usbTopologyTimer: NodeJS.Timeout | null = null;
  displayListenersRegistered = false;
  lastDisplaySignature: string | null = null;
  // Last display list actually reported, and so the baseline the next delta is
  // computed against. Cleared on disconnect along with the signature.
  lastDisplayList: ClientDisplay[] = [];
  consecutiveConnectErrors = 0;
  connectFailureReported = false;

  // --- Transport (TLS or plain HTTP; see ./transport for the rules) -------------
  // Failures on the current transport while the server was reachable. Separate
  // from consecutiveConnectErrors, which counts every failure and drives recovery.
  transportFailures = 0;
  // After a switch to TLS did not work out, when the next one may be tried.
  upgradeBackoffMs = 0;
  upgradeNotBefore = 0;
  upgradeRetryTimer: NodeJS.Timeout | null = null;
  // The connection a switch to TLS is under way for.
  upgradeInFlight: Connection | null = null;
  // Work that must not be cut off by swapping the connection underneath it: a
  // script run, a deployment, the run-on-launch sequence. Each answers the server
  // on the socket it started on.
  busyWork = 0;
  /** Releases of holds that wait for an answer on the connection (HoldBusyForAnswer). */
  readonly awaitedAnswers = new Set<() => void>();

  // Run-on-launch fires at most once per client process, on the first successful
  // connection. This module-level flag survives reconnects/service restarts (the
  // module instance is cached for the process lifetime), so it never re-runs.
  launchSequenceStarted = false;
  // Gives up on the server's answers to the launch sequence, so that the next
  // connection starts it over. Set while there are answers to come.
  abandonLaunchSequence: (() => void) | null = null;
  // Why the run-on-launch script could not be started, until the server has been
  // told (see ReportLaunchFailure). A reason to refuse it is having no connection.
  unreportedLaunchFailure: LaunchScriptFailedPayload | null = null;

  // Tells the connected server what Live Terminal this machine offers. Set by the
  // live connection once the server has said it has the feature, and cleared when
  // that connection drops.
  reportTerminalAvailability: (() => void) | null = null;
  // The same for running things as administrator (see ../Elevation).
  reportElevationAvailability: (() => void) | null = null;
  // The same for this machine's screen (see ../RemoteDesktop).
  reportRemoteDesktopAvailability: (() => void) | null = null;
  // The same for moving files (see ../FileTransfer).
  reportFileTransferAvailability: (() => void) | null = null;
  // Fetches the scripts again over the connection in use (see ConnectVia). Null
  // while there is none.
  resyncScripts: (() => Promise<void>) | null = null;
}

export const State = new MainClientState();

/**
 * One connection to the server, as its handlers see it: built once by
 * ConnectVia, and everything in it belongs to that one socket.
 */
export interface Connection {
  readonly IP: string;
  readonly Port: number;
  /** The socket the handlers are bound to (see ConnectVia for why it is captured). */
  readonly Socket: ShowTrakSocket;
  /** The pinned server, on an encrypted connection; null on a plain one. */
  readonly Trust: ServerTrustState | null;
  readonly Secure: boolean;
  readonly Current: Transport;
  readonly ExpectedServerIdentity: string;
  /** False once a later ConnectVia has replaced this connection. */
  readonly IsCurrent: () => boolean;
  /** Open the connection again on the other transport (Manager.ConnectVia). */
  readonly Reconnect: (Next: Transport) => Promise<void>;
}

/**
 * Hold as busy while the server's answer is waited for on this connection. The
 * answer never comes once the connection is gone, and a change of transport would
 * wait out the whole of MaxMs for it: AbandonAnswers lets go. `Answered` is for
 * when it is here, as what is done with it is work to finish, connected or not.
 */
export function HoldBusyForAnswer(MaxMs: number): { Release: () => void; Answered: () => void } {
  const Release = HoldBusy(MaxMs);
  State.awaitedAnswers.add(Release);
  const Answered = () => void State.awaitedAnswers.delete(Release);
  return {
    Answered,
    Release: () => {
      Answered();
      Release();
    },
  };
}

/** The connection is gone, and with it every answer still waited for. */
export function AbandonAnswers(): void {
  for (const Release of State.awaitedAnswers) Release();
  State.awaitedAnswers.clear();
}

/** Mark work in progress. Returns the (idempotent) release; MaxMs releases it regardless. */
export function HoldBusy(MaxMs = 0): () => void {
  State.busyWork += 1;
  let Released = false;
  let Timer: NodeJS.Timeout | null = null;
  const Release = () => {
    if (Released) return;
    Released = true;
    if (Timer) clearTimeout(Timer);
    State.busyWork = Math.max(0, State.busyWork - 1);
  };
  if (MaxMs > 0) {
    Timer = setTimeout(Release, MaxMs);
    if (typeof Timer.unref === 'function') Timer.unref();
  }
  return Release;
}

/**
 * Run one step of a teardown. A step that throws is logged, and never stops the
 * steps after it.
 */
export function Quietly(Step: () => unknown, Failure: string): void {
  try {
    Step();
  } catch (_error) {
    Logger.warn(Failure);
  }
}
