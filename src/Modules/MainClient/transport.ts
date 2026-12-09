// Which transport the client uses to reach its server - TLS or plain HTTP - and
// when it changes its mind. The decisions only; MainClient carries them out.
//
// The rules, in the order they come up:
//
//   Starting      A client with a pinned server (see ServerTrust) connects over
//                 TLS. One without connects as it always has.
//   Being offered A plain connection to a server that offers its certificate is
//                 an invitation to pin it and switch. An encrypted connection
//                 may be told the policy changed: encryption now required, or
//                 switched off.
//   Failing       A client that has pinned a server never leaves TLS because
//                 TLS is failing. It used to try plain HTTP when the server
//                 had not said encryption was required, in case the server had
//                 been downgraded to a version without it; but a failing TLS
//                 connection is exactly what someone in the way, or another
//                 server at that address, looks like, and on plain HTTP either
//                 could take the client over. The pin is only let go by the
//                 pinned server saying, over TLS, that encryption is off, or
//                 by someone at this machine resetting the client. A server
//                 machine that was replaced gets the old one's identity
//                 imported (ShowTrak Server, save menu) and is then the
//                 server this client pinned.
//
// A server that is simply not there (refused, unreachable, timed out) is no
// reason to change transport, so those errors are not counted at all.
import type { SecureTransportOffer } from '@showtrak/protocol';
import type { ServerTrustState } from '@showtrak/protocol/client';

import { Manager as ServerTrust } from '../ServerTrust';

export type Transport = 'secure' | 'plain';

/** Consecutive failures on one transport, with the server reachable, before trying the other. */
export const TRANSPORT_SWITCH_AFTER_FAILURES = 2;

/** After a failed switch to TLS, how long before the next try: 1 min, doubling to 15. */
export const UPGRADE_RETRY_BASE_MS = 60_000;
export const UPGRADE_RETRY_MAX_MS = 15 * 60_000;

const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EADDRNOTAVAIL',
]);

/**
 * True when a connect error means "nothing answered at that address", as
 * opposed to "something answered and the conversation went wrong".
 *
 * socket.io-client wraps the cause: a transport failure is `websocket error`
 * with the socket's error under `description.error`, and its own connect
 * timeout is a bare `timeout`.
 */
export function IsUnreachableError(Err: unknown): boolean {
  if (!Err || typeof Err !== 'object') return false;
  const Outer = Err as { message?: unknown; code?: unknown; description?: unknown };
  if (Outer.message === 'timeout') return true;
  const Description = Outer.description as
    { code?: unknown; error?: { code?: unknown } } | undefined;
  const Codes = [Outer.code, Description && Description.code, Description?.error?.code];
  return Codes.some((Code) => typeof Code === 'string' && UNREACHABLE_CODES.has(Code));
}

/** The transport to start on. */
export function InitialTransport(Trust: ServerTrustState | null): Transport {
  return Trust && !Trust.Suspended ? 'secure' : 'plain';
}

/**
 * The transport to use after `Failures` consecutive failures on `Current` (not
 * counting an unreachable server). Returns `Current` to stay put.
 */
export function TransportAfterFailures(
  Current: Transport,
  Trust: ServerTrustState | null,
  Failures: number
): Transport {
  if (!Trust || Failures < TRANSPORT_SWITCH_AFTER_FAILURES) return Current;
  // Pinned: TLS failing is never a reason to talk to whatever is there in plain.
  if (Current === 'secure') return 'secure';
  // Plain is failing too: go back to the pin rather than sit on the fallback.
  return Trust.Suspended ? 'plain' : 'secure';
}

/** How long to wait before the next attempt to switch to TLS. */
export function NextUpgradeBackoffMs(PreviousMs: number): number {
  if (PreviousMs <= 0) return UPGRADE_RETRY_BASE_MS;
  return Math.min(UPGRADE_RETRY_MAX_MS, PreviousMs * 2);
}

export type OfferAction =
  /** Nothing to do. */
  | { Kind: 'none' }
  /** On plain: pin the offered certificate (if it is not already) and switch to TLS. */
  | { Kind: 'upgrade' }
  /** On TLS: note whether the server requires encryption. */
  | { Kind: 'policy'; Required: boolean }
  /** On TLS: the server announced a new certificate for itself. Pin it, keeping the key. */
  | { Kind: 'repin'; Required: boolean }
  /** On TLS: the server switched encryption off. Go back to plain HTTP. */
  | { Kind: 'step-down' }
  /** On plain: an offer this client must not act on. */
  | { Kind: 'refuse'; Reason: string };

/**
 * What to do about an encryption offer (the capability reply's `Secure`, or a
 * `SecurePolicy` push), given the transport it arrived on.
 *
 * Which transport it arrived on is the whole point: over TLS the offer comes
 * from the pinned server and is believed; over plain HTTP it could come from
 * anyone, so it can only ever lead to MORE protection, never less.
 */
export function DecideOnOffer(
  Current: Transport,
  Trust: ServerTrustState | null,
  Offer: SecureTransportOffer | null | undefined
): OfferAction {
  if (!Offer || typeof Offer !== 'object') return { Kind: 'none' };

  if (Current === 'secure') {
    if (!Trust) return { Kind: 'none' };
    if (Offer.Disabled === true) return { Kind: 'step-down' };
    const Required = Offer.Required === true;
    if (
      ServerTrust.IsCertificate(Offer.Certificate) &&
      !ServerTrust.SameCertificate(Offer.Certificate, Trust.Certificate)
    ) {
      return { Kind: 'repin', Required };
    }
    return { Kind: 'policy', Required };
  }

  // "Switched off" is only meaningful from the pinned server; a plain
  // connection is simply offered nothing.
  if (Offer.Disabled === true) return { Kind: 'none' };
  if (!ServerTrust.IsCertificate(Offer.Certificate)) return { Kind: 'none' };
  if (Trust && !ServerTrust.SameCertificate(Offer.Certificate, Trust.Certificate)) {
    // A client on plain HTTP with a pin is one its server told, over TLS, that
    // encryption is off. Only that server's certificate brings it back: a
    // different one offered here is anybody's.
    return { Kind: 'refuse', Reason: 'the certificate offered is not the pinned one' };
  }
  return { Kind: 'upgrade' };
}
