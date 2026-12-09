const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks } = require('./test-helpers');

// The rules for which transport the client uses (TLS or plain HTTP) and when it
// changes. Pure decisions: MainClient carries them out.

const CERT_A = 'CERT-A';
const CERT_B = 'CERT-B';

const {
  IsUnreachableError,
  InitialTransport,
  TransportAfterFailures,
  NextUpgradeBackoffMs,
  DecideOnOffer,
  TRANSPORT_SWITCH_AFTER_FAILURES,
} = loadWithMocks(path.join(__dirname, '..', 'dist', 'Modules', 'MainClient', 'transport.js'), {
  '../ServerTrust': {
    Manager: {
      IsCertificate: (Value) => typeof Value === 'string' && Value.startsWith('CERT-'),
      SameCertificate: (A, B) => typeof A === 'string' && A === B,
    },
  },
});

const trust = (extra = {}) => ({
  Certificate: CERT_A,
  ClientKey: 'a'.repeat(64),
  ServerIdentity: null,
  Required: false,
  Suspended: false,
  PinnedAt: 1,
  ...extra,
});

// --- Starting ----------------------------------------------------------------------

test('a client starts on TLS only when it has a pin that is not suspended', () => {
  assert.equal(InitialTransport(null), 'plain');
  assert.equal(InitialTransport(trust()), 'secure');
  assert.equal(InitialTransport(trust({ Required: true })), 'secure');
  assert.equal(InitialTransport(trust({ Suspended: true })), 'plain');
});

// --- Failing -----------------------------------------------------------------------

test('a server that is not there is told apart from one that answered badly', () => {
  // The shapes socket.io-client really produces.
  const wrapped = (code) => ({ message: 'websocket error', description: { error: { code } } });
  for (const Err of [
    { message: 'timeout' },
    wrapped('ECONNREFUSED'),
    wrapped('EHOSTUNREACH'),
    wrapped('ENETUNREACH'),
    wrapped('ETIMEDOUT'),
    wrapped('ENOTFOUND'),
    { message: 'x', code: 'ECONNREFUSED' },
    { message: 'x', description: { code: 'EHOSTDOWN' } },
  ]) {
    assert.equal(IsUnreachableError(Err), true, JSON.stringify(Err));
  }
  for (const Err of [
    // TLS to a server that only speaks plain HTTP (an older version).
    wrapped('EPROTO'),
    wrapped('ECONNRESET'),
    wrapped('DEPTH_ZERO_SELF_SIGNED_CERT'),
    wrapped('ERR_TLS_CERT_ALTNAME_INVALID'),
    { message: 'websocket error' },
    { message: 'The server did not present the pinned certificate' },
    null,
    undefined,
    'timeout',
  ]) {
    assert.equal(IsUnreachableError(Err), false, JSON.stringify(Err));
  }
});

test('TLS failing with the server reachable falls back to plain after two tries', () => {
  assert.equal(TRANSPORT_SWITCH_AFTER_FAILURES, 2);
  assert.equal(TransportAfterFailures('secure', trust(), 1), 'secure');
  assert.equal(TransportAfterFailures('secure', trust(), 2), 'plain');
  assert.equal(TransportAfterFailures('secure', trust(), 9), 'plain');
});

test('a client told encryption is required never falls back', () => {
  // Falling back is exactly what someone intercepting the connection wants.
  for (const Failures of [2, 3, 50, 5000]) {
    assert.equal(TransportAfterFailures('secure', trust({ Required: true }), Failures), 'secure');
  }
});

test('plain failing as well goes back to the pin, unless encryption was switched off', () => {
  assert.equal(TransportAfterFailures('plain', trust(), 2), 'secure');
  assert.equal(TransportAfterFailures('plain', trust({ Suspended: true }), 2), 'plain');
  // No pin: there is nothing else to try.
  assert.equal(TransportAfterFailures('plain', null, 99), 'plain');
});

test('upgrade retries back off from one minute to fifteen', () => {
  const Steps = [];
  let Ms = 0;
  for (let i = 0; i < 7; i += 1) {
    Ms = NextUpgradeBackoffMs(Ms);
    Steps.push(Ms / 60000);
  }
  assert.deepEqual(Steps, [1, 2, 4, 8, 15, 15, 15]);
});

// --- Offers ------------------------------------------------------------------------

test('no offer, no action', () => {
  for (const Offer of [null, undefined, 'x', 0]) {
    assert.deepEqual(DecideOnOffer('plain', null, Offer), { Kind: 'none' });
    assert.deepEqual(DecideOnOffer('secure', trust(), Offer), { Kind: 'none' });
  }
});

test('plain: a certificate is an invitation to switch to TLS', () => {
  const Offer = { Certificate: CERT_A, Required: false };
  assert.deepEqual(DecideOnOffer('plain', null, Offer), { Kind: 'upgrade' });
  // Already pinned and fell back earlier: try again.
  assert.deepEqual(DecideOnOffer('plain', trust(), Offer), { Kind: 'upgrade' });
  // A new certificate on a plain connection is pinned afresh (trust on first
  // use, as when it was first pinned)...
  assert.deepEqual(DecideOnOffer('plain', trust(), { Certificate: CERT_B, Required: false }), {
    Kind: 'upgrade',
  });
  // ...but never in place of a pin the server said it must be held to.
  assert.equal(
    DecideOnOffer('plain', trust({ Required: true }), { Certificate: CERT_B, Required: false })
      .Kind,
    'refuse'
  );
});

test('plain: nothing said there can reduce protection', () => {
  // "Switched off" over plain HTTP could come from anyone.
  assert.deepEqual(
    DecideOnOffer('plain', trust(), { Certificate: CERT_A, Required: false, Disabled: true }),
    { Kind: 'none' }
  );
  assert.deepEqual(DecideOnOffer('plain', null, { Certificate: 'garbage', Required: true }), {
    Kind: 'none',
  });
});

test('secure: the pinned server is believed about the policy', () => {
  assert.deepEqual(DecideOnOffer('secure', trust(), { Certificate: CERT_A, Required: true }), {
    Kind: 'policy',
    Required: true,
  });
  assert.deepEqual(
    DecideOnOffer('secure', trust({ Required: true }), { Certificate: CERT_A, Required: false }),
    { Kind: 'policy', Required: false }
  );
  // Only exactly `true` means required.
  assert.deepEqual(DecideOnOffer('secure', trust(), { Certificate: CERT_A, Required: 'yes' }), {
    Kind: 'policy',
    Required: false,
  });
});

test('secure: switched off means step down, and a new certificate is re-pinned', () => {
  assert.deepEqual(
    DecideOnOffer('secure', trust({ Required: true }), {
      Certificate: CERT_A,
      Required: false,
      Disabled: true,
    }),
    { Kind: 'step-down' }
  );
  assert.deepEqual(DecideOnOffer('secure', trust(), { Certificate: CERT_B, Required: true }), {
    Kind: 'repin',
    Required: true,
  });
  // An unreadable certificate in the offer changes the policy only.
  assert.deepEqual(DecideOnOffer('secure', trust(), { Certificate: 'junk', Required: true }), {
    Kind: 'policy',
    Required: true,
  });
});
