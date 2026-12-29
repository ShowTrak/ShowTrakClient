// Holding a TLS connection to one certificate, without anything else of the
// client: the Remote Desktop capture host opens a connection of its own, is told
// the certificate, and must not load (or write to) the client's files to do it.
import crypto from 'crypto';
import type tls from 'tls';

// A P-256 certificate is under 1 KB as PEM. Anything much larger is not one of ours.
const MAX_CERTIFICATE_CHARS = 16 * 1024;

/** The TLS options that hold a connection to the pinned certificate. */
export interface PinnedTlsOptions {
  ca: string[];
  rejectUnauthorized: true;
  checkServerIdentity: (Host: string, Certificate: tls.PeerCertificate) => Error | undefined;
}

/** The certificate's DER bytes, or null when the text is not a certificate. */
export function CertificateBytes(Certificate: unknown): Buffer | null {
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

/**
 * TLS options that accept this certificate and nothing else.
 *
 * `ca` makes it the only trust anchor, so the chain check passes for it alone;
 * `checkServerIdentity` then replaces the host-name check (the server has no
 * stable name, and its address changes) with a byte-for-byte comparison.
 */
export function PinnedTls(Certificate: string): PinnedTlsOptions {
  const Pinned = CertificateBytes(Certificate);
  return {
    ca: [Certificate],
    rejectUnauthorized: true,
    checkServerIdentity: (_Host, Presented) =>
      Pinned && Presented && Buffer.isBuffer(Presented.raw) && Pinned.equals(Presented.raw)
        ? undefined
        : new Error('The server did not present the pinned certificate'),
  };
}
