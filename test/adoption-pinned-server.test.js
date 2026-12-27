// What adoption does to the certificate and key a client already has.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const { createSelfSigned } = require('./helpers/self-signed');
const D = (...p) => path.join(__dirname, '..', 'dist', 'Modules', ...p, 'index.js');
const SERVER = createSelfSigned();
const OTHER = createSelfSigned();
const loggerStub = { CreateLogger: () => createSilentLogger() };
function trust(t, Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-enc-'))) {
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const M = loadWithMocks(D('ServerTrust'), {
    '../Logger': loggerStub,
    '../AppData': { Manager: { GetProfileDirectory: () => Dir, Initialize: () => {} } },
  });
  return { M, Trust: M.Manager, Dir };
}
async function adopt(t, H, Offer) {
  const Handlers = new Map();
  const adopted = [];
  const { Manager } = loadWithMocks(D('AdoptionClient'), {
    '../Logger': loggerStub,
    'socket.io-client': {
      io: () => ({ connected: true, on: (e, c) => Handlers.set(e, c), emit() {}, disconnect() {} }),
    },
    '../Config': { Config: { Application: { Version: 'test' } } },
    '../OS': { Manager: { Hostname: 'h' } },
    '../Broadcast': { Manager: { emit: () => {}, on: () => {} } },
    '../ServerTrust': H.M,
    '../ProfileManager': { Manager: { Adopt: async (...a) => adopted.push(a) } },
  });
  await Manager.Init('uuid-1', '127.0.0.1', 3000);
  t.after(() => Manager.Terminate());
  await Handlers.get('Adopt')({ Secure: Offer });
  assert.equal(adopted.length, 1);
}

test('taken back by the server it already pinned, a client keeps the key that server has on record', async (t) => {
  const H = trust(t);
  H.Trust.Probe = async () => true;
  const Key = H.Trust.Pin({ Certificate: SERVER.Certificate }).ClientKey;
  await adopt(t, H, { Certificate: SERVER.Certificate, Required: true });
  assert.equal(H.Trust.Get().ClientKey, Key);
});

test('a different server still gets a different key', async (t) => {
  const H = trust(t);
  H.Trust.Probe = async () => true;
  const Key = H.Trust.Pin({ Certificate: SERVER.Certificate }).ClientKey;
  await adopt(t, H, { Certificate: OTHER.Certificate, Required: false });
  assert.notEqual(H.Trust.Get().ClientKey, Key);
  assert.ok(H.Trust.SameCertificate(H.Trust.Get().Certificate, OTHER.Certificate));
});

test('a server that offers nothing, or another that does not answer, leaves no old pin', async (t) => {
  const A = trust(t);
  A.Trust.Pin({ Certificate: SERVER.Certificate });
  await adopt(t, A, undefined);
  assert.equal(A.Trust.Get(), null);
  const B = trust(t);
  B.Trust.Probe = async () => false;
  B.Trust.Pin({ Certificate: SERVER.Certificate });
  await adopt(t, B, { Certificate: OTHER.Certificate });
  assert.equal(B.Trust.Get(), null);
});

test('the same server not answering the check: started on plain HTTP, with the key kept', async (t) => {
  const H = trust(t);
  H.Trust.Probe = async () => false;
  const Key = H.Trust.Pin({ Certificate: SERVER.Certificate }).ClientKey;
  await adopt(t, H, { Certificate: SERVER.Certificate, Required: true });
  const { InitialTransport, DecideOnOffer } = loadWithMocks(
    path.join(__dirname, '..', 'dist', 'Modules', 'MainClient', 'transport.js'),
    { '../ServerTrust': H.M }
  );
  assert.equal(InitialTransport(H.Trust.Get()), 'plain');
  const Offer = { Certificate: SERVER.Certificate, Required: true };
  assert.equal(DecideOnOffer('plain', H.Trust.Get(), Offer).Kind, 'upgrade');
  assert.equal(H.Trust.Prepare(Offer).ClientKey, Key);
});

test('a check cut short by a restart leaves the pin and its key as they were', async (t) => {
  const H = trust(t);
  const Key = H.Trust.Pin({ Certificate: SERVER.Certificate }).ClientKey;
  let Seen;
  H.Trust.Probe = async () => {
    // The process may end here: what is on disk is what the next start has.
    H.Trust.ResetCacheForTests();
    Seen = H.Trust.Get();
    return true;
  };
  await adopt(t, H, { Certificate: SERVER.Certificate, Required: true });
  assert.equal(Seen && Seen.ClientKey, Key);
});
