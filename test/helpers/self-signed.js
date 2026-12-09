const crypto = require('node:crypto');

// A throwaway self-signed certificate (ECDSA P-256) for tests that need a TLS
// server to pin. Node cannot create certificates, and a key pair checked into
// the repository would be flagged as a leaked secret for ever after, so the
// DER is written out here: the same fixed shape ShowTrak Server makes for
// itself (see its Modules/SecureTransport/certificate.ts).

function length(size) {
  if (size < 0x80) return Buffer.from([size]);
  const bytes = [];
  for (let rest = size; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const sequence = (...parts) => tlv(0x30, ...parts);
const oid = (bytes) => tlv(0x06, Buffer.from(bytes));
const utcTime = (when) =>
  tlv(0x17, Buffer.from(when.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));

function createSelfSigned(commonName = 'ShowTrak Test Server') {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const name = sequence(
    tlv(0x31, sequence(oid([0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from(commonName, 'utf8'))))
  );
  const algorithm = sequence(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const serial = crypto.randomBytes(8);
  serial[0] &= 0x7f; // positive
  serial[0] |= 0x01; // and not padded
  const day = 24 * 60 * 60 * 1000;
  const basicConstraints = sequence(
    oid([0x55, 0x1d, 0x13]),
    tlv(0x01, Buffer.from([0xff])),
    tlv(0x04, sequence(tlv(0x01, Buffer.from([0xff]))))
  );
  const toBeSigned = sequence(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, serial),
    algorithm,
    name,
    sequence(utcTime(new Date(Date.now() - day)), utcTime(new Date(Date.now() + 365 * day))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, sequence(basicConstraints))
  );
  const signature = crypto.sign('sha256', toBeSigned, { key: privateKey, dsaEncoding: 'der' });
  const der = sequence(toBeSigned, algorithm, tlv(0x03, Buffer.from([0]), signature));
  const lines = der.toString('base64').match(/.{1,64}/g);
  return {
    Certificate: `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`,
    PrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

module.exports = { createSelfSigned };
