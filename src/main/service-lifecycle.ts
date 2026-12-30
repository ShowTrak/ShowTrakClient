// Service boot and restart.
//
// `Main()` is the client's entry decision: adopted profile -> connect to the
// stored endpoint; unadopted -> advertise for adoption, preferring a manually
// configured endpoint over mDNS. `restartService()` tears the socket layer down
// and re-runs that decision, and is the single recovery lever every other module
// pulls (IPC handlers after a profile change, the broadcast bridge on an external
// reinitialize, and the recovery state machine when a candidate does not work
// out).
//
// Nothing here calls into recovery.ts, which is what keeps the dependency
// one-way: recovery.ts imports restartService, not the reverse.

import { CreateLogger } from '../Modules/Logger';
import { Manager as AdoptionClientManager } from '../Modules/AdoptionClient';
import { Manager as BonjourManager } from '../Modules/Bonjour';
import { Manager as Files } from '../Modules/Files';
import { Manager as FileTransfer } from '../Modules/FileTransfer';
import { Manager as MainClientManager } from '../Modules/MainClient';
import { Manager as ProfileManager } from '../Modules/ProfileManager';
import { discoverSingleServer, type ServerCandidate } from './discovery';
import { sendRecoveryStatus } from './recovery-status';

const Logger = CreateLogger('ServiceLifecycle');

type Profile = Awaited<ReturnType<typeof ProfileManager.GetProfile>>;

// Unadopted discovery retry. One 12s mDNS search is not enough for an
// unattended client: if the server is booting, on the far side of a flapping
// switch, or simply started after this machine, the client used to give up for
// good. It now searches again on a backoff until something is found or the
// service is restarted/stopped.
//
// This is deliberately separate from recovery.ts's retry: that one recovers an
// ADOPTED client against a known server identity and is driven by
// ServerConnectFailed, and importing it here would also break the one-way
// dependency described above.
const DISCOVERY_RETRY_BASE_MS = 5000;
const DISCOVERY_RETRY_MAX_MS = 30000;

let discoveryRetryTimer: NodeJS.Timeout | null = null;
let discoveryRetryAttempts = 0;

// Where this client last waited for adoption. When a new search finds nothing it
// goes on trying there: that server may only be switched off, or be heard badly.
let lastFoundServer: ServerCandidate | null = null;

// Bumped by every restart, stop and boot. A discovery still in flight from an
// older boot compares its captured value against this when it returns, so it
// cannot start an adoption or schedule a retry on behalf of a service that has
// since moved on.
let bootGeneration = 0;

// Set once the app is quitting; nothing may boot or retry after that.
let serviceStopped = false;

// Guards against overlapping restarts. Also read by recovery.ts, which must not
// schedule a retry into the middle of one.
let isReinitializing = false;

function isServiceReinitializing(): boolean {
  return isReinitializing;
}

function cancelDiscoveryRetry(): void {
  if (discoveryRetryTimer) {
    clearTimeout(discoveryRetryTimer);
    discoveryRetryTimer = null;
  }
}

// Invalidate any boot in progress: its pending retry is cancelled and any
// discovery it is still waiting on will be ignored when it returns.
function invalidateBoot(): number {
  cancelDiscoveryRetry();
  bootGeneration += 1;
  return bootGeneration;
}

function scheduleDiscoveryRetry(Generation: number): void {
  if (serviceStopped || Generation !== bootGeneration) return;
  cancelDiscoveryRetry();
  discoveryRetryAttempts += 1;
  const Delay = Math.min(
    DISCOVERY_RETRY_MAX_MS,
    DISCOVERY_RETRY_BASE_MS * Math.pow(2, discoveryRetryAttempts - 1)
  );
  sendRecoveryStatus({
    State: 'Discovering',
    Message: `No ShowTrak Server found. Retrying in ${Math.ceil(Delay / 1000)}s…`,
  });
  Logger.log(`No server discovered; retry ${discoveryRetryAttempts} in ${Delay}ms`);
  discoveryRetryTimer = setTimeout(() => {
    discoveryRetryTimer = null;
    if (serviceStopped || Generation !== bootGeneration || isReinitializing) return;
    // Re-run the whole boot decision rather than just the search, so a profile
    // that changed in the meantime (adopted, or given a manual endpoint) is
    // honoured.
    Main().catch((Err) => {
      Logger.error('Discovery retry failed', Err);
    });
  }, Delay);
  // Never hold the process open just to search again.
  if (typeof discoveryRetryTimer.unref === 'function') discoveryRetryTimer.unref();
}

// The server this client waits at for adoption has stopped answering: it may have
// another address by now, or be another server altogether, so search again.
async function searchAgain(Generation: number): Promise<void> {
  if (serviceStopped || Generation !== bootGeneration || isReinitializing) return;
  Logger.warn('The server found for adoption does not answer; searching again');
  const Now = invalidateBoot();
  await AdoptionClientManager.Terminate();
  if (Now === bootGeneration) await Main();
}

// A restart that waits (see restartServiceAfter). At most one is pending.
let delayedRestartTimer: NodeJS.Timeout | null = null;

function cancelDelayedRestart(): void {
  if (delayedRestartTimer) {
    clearTimeout(delayedRestartTimer);
    delayedRestartTimer = null;
  }
}

// Restart after `DelayMs`. One already pending is kept rather than replaced, so
// repeated triggers cannot keep pushing a restart back forever; any restart for
// another reason, or stopping the service, cancels it, since that restart has
// already done its job.
function restartServiceAfter(reason: string, DelayMs: number): void {
  if (serviceStopped || delayedRestartTimer) return;
  delayedRestartTimer = setTimeout(
    () => {
      delayedRestartTimer = null;
      restartService(reason).catch((Err) =>
        Logger.error(`Delayed restart failed (${reason})`, Err)
      );
    },
    Math.max(0, DelayMs)
  );
  if (typeof delayedRestartTimer.unref === 'function') delayedRestartTimer.unref();
}

// Stop the service for good: called on app quit. Cancels any pending discovery
// retry and makes sure no in-flight boot or later restart starts anything new.
function stopService(): void {
  serviceStopped = true;
  cancelDelayedRestart();
  invalidateBoot();
  discoveryRetryAttempts = 0;
}

async function restartService(reason: string): Promise<void> {
  if (serviceStopped) {
    Logger.warn(`restartService ignored after the service was stopped (${reason})`);
    return;
  }
  if (isReinitializing) {
    Logger.warn(`restartService ignored while already running (${reason})`);
    return;
  }
  isReinitializing = true;
  cancelDelayedRestart();
  // A restart is a fresh start: drop any pending discovery retry and its
  // backoff, and disown a discovery the previous boot is still waiting on.
  invalidateBoot();
  discoveryRetryAttempts = 0;
  lastFoundServer = null;
  try {
    try {
      await BonjourManager.Stop();
    } catch (Err) {
      Logger.debug('Bonjour stop failed during restart', String(Err));
    }
    await AdoptionClientManager.Terminate();
    await MainClientManager.Terminate();
    const Search = await begin();
    // Not waited for: with no server in reach it takes its time, and whoever asked for
    // this (a factory reset, an address by hand) is done. Another restart disowns it.
    Search?.().catch((Err) => Logger.error('Searching for a server failed', Err));
  } finally {
    isReinitializing = false;
  }
}

// For the start of the app, beside Main(): a start does not wait for a firmware
// that is slow to say which machine this is. When it says so later, and this
// turns out to be a copy of another machine's disk, the service is started again
// under this machine's own UUID.
async function settleIdentity(): Promise<void> {
  try {
    if (!(await ProfileManager.SettleIdentity())) return;
    Logger.warn('This machine has another identity than it started with; restarting the service');
    await restartService('identity-settled');
  } catch (Err) {
    Logger.error('Could not settle the identity of this machine', Err);
  }
}

async function BootWithStoredSettings(): Promise<void> {
  const Profile = await ProfileManager.GetProfile();
  // Main() only reaches here once it has verified Adopted + Server.IP + Port,
  // so this is a restatement of that precondition rather than a new code path.
  const Server = Profile.Server;
  if (!Server || !Server.IP || !Server.Port) {
    Logger.error('BootWithStoredSettings called without a stored server endpoint; ignoring.');
    return;
  }
  sendRecoveryStatus({
    State: 'ConnectingPrimary',
    Message: `Connecting to saved server ${Server.IP}:${Server.Port}…`,
  });
  Logger.log(`Attempting connection to ${Server.IP}:${Server.Port}`);
  await MainClientManager.Init(Profile.UUID, Server.IP, Server.Port);
}

async function Main(): Promise<void> {
  const Search = await begin();
  await Search?.();
}

/** Connect to the server this client knows. Without one, answers the search for it. */
async function begin(): Promise<(() => Promise<void>) | undefined> {
  if (serviceStopped) return;
  const Generation = invalidateBoot();
  const Profile = await ProfileManager.GetProfile();
  if (Generation !== bootGeneration) return;
  if (Profile.Adopted && Profile.Server && Profile.Server.IP && Profile.Server.Port) {
    Logger.log('Profile loaded [Adopted]');
    await BootWithStoredSettings();
  } else {
    Logger.log('Profile loaded [Unadopted]');
    // They outlive a connection, but not the server they were with.
    FileTransfer.CloseAll('This machine has no server any more');
    Files.Close();

    // Prefer an operator-defined endpoint so adoption works across VLANs where
    // mDNS/Bonjour multicast cannot reach the server.
    const ManualServer = Profile.ManualServer || null;
    if (ManualServer && ManualServer.Host && ManualServer.Port) {
      sendRecoveryStatus({
        State: 'ConnectingPrimary',
        Message: `Connecting to configured server ${ManualServer.Host}:${ManualServer.Port} for adoption…`,
      });
      await AdoptionClientManager.Init(Profile.UUID, ManualServer.Host, ManualServer.Port, {
        ServerIdentity: null,
      });
      return;
    }

    sendRecoveryStatus({
      State: 'Discovering',
      Message: 'Searching for ShowTrak Server for adoption…',
    });

    return () => searchForServer(Generation, Profile);
  }
}

/** Look for a server on the network, and wait at the one that is found for adoption. */
async function searchForServer(Generation: number, Profile: Profile): Promise<void> {
  // A client that belonged to a server before goes back to that one if it can.
  const Candidate = await discoverSingleServer(12000, {
    PreferredServerIdentity: Profile.ServerIdentityLock,
  });
  // The service was restarted or stopped while we searched; whatever replaced
  // this boot owns what happens next.
  if (Generation !== bootGeneration) return;
  const Found = Candidate && Candidate.IP && Candidate.Port ? Candidate : null;
  if (Found) lastFoundServer = Found;
  if (!lastFoundServer) {
    scheduleDiscoveryRetry(Generation);
    return;
  }

  discoveryRetryAttempts = 0;
  // Straight after a search that found nothing, the next one can wait a little.
  const NotBefore = Found ? 0 : Date.now() + DISCOVERY_RETRY_MAX_MS;
  await AdoptionClientManager.Init(Profile.UUID, lastFoundServer.IP, lastFoundServer.Port, {
    ServerIdentity: lastFoundServer.ServerIdentity || null,
    OnUnreachable: () => {
      if (Date.now() < NotBefore) return;
      searchAgain(Generation).catch((Err) => Logger.error('Searching again failed', Err));
    },
  });
}

export {
  BootWithStoredSettings,
  DISCOVERY_RETRY_BASE_MS,
  DISCOVERY_RETRY_MAX_MS,
  Main,
  isServiceReinitializing,
  restartService,
  restartServiceAfter,
  settleIdentity,
  stopService,
};
