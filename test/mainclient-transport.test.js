const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadWithMocks, createSilentLogger, createNoTerminal } = require('./test-helpers');
const { createSelfSigned } = require('./helpers/self-signed');

// How MainClient carries out the transport rules: which URL and TLS options it
// connects with, how it moves from plain HTTP to TLS and back, and what it
// refuses to do. The rules themselves are in transport-decisions.test.js and
// the pin in server-trust.test.js; here the real ServerTrust module runs
// against a temp folder, with only its network probe stubbed.

const REAL_UTILS = require(path.join(__dirname, '..', 'dist', 'Modules', 'Utils', 'index.js'));
const MAIN_CLIENT = path.join(__dirname, '..', 'dist', 'Modules', 'MainClient', 'index.js');
const SERVER_TRUST = path.join(__dirname, '..', 'dist', 'Modules', 'ServerTrust', 'index.js');

const IP = '10.0.0.10';
const PORT = 3000;
const SERVER = createSelfSigned();
const OTHER = createSelfSigned();
const OFFER = { Certificate: SERVER.Certificate, Required: false };

const loggerStub = { CreateLogger: () => createSilentLogger() };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (turns = 6) => {
  for (let i = 0; i < turns; i += 1) await tick();
};

/** What socket.io-client reports for each kind of failure. */
const ERRORS = {
  // TLS spoken to a server that only understands plain HTTP (an older version).
  notTls: { message: 'websocket error', description: { error: { code: 'EPROTO' } } },
  refused: { message: 'websocket error', description: { error: { code: 'ECONNREFUSED' } } },
  timeout: { message: 'timeout' },
};

function createSocket(url, options, behaviour) {
  const Handlers = new Map();
  const Emits = [];
  const socket = {
    url,
    options,
    connected: true,
    disconnects: 0,
    volatile: { emit: () => {} },
    on(Event, Callback) {
      Handlers.set(Event, Callback);
    },
    emit(Event, ...Args) {
      Emits.push([Event, ...Args]);
      const Last = Args[Args.length - 1];
      if (typeof Last !== 'function') return true;
      if (Event === 'GetScripts' && !behaviour.holdScripts) Last([]);
      if (Event === 'GetVariables') Last(null);
      if (Event === 'GetLaunchConfig') behaviour.launchConfig(Last);
      if (Event === 'SecureHandoff' && behaviour.ackHandoff) Last();
      return true;
    },
    disconnect() {
      socket.disconnects += 1;
      socket.connected = false;
    },
    emits: Emits,
    emitted: (Event) => Emits.filter((E) => E[0] === Event),
    trigger: (Event, ...Args) => {
      const Handler = Handlers.get(Event);
      return Handler ? Handler(...Args) : undefined;
    },
  };
  return socket;
}

async function boot(t, { trust = null, probe = true } = {}) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-transport-'));
  const TrustModule = loadWithMocks(SERVER_TRUST, {
    '../Logger': loggerStub,
    '../AppData': { Manager: { GetProfileDirectory: () => Dir, Initialize: () => {} } },
  });
  const Trust = TrustModule.Manager;
  const state = { probe, probes: [] };
  Trust.Probe = async (...Args) => {
    state.probes.push(Args);
    return typeof state.probe === 'function' ? state.probe(...Args) : state.probe;
  };
  if (trust) {
    Trust.Pin({ Certificate: trust.Certificate || SERVER.Certificate, Required: false });
    if (trust.Required) Trust.SetRequired(true);
    if (trust.Suspended) Trust.Suspend();
  }

  const sockets = [];
  const broadcasts = [];
  const capabilityCallbacks = [];
  const downloads = [];
  const behaviour = { ackHandoff: true, launchConfig: (Ack) => Ack(null) };
  const OriginalSetInterval = global.setInterval;
  global.setInterval = () => ({});

  let Manager;
  try {
    ({ Manager } = loadWithMocks(MAIN_CLIENT, {
      '../Logger': loggerStub,
      '../ServerTrust': TrustModule,
      '../Terminal': createNoTerminal(),
      'socket.io-client': {
        io: (url, options) => {
          const socket = createSocket(url, options, behaviour);
          sockets.push(socket);
          return socket;
        },
      },
      '../Broadcast': {
        Manager: { emit: (Event, ...Args) => broadcasts.push([Event, ...Args]), on: () => {} },
      },
      '../OS': {
        Manager: {
          Hostname: 'foh-01',
          OperatingSystem: 'macOS',
          GetVitals: async () => ({}),
          GetMacAddresses: async () => [null, {}],
          GetNetworkInterfaces: async () => [null, []],
          GetLocalIPv4Addresses: () => [],
        },
      },
      '../Config': { Config: { Application: { Version: '3.32.0' } } },
      '../USBMonitor': {
        Manager: {
          GetUSBDevices: async () => [null, []],
          OnUSBConnect: () => {},
          OnUSBDisconnect: () => {},
        },
      },
      '../DisplayMonitor': {
        Manager: { GetDisplays: async () => [null, []], OnDisplayChange: () => {} },
      },
      '../ScriptManager': {
        Manager: {
          SetScripts: async () => {},
          DownloadScripts: async (...Args) => {
            downloads.push(Args);
          },
          DeleteScripts: async () => {},
          GetLastAppliedDeploymentFingerprint: async () => 'fp',
          Execute: async (...Args) =>
            behaviour.execute ? behaviour.execute(...Args) : [null, true],
        },
      },
      // Not the real one: on Windows that writes to the account the tests run in.
      '../Variables': {
        Manager: {
          Set: async (...Args) => behaviour.variables?.(...Args),
          Clear: async () => {},
          Adopt: () => null,
        },
      },
      '../ServerCapabilities': {
        Manager: {
          Probe: (Socket, OnAnswer) => capabilityCallbacks.push({ Socket, OnAnswer }),
          Reset: () => {},
          SupportsDeltas: () => false,
          SupportsExecutionOutput: () => false,
        },
      },
      '../ProcessMonitor': { Manager: { Start: async () => {}, Stop: async () => {} } },
      '../AudioMonitor': {
        Manager: { Start: async () => {}, Stop: () => {}, RequestSample: () => {} },
      },
      '../PowerMonitor': { Manager: { Start: async () => {}, Stop: () => {}, Dispose: () => {} } },
      '../TemperatureMonitor': {
        Manager: { Start: async () => {}, Stop: () => {}, Dispose: () => {} },
      },
      '../StorageMonitor': {
        Manager: { Start: async () => {}, Stop: () => {}, RequestSample: () => {} },
      },
      '../NetworkMonitor': { Manager: { Start: async () => {}, Stop: async () => {} } },
      // Yields to the event loop instead of sleeping, so a wait loop still lets
      // the test get a word in.
      '../Utils': { ...REAL_UTILS, Wait: tick },
      '../ProfileManager': {
        Manager: { GetProfile: async () => ({ Server: { ServerIdentity: 'server-token' } }) },
      },
    }));
    await Manager.Init('client-uuid', IP, PORT);
  } finally {
    global.setInterval = OriginalSetInterval;
  }

  t.after(async () => {
    await Manager.Terminate();
    fs.rmSync(Dir, { recursive: true, force: true });
  });

  const current = () => sockets[sockets.length - 1];
  /** The newest socket connects, and the server answers the capability probe. */
  const connect = async (capabilities) => {
    const socket = current();
    await socket.trigger('connect');
    if (capabilities !== undefined) {
      const Asked = capabilityCallbacks.filter((c) => c.Socket === socket).pop();
      assert.ok(Asked, 'the client asked for capabilities');
      Asked.OnAnswer(capabilities);
    }
    await settle();
    return socket;
  };
  const status = () => broadcasts.filter((b) => b[0] === 'MainClientConnectionStatus').pop()[1];
  const launched = () => broadcasts.filter((b) => b[0] === 'RunLaunchAction');
  return {
    Manager,
    Trust,
    sockets,
    current,
    connect,
    state,
    behaviour,
    status,
    downloads,
    launched,
  };
}

// --- Starting ----------------------------------------------------------------------

test('without a pin the client connects exactly as it always has', async (t) => {
  const H = await boot(t);
  assert.equal(H.sockets.length, 1);
  const { url, options } = H.current();
  assert.equal(url, `http://${IP}:${PORT}`);
  assert.deepEqual(Object.keys(options).sort(), ['autoConnect', 'query', 'transports']);
  assert.deepEqual(options.query, {
    UUID: 'client-uuid',
    Adopted: true,
    ExpectedServerIdentity: 'server-token',
  });
  await H.connect();
  assert.equal(H.status().Encrypted, false);
});

test('with a pin it connects over TLS, held to the pin, presenting its key', async (t) => {
  const H = await boot(t, { trust: {} });
  const { url, options } = H.current();
  assert.equal(url, `https://${IP}:${PORT}`);
  assert.deepEqual(options.ca, [SERVER.Certificate]);
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(typeof options.checkServerIdentity, 'function');
  assert.deepEqual(options.auth, { ClientKey: H.Trust.Get().ClientKey });
  // The key is not in the query string, which is sent before TLS could hide it
  // on a plain connection and is logged by proxies.
  assert.equal(JSON.stringify(options.query).includes(H.Trust.Get().ClientKey), false);
  await H.connect();
  assert.equal(H.status().Encrypted, true);
});

test('a pin the server suspended (encryption switched off) starts on plain HTTP', async (t) => {
  const H = await boot(t, { trust: { Suspended: true } });
  assert.equal(H.current().url, `http://${IP}:${PORT}`);
  assert.equal(H.current().options.auth, undefined);
});

// --- Moving to TLS -----------------------------------------------------------------

test('a server that offers its certificate is pinned, checked, and switched to', async (t) => {
  const H = await boot(t);
  const plain = await H.connect({ Deltas: true, ExecutionOutput: true, Secure: OFFER });

  assert.equal(
    H.state.probes.length,
    1,
    'TLS is checked before the working connection is given up'
  );
  assert.deepEqual(H.state.probes[0].slice(0, 2), [IP, PORT]);
  const Trust = H.Trust.Get();
  assert.equal(Trust.Certificate, SERVER.Certificate);
  assert.equal(Trust.ServerIdentity, 'server-token');
  // The server is told the gap is a changeover, on the old connection.
  assert.equal(plain.emitted('SecureHandoff').length, 1);
  assert.equal(plain.disconnects, 1);

  assert.equal(H.sockets.length, 2);
  assert.equal(H.current().url, `https://${IP}:${PORT}`);
  assert.deepEqual(H.current().options.auth, { ClientKey: Trust.ClientKey });
  await H.connect({ Deltas: true, ExecutionOutput: true, Secure: OFFER });
  assert.equal(H.status().Encrypted, true);
  assert.equal(H.sockets.length, 2, 'and it stays there');
});

test('an older server (no offer) leaves everything as it was', async (t) => {
  const H = await boot(t);
  await H.connect({ Deltas: true, ExecutionOutput: true });
  assert.equal(H.sockets.length, 1);
  assert.equal(H.state.probes.length, 0);
  assert.equal(H.Trust.Get(), null);
});

test('an offer that does not answer TLS is not pinned, and not retried at once', async (t) => {
  const H = await boot(t, { probe: false });
  const socket = await H.connect({ Deltas: true, ExecutionOutput: true, Secure: OFFER });
  assert.equal(H.Trust.Get(), null, 'nothing is saved for a certificate that was never verified');
  assert.equal(H.sockets.length, 1);
  assert.equal(socket.emitted('SecureHandoff').length, 0);

  // The server repeats its offer (a policy push): still inside the back-off.
  H.state.probe = true;
  await socket.trigger('SecurePolicy', OFFER);
  await settle();
  assert.equal(H.state.probes.length, 1);
  assert.equal(H.sockets.length, 1);
});

test('the switch waits for work in progress on the old connection', async (t) => {
  const H = await boot(t);
  // The run-on-launch sequence is waiting on the server's answer.
  let answerLaunchConfig;
  H.behaviour.launchConfig = (Ack) => (answerLaunchConfig = Ack);
  const plain = await H.connect({ Deltas: true, ExecutionOutput: true, Secure: OFFER });

  assert.ok(H.Trust.Get(), 'pinned straight away');
  assert.equal(H.sockets.length, 1, 'but the connection is not swapped under the launch sequence');
  assert.equal(plain.emitted('SecureHandoff').length, 0);

  answerLaunchConfig(null);
  await settle(12);
  assert.equal(H.sockets.length, 2);
  assert.equal(H.current().url, `https://${IP}:${PORT}`);
});

test('a script still running holds the switch back until it has finished', async (t) => {
  const H = await boot(t);
  const plain = await H.connect({ Deltas: true, ExecutionOutput: true });

  let finish;
  H.behaviour.execute = () => new Promise((resolve) => (finish = resolve));
  const Running = plain.trigger('ExecuteScript', 'req-1', 'script-1', {});
  await settle();

  // The offer arrives mid-run.
  await plain.trigger('SecurePolicy', OFFER);
  await settle(12);
  assert.equal(H.sockets.length, 1, 'the result has to go back on this connection');
  assert.equal(plain.connected, true);

  finish([null, true]);
  await Running;
  await settle(12);
  // The result went out on the old connection, and only then was it replaced.
  const Events = plain.emits.map((E) => E[0]);
  assert.ok(Events.includes('ScriptExecutionResponse'));
  assert.ok(Events.indexOf('ScriptExecutionResponse') < Events.indexOf('SecureHandoff'));
  assert.equal(H.sockets.length, 2);
  assert.equal(H.current().url, `https://${IP}:${PORT}`);
});

test('scripts asked for on a connection that is gone do not hold the switch back', async (t) => {
  for (const Gone of ['dropped', 'replaced']) {
    const H = await boot(t);
    H.behaviour.holdScripts = true; // the catalog never comes
    const first = await H.connect({ Deltas: true, ExecutionOutput: true });
    first.trigger('UpdateScripts', 'req-1');
    await first.trigger('SecurePolicy', OFFER);
    await settle(12);
    assert.equal(first.emitted('SecureHandoff').length, 0, 'it waits while the answer can come');

    if (Gone === 'dropped') await first.trigger('disconnect');
    else await H.Manager.Init('client-uuid', IP, PORT);
    const second = await H.connect({ Deltas: true, ExecutionOutput: true, Secure: OFFER });
    await settle(12);
    assert.equal(second.emitted('SecureHandoff').length, Gone === 'dropped' ? 1 : 0, Gone);
    assert.equal(H.current().url, `https://${IP}:${PORT}`, Gone);
  }
});

test('if the handoff is never acknowledged the client switches anyway', async (t) => {
  // An announcement is a courtesy to the server, not a condition.
  const H = await boot(t);
  H.behaviour.ackHandoff = false;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await H.connect({ Deltas: true, ExecutionOutput: true, Secure: OFFER });
  assert.equal(H.sockets.length, 1);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(H.sockets.length, 2);
});

test('an offer that arrives for a connection already replaced is ignored', async (t) => {
  const H = await boot(t);
  const first = await H.connect({ Deltas: true, ExecutionOutput: true });
  await H.Manager.Init('client-uuid', IP, PORT);
  assert.equal(H.sockets.length, 2);
  await first.trigger('SecurePolicy', OFFER);
  await settle();
  assert.equal(H.state.probes.length, 0);
  assert.equal(H.Trust.Get(), null);
});

// --- Falling back ------------------------------------------------------------------

test('TLS failing against a reachable server never sends a pinned client to plain HTTP', async (t) => {
  // Something answers at the server's address, but not with the pinned
  // certificate: a replaced server machine, another server, or someone in the
  // way. On plain HTTP any of them could take this client over, so it stays
  // where it is however long that lasts, and says why in the log, once.
  const H = await boot(t, { trust: {} });
  const secure = H.current();
  for (let i = 0; i < 30; i += 1) await secure.trigger('connect_error', ERRORS.notTls);
  await settle();

  assert.equal(H.sockets.length, 1);
  assert.equal(H.current().url, `https://${IP}:${PORT}`);
  assert.ok(H.Trust.Get(), 'the pin is kept');
  assert.equal(H.Trust.Get().Suspended, false);
});

test('a server that is simply not there does not change the transport', async (t) => {
  const H = await boot(t, { trust: {} });
  const secure = H.current();
  for (let i = 0; i < 20; i += 1) {
    await secure.trigger('connect_error', i % 2 ? ERRORS.refused : ERRORS.timeout);
  }
  await settle();
  assert.equal(H.sockets.length, 1);
  assert.equal(H.current().url, `https://${IP}:${PORT}`);
});

test('a successful connection in between resets the failure count', async (t) => {
  const H = await boot(t, { trust: {} });
  const secure = H.current();
  await secure.trigger('connect_error', ERRORS.notTls);
  await secure.trigger('connect', undefined);
  await secure.trigger('connect_error', ERRORS.notTls);
  await settle();
  assert.equal(H.sockets.length, 1, 'a successful connection in between resets the count');
});

test('a client told encryption is required never falls back', async (t) => {
  const H = await boot(t, { trust: { Required: true } });
  const secure = H.current();
  for (let i = 0; i < 30; i += 1) await secure.trigger('connect_error', ERRORS.notTls);
  await settle();
  assert.equal(H.sockets.length, 1);
  assert.equal(H.current().url, `https://${IP}:${PORT}`);
});

// --- What the server says over TLS -------------------------------------------------

test('over TLS the server is believed when it says encryption is required', async (t) => {
  const H = await boot(t, { trust: {} });
  await H.connect({ Deltas: true, ExecutionOutput: true, Secure: { ...OFFER, Required: true } });
  assert.equal(H.Trust.Get().Required, true);
  // And when it later relaxes it.
  await H.current().trigger('SecurePolicy', OFFER);
  assert.equal(H.Trust.Get().Required, false);
  assert.equal(H.sockets.length, 1);
});

test('over plain HTTP nobody can make the client require encryption', async (t) => {
  const H = await boot(t, { probe: false });
  await H.connect({ Deltas: true, ExecutionOutput: true, Secure: { ...OFFER, Required: true } });
  assert.equal(H.Trust.Get(), null);
});

test('when the server switches encryption off, the client steps down to plain HTTP', async (t) => {
  const H = await boot(t, { trust: { Required: true } });
  const secure = await H.connect({ Deltas: true, ExecutionOutput: true });
  await secure.trigger('SecurePolicy', { ...OFFER, Disabled: true });
  await settle();

  assert.equal(H.Trust.Get().Suspended, true);
  assert.equal(H.Trust.Get().Required, false);
  assert.equal(secure.emitted('SecureHandoff').length, 1);
  assert.equal(H.sockets.length, 2);
  assert.equal(H.current().url, `http://${IP}:${PORT}`);

  // Switched back on: the plain connection is offered the certificate again.
  await H.connect({ Deltas: true, ExecutionOutput: true, Secure: OFFER });
  assert.equal(H.sockets.length, 3);
  assert.equal(H.current().url, `https://${IP}:${PORT}`);
  assert.equal(H.Trust.Get().Suspended, false);
});

test('"switched off" said over plain HTTP changes nothing', async (t) => {
  const H = await boot(t, { trust: { Suspended: true } });
  const Before = H.Trust.Get();
  await H.connect({ Deltas: true, ExecutionOutput: true, Secure: { ...OFFER, Disabled: true } });
  assert.deepEqual(H.Trust.Get(), Before);
  assert.equal(H.sockets.length, 1);
});

test('a server announcing a new certificate over TLS is re-pinned with the same key', async (t) => {
  const H = await boot(t, { trust: {} });
  const Key = H.Trust.Get().ClientKey;
  await H.connect({
    Deltas: true,
    ExecutionOutput: true,
    Secure: { Certificate: OTHER.Certificate, Required: false },
  });
  assert.equal(H.Trust.Get().Certificate, OTHER.Certificate);
  assert.equal(H.Trust.Get().ClientKey, Key);
  assert.equal(H.sockets.length, 1, 'this connection is already verified; no reconnect');
});

// --- Script files ------------------------------------------------------------------

test('scripts are fetched from the pinned server on TLS, and as before on plain', async (t) => {
  const Secure = await boot(t, { trust: {} });
  const secureSocket = await Secure.connect({ Deltas: true, ExecutionOutput: true });
  await secureSocket.trigger('UpdateScripts', 'req-1');
  await settle();
  assert.equal(Secure.downloads.length, 1);
  assert.deepEqual(Secure.downloads[0].slice(0, 2), [IP, PORT]);
  assert.equal(Secure.downloads[0][3].Trust.Certificate, SERVER.Certificate);

  const Plain = await boot(t);
  const plainSocket = await Plain.connect({ Deltas: true, ExecutionOutput: true });
  await plainSocket.trigger('UpdateScripts', 'req-2');
  await settle();
  // Exactly the three arguments it has always been called with.
  assert.equal(Plain.downloads[0].length, 3);
});

// --- Run on launch -------------------------------------------------------------------

const LAUNCH = { ScriptID: 'show-start', DelaySeconds: 0 };

test('run on launch runs, once, when the first connection holds', async (t) => {
  const H = await boot(t);
  H.behaviour.launchConfig = (Ack) => Ack(LAUNCH);
  const socket = await H.connect({ Deltas: true, ExecutionOutput: true });
  await settle(20);
  assert.equal(H.launched().length, 1);
  await socket.trigger('disconnect');
  await H.connect({ Deltas: true, ExecutionOutput: true });
  await settle(20);
  assert.equal(H.launched().length, 1, 'a reconnection must not run it again');
});

test('run on launch does not wait for the variables to be in the Windows environment', async (t) => {
  const H = await boot(t);
  H.behaviour.variables = () => new Promise(() => {}); // a window that does not answer
  H.behaviour.launchConfig = (Ack) => Ack(LAUNCH);
  await H.connect({ Deltas: true, ExecutionOutput: true });
  await settle(20);
  assert.equal(H.launched().length, 1);
});

test('run on launch survives a first connection that drops before the answer', async (t) => {
  const H = await boot(t);
  H.behaviour.launchConfig = () => {}; // the link drops before the server answers
  const socket = await H.connect({ Deltas: true, ExecutionOutput: true });
  await socket.trigger('disconnect');
  H.behaviour.launchConfig = (Ack) => Ack(LAUNCH);
  await H.connect({ Deltas: true, ExecutionOutput: true });
  await settle(20);
  assert.equal(H.launched().length, 1, 'the launch script never ran');
});

test('run on launch survives being refused for encryption, and the switch is prompt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const H = await boot(t);
  // "Encryption: Required" and this client never pinned: the server serves the
  // capabilities (with its offer) and nothing else.
  H.behaviour.launchConfig = () => {};
  // As RegisterOfferOnly answers it.
  await H.connect({ Deltas: false, ExecutionOutput: false, Secure: { ...OFFER, Required: true } });
  let Waited = 0;
  for (; Waited < 90 && H.sockets.length === 1; Waited += 1) {
    t.mock.timers.tick(1000);
    await settle();
  }
  H.behaviour.launchConfig = (Ack) => Ack(LAUNCH);
  await H.connect({ Deltas: true, ExecutionOutput: true });
  await settle(20);
  assert.equal(H.launched().length, 1, 'the launch script never ran');
  assert.ok(Waited <= 2, `stayed refused for ${Waited} s`);
});

test('refused until it encrypts, it switches at once and still runs its launch script', async (t) => {
  const H = await boot(t);
  const Asked = [];
  H.behaviour.launchConfig = (Ack) => Asked.push(Ack); // never answered on plain
  await H.connect({
    Deltas: false,
    ExecutionOutput: false,
    Secure: { ...OFFER, Required: true },
  });
  await settle(40);
  assert.equal(H.sockets.length, 2, 'the switch does not wait for an answer that never comes');
  assert.equal(H.current().url, `https://${IP}:${PORT}`);
  await H.connect({ Deltas: true, ExecutionOutput: true });
  await settle(20);
  assert.equal(
    H.current().emitted('GetLaunchConfig').length,
    1,
    'the launch script is asked for again on the connection that is let in'
  );
});

test('run on launch survives a link that drops after the settings and before the scripts', async (t) => {
  const H = await boot(t);
  H.behaviour.launchConfig = (Ack) => {
    H.behaviour.holdScripts = true; // the launch sequence's own request is next
    Ack(LAUNCH);
  };
  const socket = await H.connect({ Deltas: true, ExecutionOutput: true });
  await settle(20);
  assert.equal(H.launched().length, 0);
  await socket.trigger('disconnect');
  H.behaviour.holdScripts = false;
  H.behaviour.launchConfig = (Ack) => Ack(LAUNCH);
  await H.connect({ Deltas: true, ExecutionOutput: true });
  await settle(20);
  assert.equal(H.launched().length, 1);
});

test('a slow answer to the launch settings on a connection that holds still counts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const H = await boot(t);
  let Answer;
  H.behaviour.launchConfig = (Ack) => (Answer = Ack);
  await H.connect({ Deltas: true, ExecutionOutput: true });
  t.mock.timers.tick(30_000);
  await settle();
  Answer(LAUNCH);
  await settle(20);
  assert.equal(H.launched().length, 1);
});

test('a pin that cannot be saved is tried again, not given up on', async (t) => {
  const H = await boot(t);
  const Save = H.Trust.Save;
  let Failed = 0;
  H.Trust.Save = () => {
    Failed += 1;
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  };
  // The back-off is measured on performance.now(), so that has to move as well.
  let Ahead = 0;
  const Now = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => Now() + Ahead);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await H.connect({ Secure: { ...OFFER, Required: true } });
  assert.equal(Failed, 1);
  H.Trust.Save = Save;
  for (let i = 0; i < 40; i += 1) {
    Ahead += 61_000;
    t.mock.timers.tick(61_000);
    await settle();
  }
  assert.ok(
    H.state.probes.length > 1,
    `probes: ${H.state.probes.length}, sockets: ${H.sockets.length}`
  );
});

test('an offer on a new connection is not lost to a check still running for the old one', async (t) => {
  const H = await boot(t);
  let Answer;
  H.state.probe = () => new Promise((r) => (Answer = r));
  await H.connect({ Secure: OFFER });
  await H.Manager.Init('client-uuid', IP, PORT); // the service restarted meanwhile
  H.state.probe = true;
  await H.connect({ Secure: OFFER });
  Answer(false);
  await settle(20);
  assert.equal(H.current().url, `https://${IP}:${PORT}`);
});
