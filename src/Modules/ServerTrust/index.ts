// What this client needs to encrypt its connection to the server it is adopted
// to: the server's pinned certificate, and a secret of the client's own.
//
// A ShowTrak Server (3.38.0+) answers TLS on the port it has always used, with
// a certificate it made for itself. No authority vouches for that certificate,
// so the client does what it already does with adoption: it trusts what it is
// shown the first time (in the capability reply, or with Adopt) and holds the
// server to it from then on. "Pinned" means exactly that: over TLS the client
// accepts this one certificate and nothing else, whatever address it is at.
//
// The client key is the other direction. It is generated here when the
// certificate is pinned and presented on every encrypted connection, so the
// server can tell this machine from another one claiming its UUID. A different
// certificate gets a different key: a key is never shown to a server other than
// the one it was made for.
//
// Kept in ServerTrust.json beside the profile rather than in it: Profile.json is
// rewritten whole by adoption and recovery and is sent to the config window,
// and neither should carry the key. A missing or damaged file reads as "no
// trust", which costs nothing but a fresh pin on the next connection.
import fs from 'fs';
import path from 'path';
import tls from 'tls';
import https from 'https';
import crypto from 'crypto';

import type { ServerTrustState } from '@showtrak/protocol/client';
import type { SecureTransportOffer } from '@showtrak/protocol';
import { ReadTextFileSync, ReplaceFileSync } from '../Utils/held-files';
import { Manager as AppDataManager } from '../AppData';
import { CreateLogger } from '../Logger';

const Logger = CreateLogger('ServerTrust');

// A P-256 certificate is under 1 KB as PEM. Anything much larger is not one of ours.
const MAX_CERTIFICATE_CHARS = 16 * 1024;
const CLIENT_KEY_PATTERN = /^[0-9a-f]{64}$/;

/** The TLS options that hold a connection to the pinned certificate. */
export interface PinnedTlsOptions {
  ca: string[];
  rejectUnauthorized: true;
  checkServerIdentity: (Host: string, Certificate: tls.PeerCertificate) => Error | undefined;
}

function TrustPath(): string {
  return path.join(AppDataManager.GetProfileDirectory(), 'ServerTrust.json');
}

/** The certificate's DER bytes, or null when the text is not a certificate. */
function CertificateBytes(Certificate: unknown): Buffer | null {
  if (
    typeof Certificate !== 'string' ||
    !Certificate ||
    Certificate.length > MAX_CERTIFICATE_CHARS
  ) {
    return null;
  }
  try {
    return new crypto.X509Certificate(Certificate).raw;
  } catch {
    return null;
  }
}

function Normalize(Raw: unknown): ServerTrustState | null {
  if (!Raw || typeof Raw !== 'object') return null;
  const Source = Raw as Record<string, unknown>;
  if (!CertificateBytes(Source.Certificate)) return null;
  if (typeof Source.ClientKey !== 'string' || !CLIENT_KEY_PATTERN.test(Source.ClientKey)) {
    return null;
  }
  return {
    Certificate: Source.Certificate as string,
    ClientKey: Source.ClientKey,
    ServerIdentity:
      typeof Source.ServerIdentity === 'string' && Source.ServerIdentity.trim()
        ? Source.ServerIdentity.trim()
        : null,
    Required: Source.Required === true,
    Suspended: Source.Suspended === true,
    PinnedAt: typeof Source.PinnedAt === 'number' ? Source.PinnedAt : 0,
  };
}

// Read once and kept: the file is only ever written through this module.
let cached: ServerTrustState | null | undefined;

function Write(State: ServerTrustState): void {
  AppDataManager.Initialize();
  ReplaceFileSync(TrustPath(), JSON.stringify(State, null, 2));
  try {
    // Private to this user where the platform has file modes. On Windows the
    // file inherits the profile folder's ACL, which already is.
    fs.chmodSync(TrustPath(), 0o600);
  } catch {
    /* intentional: best-effort */
  }
  cached = State;
}

export const Manager = {
  /** The pinned server, or null when there is none. */
  Get(): ServerTrustState | null {
    if (cached !== undefined) return cached;
    try {
      cached = Normalize(JSON.parse(ReadTextFileSync(TrustPath())));
    } catch (Err) {
      // There, and not to be read just now: not the same as no pin. It is looked
      // at again next time, before anything is pinned over it.
      const Code = (Err as NodeJS.ErrnoException | null)?.code;
      if (Code && Code !== 'ENOENT') {
        Logger.error('The pinned server cannot be read just now', Err);
        return null;
      }
      cached = null;
    }
    return cached;
  },

  /** True when the text is a certificate this client could pin. */
  IsCertificate(Certificate: unknown): Certificate is string {
    return CertificateBytes(Certificate) !== null;
  },

  /** True when both are the same certificate, whatever their PEM formatting. */
  SameCertificate(A: unknown, B: unknown): boolean {
    const Left = CertificateBytes(A);
    const Right = CertificateBytes(B);
    return !!Left && !!Right && Left.equals(Right);
  },

  /** SHA-256 of the pinned certificate (colon-separated hex), for display. */
  Fingerprint(Certificate: string): string {
    try {
      return new crypto.X509Certificate(Certificate).fingerprint256;
    } catch {
      return '';
    }
  },

  /**
   * The trust that pinning an offered certificate would give, without saving
   * it. Null when the offer carries nothing usable.
   *
   * `KeepKey` is for a server that has proved itself over the current pin and
   * is announcing a new certificate: it is the same server, so it keeps the key
   * it knows this client by. Any other change of certificate gets a new key.
   *
   * `Required` is deliberately not taken from the offer: pinning happens on a
   * plain connection, where anyone could claim it and leave the client unable
   * to fall back. It is set by SetRequired once the server says so over TLS.
   */
  Prepare(
    Offer: SecureTransportOffer | null | undefined,
    Options: { ServerIdentity?: string | null; KeepKey?: boolean } = {}
  ): ServerTrustState | null {
    const Certificate = Offer && Offer.Certificate;
    if (!Manager.IsCertificate(Certificate)) return null;
    const Existing = Manager.Get();
    const Same = !!Existing && Manager.SameCertificate(Existing.Certificate, Certificate);
    return {
      Certificate,
      ClientKey:
        Existing && (Same || Options.KeepKey)
          ? Existing.ClientKey
          : crypto.randomBytes(32).toString('hex'),
      ServerIdentity: Options.ServerIdentity || (Existing && Existing.ServerIdentity) || null,
      Required: Same && !!Existing ? Existing.Required : false,
      Suspended: false,
      PinnedAt: Same && Existing ? Existing.PinnedAt : Date.now(),
    };
  },

  /** Make a prepared trust the pinned one. */
  Save(State: ServerTrustState): ServerTrustState {
    const Existing = Manager.Get();
    const Same = !!Existing && Manager.SameCertificate(Existing.Certificate, State.Certificate);
    Write(State);
    if (!Same) {
      Logger.log(`Pinned server certificate (SHA-256 ${Manager.Fingerprint(State.Certificate)})`);
    }
    return State;
  },

  /** Pin the certificate a server offered. Null (and nothing changes) when it is unusable. */
  Pin(
    Offer: SecureTransportOffer | null | undefined,
    Options: { ServerIdentity?: string | null; KeepKey?: boolean } = {}
  ): ServerTrustState | null {
    const State = Manager.Prepare(Offer, Options);
    return State ? Manager.Save(State) : null;
  },

  /** Record whether the server requires encryption. Only call with what it said over TLS. */
  SetRequired(Required: boolean): void {
    const Existing = Manager.Get();
    if (!Existing || Existing.Required === Required) return;
    Write({ ...Existing, Required });
    Logger.log(
      Required
        ? 'The server requires encryption; this client will not fall back to plain HTTP'
        : 'The server no longer requires encryption'
    );
  },

  /**
   * The server switched client encryption off (said over TLS). The pin is kept,
   * so it is still the only certificate accepted if encryption comes back.
   */
  Suspend(): void {
    const Existing = Manager.Get();
    if (!Existing || (Existing.Suspended && !Existing.Required)) return;
    Write({ ...Existing, Suspended: true, Required: false });
    Logger.log('The server switched client encryption off; using plain HTTP until it is back');
  },

  /** Forget the server entirely (unadopted, or a factory reset). */
  Clear(): void {
    cached = null;
    try {
      fs.rmSync(TrustPath(), { force: true });
    } catch (Err) {
      Logger.warn('Failed to remove ServerTrust.json', Err);
    }
  },

  /**
   * TLS options that accept the pinned certificate and nothing else.
   *
   * `ca` makes the pinned certificate the only trust anchor, so the chain check
   * passes for it alone; `checkServerIdentity` then replaces the host-name check
   * (the server has no stable name, and its address changes) with a byte-for-byte
   * comparison against the pin.
   */
  TlsOptions(Trust: ServerTrustState): PinnedTlsOptions {
    const Pinned = CertificateBytes(Trust.Certificate);
    return {
      ca: [Trust.Certificate],
      rejectUnauthorized: true,
      checkServerIdentity: (_Host, Certificate) =>
        Pinned && Certificate && Buffer.isBuffer(Certificate.raw) && Pinned.equals(Certificate.raw)
          ? undefined
          : new Error('The server did not present the pinned certificate'),
    };
  },

  /**
   * Check that the pinned server answers TLS at this address, without it
   * counting as a client connection. Used before giving up a working plain
   * connection for an encrypted one.
   */
  Probe(IP: string, Port: number, Trust: ServerTrustState, TimeoutMs = 5000): Promise<boolean> {
    return new Promise((resolve) => {
      let Settled = false;
      const Finish = (Result: boolean) => {
        if (Settled) return;
        Settled = true;
        clearTimeout(Timer);
        Socket.destroy();
        resolve(Result);
      };
      const Socket = tls.connect({ host: IP, port: Port, ...Manager.TlsOptions(Trust) });
      const Timer = setTimeout(() => Finish(false), TimeoutMs);
      Socket.once('secureConnect', () => Finish(true));
      Socket.once('error', () => Finish(false));
      Socket.once('close', () => Finish(false));
    });
  },

  /**
   * GET a file from the server over TLS, held to the pinned certificate.
   * Resolves with the status and body; rejects on a connection or TLS failure, and
   * when `Signal` calls it off. `OnData` is called for each piece that arrives.
   */
  Download(
    Url: string,
    Trust: ServerTrustState,
    Options: { Signal?: AbortSignal; OnData?: () => void; TimeoutMs?: number } = {}
  ): Promise<{ Status: number; StatusText: string; Body: Buffer }> {
    return new Promise((resolve, reject) => {
      // Parsed as a URL so the path is percent-encoded the way fetch() does it.
      const Target = new URL(Url);
      const Request = https.get(
        {
          // An IPv6 literal is bracketed in a URL and bare as a host.
          host: Target.hostname.replace(/^\[|\]$/g, ''),
          port: Target.port,
          path: Target.pathname + Target.search,
          // A fresh connection per file: the agent pool would reuse a socket
          // across pins, and deployments are far too rare for it to matter.
          agent: false,
          ...(Options.Signal ? { signal: Options.Signal } : {}),
          ...Manager.TlsOptions(Trust),
        },
        (Response) => {
          const Chunks: Buffer[] = [];
          Response.on('data', (Chunk: Buffer) => {
            Options.OnData?.();
            Chunks.push(Chunk);
          });
          Response.on('end', () =>
            resolve({
              Status: Response.statusCode || 0,
              StatusText: Response.statusMessage || '',
              Body: Buffer.concat(Chunks),
            })
          );
          Response.on('error', reject);
        }
      );
      Request.setTimeout(Options.TimeoutMs ?? 60000, () =>
        Request.destroy(new Error('Download timed out'))
      );
      Request.on('error', reject);
    });
  },

  /** Test seam: forget the in-memory copy so the file is read again. */
  ResetCacheForTests(): void {
    cached = undefined;
  },
};
