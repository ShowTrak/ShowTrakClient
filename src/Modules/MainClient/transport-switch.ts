// Carrying out ./transport's decisions on a live connection: pinning and
// switching to TLS when the server offers it, stepping back down to plain HTTP
// when the pinned server switches encryption off, and leaving a transport that
// keeps failing. A switch first waits for work in progress on the old socket.
import type { SecureTransportOffer } from '@showtrak/protocol';
import type { ShowTrakSocket } from '../../types/socket';
import { CreateLogger } from '../Logger';
import { Manager as ServerTrust } from '../ServerTrust';
import {
  DecideOnOffer,
  IsUnreachableError,
  NextUpgradeBackoffMs,
  TRANSPORT_SWITCH_AFTER_FAILURES,
  TransportAfterFailures,
  type Transport,
} from './transport';
import { Wait } from '../Utils';
import { State, type Connection } from './state';

const Logger = CreateLogger('MainClient');

export function clearUpgradeRetry(): void {
  if (State.upgradeRetryTimer) {
    clearTimeout(State.upgradeRetryTimer);
    State.upgradeRetryTimer = null;
  }
}

function noteUpgradeFailure(): void {
  State.upgradeBackoffMs = NextUpgradeBackoffMs(State.upgradeBackoffMs);
  State.upgradeNotBefore = performance.now() + State.upgradeBackoffMs;
}

// Replace this connection with one on the other transport.
function SwitchTransport(Ctx: Connection, Next: Transport, Why: string): void {
  if (!Ctx.IsCurrent()) return;
  Logger.log(`Reconnecting over ${Next === 'secure' ? 'TLS' : 'plain HTTP'}: ${Why}`);
  State.transportFailures = 0;
  Ctx.Reconnect(Next).catch((Err) => Logger.error('Failed to change transport', Err));
}

// Wait for anything that answers the server on this socket to finish, so a
// script result or the launch sequence is not lost in the changeover.
// False if the connection was replaced in the meantime.
async function WaitUntilIdle(Ctx: Connection): Promise<boolean> {
  while (State.busyWork > 0) {
    await Wait(1000);
    if (!Ctx.IsCurrent()) return false;
  }
  return Ctx.IsCurrent();
}

// Tell the server the gap that follows is a changeover, not an outage, and
// give the message a moment to be acknowledged before the socket closes.
function AnnounceHandoff(ActiveSocket: ShowTrakSocket): Promise<void> {
  return new Promise((resolve) => {
    if (!ActiveSocket.connected) return resolve();
    const Timer = setTimeout(resolve, 1000);
    ActiveSocket.emit('SecureHandoff', () => {
      clearTimeout(Timer);
      resolve();
    });
  });
}

// Pin what the server offered (if it is not pinned already), check that it
// really answers TLS with it, and only then give up this connection.
async function TryUpgrade(Ctx: Connection, Offer: SecureTransportOffer): Promise<void> {
  if (!Ctx.IsCurrent()) return;
  // One at a time, but one for a connection since replaced does not count: this
  // connection's offer is made once, and would be lost to it.
  if (State.upgradeInFlight === Ctx) return;
  const WaitMs = State.upgradeNotBefore - performance.now();
  if (WaitMs > 0) {
    clearUpgradeRetry();
    State.upgradeRetryTimer = setTimeout(() => {
      State.upgradeRetryTimer = null;
      TryUpgrade(Ctx, Offer).catch(() => {});
    }, WaitMs);
    if (typeof State.upgradeRetryTimer.unref === 'function') State.upgradeRetryTimer.unref();
    return;
  }
  State.upgradeInFlight = Ctx;
  try {
    const Candidate = ServerTrust.Prepare(Offer, { ServerIdentity: Ctx.ExpectedServerIdentity });
    if (!Candidate) return;
    const Answers = await ServerTrust.Probe(Ctx.IP, Ctx.Port, Candidate);
    if (!Ctx.IsCurrent()) return;
    if (!Answers) {
      noteUpgradeFailure();
      Logger.warn(
        `The server offered an encrypted connection but did not answer one; staying on plain HTTP and retrying in ${Math.round(State.upgradeBackoffMs / 1000)}s`
      );
      State.upgradeInFlight = null;
      TryUpgrade(Ctx, Offer).catch(() => {});
      return;
    }
    try {
      ServerTrust.Save(Candidate);
    } catch (Err) {
      noteUpgradeFailure();
      Logger.warn(
        `The server's certificate could not be saved; staying on plain HTTP and retrying in ${Math.round(State.upgradeBackoffMs / 1000)}s`,
        Err
      );
      State.upgradeInFlight = null;
      TryUpgrade(Ctx, Offer).catch(() => {});
      return;
    }
    if (!(await WaitUntilIdle(Ctx))) return;
    await AnnounceHandoff(Ctx.Socket);
    SwitchTransport(Ctx, 'secure', 'the server offered an encrypted connection');
  } finally {
    if (State.upgradeInFlight === Ctx) State.upgradeInFlight = null;
  }
}

// An encryption offer from the server: the capability reply's `Secure`, or
// a `SecurePolicy` push when the operator changes the setting.
export function HandleSecureOffer(
  Ctx: Connection,
  Offer: SecureTransportOffer | null | undefined
): void {
  if (!Ctx.IsCurrent()) return;
  const Action = DecideOnOffer(Ctx.Current, ServerTrust.Get(), Offer);
  switch (Action.Kind) {
    case 'none':
      return;
    case 'refuse':
      Logger.warn(`Ignoring an encryption offer: ${Action.Reason}`);
      return;
    case 'policy':
      ServerTrust.SetRequired(Action.Required);
      return;
    case 'repin':
      // Takes effect from the next connection; this one is already verified.
      ServerTrust.Pin(Offer, { KeepKey: true });
      ServerTrust.SetRequired(Action.Required);
      return;
    case 'step-down':
      ServerTrust.Suspend();
      WaitUntilIdle(Ctx)
        .then(async (Idle) => {
          if (!Idle) return;
          await AnnounceHandoff(Ctx.Socket);
          SwitchTransport(Ctx, 'plain', 'the server switched client encryption off');
        })
        .catch(() => {});
      return;
    case 'upgrade':
      // `Offer` is non-null here: DecideOnOffer only upgrades on a certificate.
      if (Offer) TryUpgrade(Ctx, Offer).catch((Err) => Logger.warn('Upgrade to TLS failed', Err));
      return;
  }
}

/** A failed attempt to connect, as it bears on the transport (see connect_error). */
export function NoteTransportFailure(Ctx: Connection, Err: unknown): void {
  const { IP, Port, Current } = Ctx;
  // A server that is not there says nothing about which transport to use.
  if (!Ctx.IsCurrent() || IsUnreachableError(Err)) return;
  State.transportFailures += 1;
  const Next = TransportAfterFailures(Current, ServerTrust.Get(), State.transportFailures);
  if (Next === Current) {
    // Said once per connection, when it has failed often enough to mean
    // something: this is what a replaced server machine looks like from
    // here, and the log is where whoever comes to look will read it.
    if (Current === 'secure' && State.transportFailures === TRANSPORT_SWITCH_AFTER_FAILURES) {
      Logger.warn(
        `Something answers at ${IP}:${Port}, but not with the certificate this client pinned. ` +
          "Staying off it. If the server machine was replaced, import the old server's identity on the new one " +
          '(save menu > Import Server Identity); otherwise reset this client and adopt it again.'
      );
    }
    return;
  }
  SwitchTransport(Ctx, Next, 'plain HTTP is failing');
}
