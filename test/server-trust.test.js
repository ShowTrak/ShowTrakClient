const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const https = require('node:https');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const { createSelfSigned } = require('./helpers/self-signed');

// The client's side of an encrypted connection: which server certificate it
// holds the server to, the key it presents, and the TLS options that enforce
// the pin. Run against real files in a temp folder and real TLS sockets.

const MODULE_PATH = path.join(__dirname, '..', 'dist', 'Modules', 'ServerTrust', 'index.js');

const SERVER = createSelfSigned();
const OTHER = createSelfSigned();

function load(t) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-trust-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  const { Manager } = loadWithMocks(MODULE_PATH, {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    '../AppData': { Manager: { GetProfileDirectory: () => Dir, Initialize: () => {} } },
  });
  const File = path.join(Dir, 'ServerTrust.json');
  return { Manager, Dir, File, read: () => JSON.parse(fs.readFileSync(File, 'utf8')) };
}

const offer = (Certificate, extra = {}) => ({ Certificate, Required: false, ...extra });

// --- Pinning ---------------------------------------------------------------------

test('no file means no trust', (t) => {
  const { Manager } = load(t);
  assert.equal(Manager.Get(), null);
});

test('pinning stores the certificate and a new 64-hex client key, privately', (t) => {
  const { Manager, File, read } = load(t);
  const Trust = Manager.Pin(offer(SERVER.Certificate), { ServerIdentity: 'server-1' });

  assert.equal(Trust.Certificate, SERVER.Certificate);
  assert.match(Trust.ClientKey, /^[0-9a-f]{64}$/);
  assert.equal(Trust.ServerIdentity, 'server-1');
  assert.equal(Trust.Suspended, false);
  assert.ok(Trust.PinnedAt > 0);
  assert.deepEqual(read(), Trust);
  assert.deepEqual(Manager.Get(), Trust);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(File).mode & 0o777, 0o600);
  }
});

test('"required" is never taken from the offer that is being pinned', (t) => {
  // Pinning happens on a plain connection, where anyone could say it.
  const { Manager } = load(t);
  const Trust = Manager.Pin(offer(SERVER.Certificate, { Required: true }));
  assert.equal(Trust.Required, false);
});

test('an unusable offer pins nothing and leaves an existing pin alone', (t) => {
  const { Manager } = load(t);
  const First = Manager.Pin(offer(SERVER.Certificate));
  for (const Bad of [
    null,
    undefined,
    {},
    offer(''),
    offer('not a certificate'),
    offer(42),
    offer(`${SERVER.Certificate}${'x'.repeat(20000)}`),
  ]) {
    assert.equal(Manager.Pin(Bad), null);
  }
  assert.deepEqual(Manager.Get(), First);
});

test('the same certificate again keeps the key, the date and what the server required', (t) => {
  const { Manager } = load(t);
  const First = Manager.Pin(offer(SERVER.Certificate));
  Manager.SetRequired(true);
  // Reformatted PEM is still the same certificate.
  const Again = Manager.Pin(offer(SERVER.Certificate.replace(/\n$/, '\n\n')));
  assert.equal(Again.ClientKey, First.ClientKey);
  assert.equal(Again.PinnedAt, First.PinnedAt);
  assert.equal(Again.Required, true);
});

test('a different certificate gets a different key', (t) => {
  // A key is never shown to a server other than the one it was made for.
  const { Manager } = load(t);
  const First = Manager.Pin(offer(SERVER.Certificate));
  Manager.SetRequired(true);
  const Second = Manager.Pin(offer(OTHER.Certificate));
  assert.notEqual(Second.ClientKey, First.ClientKey);
  assert.equal(Second.Required, false);
});

test('a server that proved itself over the old pin keeps the key it knows', (t) => {
  const { Manager } = load(t);
  const First = Manager.Pin(offer(SERVER.Certificate));
  const Second = Manager.Pin(offer(OTHER.Certificate), { KeepKey: true });
  assert.equal(Second.ClientKey, First.ClientKey);
  assert.equal(Second.Certificate, OTHER.Certificate);
});

test('Prepare writes nothing until it is saved', (t) => {
  const { Manager, File } = load(t);
  const Candidate = Manager.Prepare(offer(SERVER.Certificate));
  assert.ok(Candidate);
  assert.equal(fs.existsSync(File), false);
  assert.equal(Manager.Get(), null);
  Manager.Save(Candidate);
  assert.deepEqual(Manager.Get(), Candidate);
});

// --- What the server says over TLS -------------------------------------------------

test('SetRequired and Suspend record what the server said', (t) => {
  const { Manager, read } = load(t);
  Manager.Pin(offer(SERVER.Certificate));

  Manager.SetRequired(true);
  assert.equal(read().Required, true);

  Manager.Suspend();
  assert.equal(read().Suspended, true);
  assert.equal(read().Required, false, 'switched off cannot also be required');
  assert.equal(read().Certificate, SERVER.Certificate, 'the pin itself is kept');

  // Pinning again (encryption is back) lifts the suspension, with the same key.
  const Key = read().ClientKey;
  const Back = Manager.Pin(offer(SERVER.Certificate));
  assert.equal(Back.Suspended, false);
  assert.equal(Back.ClientKey, Key);
});

test('SetRequired and Suspend without a pin do nothing', (t) => {
  const { Manager, File } = load(t);
  Manager.SetRequired(true);
  Manager.Suspend();
  assert.equal(fs.existsSync(File), false);
});

test('Clear forgets the server', (t) => {
  const { Manager, File } = load(t);
  Manager.Pin(offer(SERVER.Certificate));
  Manager.Clear();
  assert.equal(Manager.Get(), null);
  assert.equal(fs.existsSync(File), false);
  Manager.Clear(); // and again, with nothing there
});

// --- The file ----------------------------------------------------------------------

test('a damaged or tampered file reads as no trust', (t) => {
  const { Manager, File } = load(t);
  const Good = {
    Certificate: SERVER.Certificate,
    ClientKey: 'a'.repeat(64),
    ServerIdentity: null,
    Required: true,
    Suspended: false,
    PinnedAt: 1,
  };
  for (const Text of [
    '{ not json',
    'null',
    '[]',
    JSON.stringify({ ...Good, Certificate: 'nope' }),
    JSON.stringify({ ...Good, ClientKey: 'short' }),
    JSON.stringify({ ...Good, ClientKey: 'A'.repeat(64) }),
  ]) {
    fs.writeFileSync(File, Text);
    Manager.ResetCacheForTests();
    assert.equal(Manager.Get(), null, Text.slice(0, 40));
  }
  fs.writeFileSync(File, JSON.stringify(Good));
  Manager.ResetCacheForTests();
  assert.deepEqual(Manager.Get(), Good);
});

test('flags in the file are only true when they are exactly true', (t) => {
  const { Manager, File } = load(t);
  fs.writeFileSync(
    File,
    JSON.stringify({
      Certificate: SERVER.Certificate,
      ClientKey: 'b'.repeat(64),
      ServerIdentity: '  ',
      Required: 'yes',
      Suspended: 1,
    })
  );
  Manager.ResetCacheForTests();
  assert.deepEqual(Manager.Get(), {
    Certificate: SERVER.Certificate,
    ClientKey: 'b'.repeat(64),
    ServerIdentity: null,
    Required: false,
    Suspended: false,
    PinnedAt: 0,
  });
});

// --- Certificates ------------------------------------------------------------------

test('certificates are compared by content', (t) => {
  const { Manager } = load(t);
  assert.equal(Manager.IsCertificate(SERVER.Certificate), true);
  assert.equal(Manager.IsCertificate('-----BEGIN CERTIFICATE-----\nAAAA\n'), false);
  assert.equal(Manager.SameCertificate(SERVER.Certificate, SERVER.Certificate.trim()), true);
  assert.equal(Manager.SameCertificate(SERVER.Certificate, OTHER.Certificate), false);
  assert.equal(Manager.SameCertificate('junk', 'junk'), false);
  assert.match(Manager.Fingerprint(SERVER.Certificate), /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.equal(Manager.Fingerprint('junk'), '');
});

// --- TLS ---------------------------------------------------------------------------

async function startTls(t, Identity, handler) {
  const Server = https.createServer(
    { cert: Identity.Certificate, key: Identity.PrivateKey },
    handler || ((req, res) => res.end(`ok ${req.url}`))
  );
  await new Promise((resolve) => Server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    Server.closeAllConnections();
    Server.close();
  });
  return Server.address().port;
}

const trustIn = (Certificate) => ({
  Certificate,
  ClientKey: 'c'.repeat(64),
  ServerIdentity: null,
  Required: false,
  Suspended: false,
  PinnedAt: 1,
});

test('Probe: the pinned server answers, any other certificate does not', async (t) => {
  const { Manager } = load(t);
  const Port = await startTls(t, SERVER);
  assert.equal(await Manager.Probe('127.0.0.1', Port, trustIn(SERVER.Certificate)), true);
  assert.equal(await Manager.Probe('127.0.0.1', Port, trustIn(OTHER.Certificate)), false);
});

test('Probe: a plain HTTP server, a closed port and a silent one are all "no"', async (t) => {
  const { Manager } = load(t);
  const http = require('node:http');
  const net = require('node:net');

  const Plain = http.createServer((req, res) => res.end('plain'));
  await new Promise((resolve) => Plain.listen(0, '127.0.0.1', resolve));
  const PlainPort = Plain.address().port;
  assert.equal(await Manager.Probe('127.0.0.1', PlainPort, trustIn(SERVER.Certificate)), false);
  Plain.closeAllConnections();
  await new Promise((resolve) => Plain.close(resolve));
  // Nothing listening there any more.
  assert.equal(await Manager.Probe('127.0.0.1', PlainPort, trustIn(SERVER.Certificate)), false);

  // Accepts the connection and never says a word.
  const Held = [];
  const Silent = net.createServer((Socket) => Held.push(Socket));
  await new Promise((resolve) => Silent.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const Socket of Held) Socket.destroy();
    Silent.close();
  });
  const Started = Date.now();
  assert.equal(
    await Manager.Probe('127.0.0.1', Silent.address().port, trustIn(SERVER.Certificate), 150),
    false
  );
  assert.ok(Date.now() - Started < 3000);
});

test('TlsOptions: a certificate chained to nothing we pinned is refused by Node itself', async (t) => {
  const { Manager } = load(t);
  const Port = await startTls(t, SERVER);
  const connect = (Options) =>
    new Promise((resolve) => {
      const Socket = tls.connect({ host: '127.0.0.1', port: Port, ...Options });
      Socket.once('secureConnect', () => {
        Socket.destroy();
        resolve('connected');
      });
      Socket.once('error', (Err) => resolve(Err.code || Err.message));
    });

  assert.equal(await connect(Manager.TlsOptions(trustIn(SERVER.Certificate))), 'connected');
  assert.notEqual(await connect(Manager.TlsOptions(trustIn(OTHER.Certificate))), 'connected');

  // The second half of the pin: even with the chain check satisfied, the
  // certificate presented has to BE the pinned one, byte for byte.
  const Mixed = {
    ...Manager.TlsOptions(trustIn(OTHER.Certificate)),
    ca: [SERVER.Certificate],
  };
  assert.equal(await connect(Mixed), 'The server did not present the pinned certificate');
});

test('Download: fetches over TLS from the pinned server only', async (t) => {
  const { Manager } = load(t);
  const Seen = [];
  const Port = await startTls(t, SERVER, (req, res) => {
    Seen.push(req.url);
    if (req.url.startsWith('/missing')) {
      res.statusCode = 404;
      res.statusMessage = 'Not Found';
      return res.end('nope');
    }
    res.end(Buffer.from([0, 1, 2, 250, 255]));
  });

  const Got = await Manager.Download(
    `https://127.0.0.1:${Port}/scripts/My Script/run me.sh?v=1`,
    trustIn(SERVER.Certificate)
  );
  assert.equal(Got.Status, 200);
  assert.deepEqual([...Got.Body], [0, 1, 2, 250, 255]);
  // Encoded the way fetch() would have sent it.
  assert.deepEqual(Seen, ['/scripts/My%20Script/run%20me.sh?v=1']);

  const Missing = await Manager.Download(
    `https://127.0.0.1:${Port}/missing`,
    trustIn(SERVER.Certificate)
  );
  assert.equal(Missing.Status, 404);
  assert.equal(Missing.StatusText, 'Not Found');

  await assert.rejects(Manager.Download(`https://127.0.0.1:${Port}/x`, trustIn(OTHER.Certificate)));
});

test('Download: can be called off in the middle, and says when something arrives', async (t) => {
  const { Manager } = load(t);
  const Port = await startTls(t, SERVER, (_req, res) => {
    res.writeHead(200, { 'content-length': 1000 });
    res.write('x');
  });
  const Abort = new AbortController();
  const Arrived = [];
  const Got = Manager.Download(`https://127.0.0.1:${Port}/big.bin`, trustIn(SERVER.Certificate), {
    Signal: Abort.signal,
    OnData: () => {
      Arrived.push(1);
      Abort.abort();
    },
  });
  await assert.rejects(Got);
  assert.equal(Arrived.length, 1);
});
