const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  loadWithMocks,
  createSilentLogger,
  createNoServerTrust,
  createNoTerminal,
  createNoElevation,
} = require('./test-helpers');

// Covers how src/Modules/MainClient wires administrator rights to the server
// connection: when the server is told whether this machine can run things as
// administrator, what a run is passed about it, and how a Live Terminal the
// helper starts is answered. The Elevation, Terminal and ScriptManager modules
// are recording stand-ins here.

const MAIN_CLIENT = path.join(__dirname, '..', 'dist', 'Modules', 'MainClient', 'index.js');
const REAL_UTILS = require(path.join(__dirname, '..', 'dist', 'Modules', 'Utils', 'index.js'));

const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (turns = 6) => {
  for (let i = 0; i < turns; i += 1) await tick();
};

function createSocket() {
  const Handlers = new Map();
  const Emits = [];
  const socket = {
    connected: true,
    volatile: { emit: () => {} },
    on: (Event, Callback) => Handlers.set(Event, Callback),
    emit(Event, ...Args) {
      Emits.push([Event, ...Args]);
      const Last = Args[Args.length - 1];
      if (typeof Last === 'function' && Event === 'GetScripts') Last([]);
      if (typeof Last === 'function' && Event === 'GetLaunchConfig') Last(null);
      return true;
    },
    disconnect() {
      socket.connected = false;
    },
    emitted: (Event) => Emits.filter((E) => E[0] === Event),
    trigger: (Event, ...Args) => Handlers.get(Event)?.(...Args),
    handles: (Event) => Handlers.has(Event),
  };
  return socket;
}

const PINNED = { Certificate: 'pem', ClientKey: 'key', Required: false, Suspended: false };

async function boot({ secure = true, terminal = {}, elevation = {}, scripts = {} } = {}) {
  const sockets = [];
  const probes = [];
  const broadcast = new EventEmitter();
  const Terminal = createNoTerminal({
    Availability: (Encrypted) => ({
      Available: Encrypted,
      Reason: Encrypted ? null : 'unencrypted',
      Shells: Encrypted ? [{ ID: 'zsh', Label: 'zsh' }] : [],
    }),
    ...terminal,
  });
  const Elevation = createNoElevation({
    Availability: (Encrypted) =>
      Encrypted
        ? { Available: true, Reason: null, Mode: 'helper' }
        : { Available: false, Reason: 'unencrypted', Mode: null },
    ...elevation,
  });
  const Scripts = { set: [], executed: [] };
  const monitor = {
    Start: async () => {},
    Stop: () => {},
    Dispose: () => {},
    RequestSample: () => {},
  };
  const OriginalSetInterval = global.setInterval;
  global.setInterval = () => ({});
  let Manager;
  try {
    ({ Manager } = loadWithMocks(MAIN_CLIENT, {
      '../Logger': { CreateLogger: () => createSilentLogger() },
      '../ServerTrust': createNoServerTrust(secure ? { Get: () => PINNED } : {}),
      '../Terminal': Terminal,
      '../Elevation': Elevation,
      'socket.io-client': {
        io: (url) => {
          const socket = createSocket();
          socket.url = url;
          sockets.push(socket);
          return socket;
        },
      },
      '../Broadcast': { Manager: broadcast },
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
          SetScripts: async (...Args) => {
            Scripts.set.push(Args);
          },
          DownloadScripts: async () => {},
          DeleteScripts: async () => {},
          GetLastAppliedDeploymentFingerprint: async () => 'fp',
          Execute: async (...Args) => {
            Scripts.executed.push(Args);
            return [null, true];
          },
          UseConnection: (Probe, Resync) => {
            Scripts.probe = Probe;
            Scripts.resync = Resync;
          },
          ...scripts,
        },
      },
      '../ServerCapabilities': {
        Manager: {
          Probe: (Socket, OnAnswer) => probes.push(OnAnswer),
          Reset: () => {},
          SupportsDeltas: () => false,
          SupportsExecutionOutput: () => false,
        },
      },
      '../ProcessMonitor': { Manager: monitor },
      '../AudioMonitor': { Manager: monitor },
      '../PowerMonitor': { Manager: monitor },
      '../TemperatureMonitor': { Manager: monitor },
      '../StorageMonitor': { Manager: monitor },
      '../NetworkMonitor': { Manager: monitor },
      '../Utils': { ...REAL_UTILS, Wait: tick },
      '../ProfileManager': {
        Manager: { GetProfile: async () => ({ Server: { ServerIdentity: 'server-token' } }) },
      },
    }));
    await Manager.Init('client-uuid', '10.0.0.10', 3000);
  } finally {
    global.setInterval = OriginalSetInterval;
  }
  const socket = sockets[0];
  socket.trigger('connect');
  await settle();
  return { Manager, socket, sockets, probes, broadcast, Terminal, Elevation, Scripts };
}

const AVAILABLE = { Available: true, Reason: null, Mode: 'helper' };

// --- Telling the server ---------------------------------------------------------

test('a server that can ask for it is told whether this machine can run as administrator', async () => {
  const { socket, probes } = await boot();
  assert.deepEqual(
    socket.emitted('ElevationAvailability'),
    [],
    'not before the server says it knows'
  );
  probes[0]({ Deltas: true, Terminal: true, Elevation: true });
  assert.deepEqual(socket.emitted('ElevationAvailability'), [['ElevationAvailability', AVAILABLE]]);
});

test('an older server never hears of it', async () => {
  const { socket, probes, broadcast } = await boot();
  probes[0]({ Deltas: true, ExecutionOutput: true, Terminal: true });
  broadcast.emit('ElevationChanged');
  assert.deepEqual(socket.emitted('ElevationAvailability'), []);
  // So is one that answers with nothing it supports.
  const Bare = await boot();
  Bare.probes[0]({});
  assert.deepEqual(Bare.socket.emitted('ElevationAvailability'), []);
});

test('on a plain connection the answer is asked for as unencrypted', async () => {
  const { socket, probes } = await boot({ secure: false });
  assert.match(socket.url, /^http:/);
  probes[0]({ Elevation: true });
  assert.deepEqual(socket.emitted('ElevationAvailability'), [
    ['ElevationAvailability', { Available: false, Reason: 'unencrypted', Mode: null }],
  ]);
});

test('installing or removing the helper tells the server at once, and its list of shells with it', async () => {
  let Answer = { Available: false, Reason: 'not-installed', Mode: null };
  const { socket, probes, broadcast } = await boot({
    elevation: { Availability: () => Answer },
  });
  probes[0]({ Terminal: true, Elevation: true });
  assert.equal(socket.emitted('ElevationAvailability').length, 1);
  assert.equal(socket.emitted('TerminalAvailability').length, 1);

  Answer = AVAILABLE;
  broadcast.emit('ElevationChanged');
  assert.deepEqual(socket.emitted('ElevationAvailability').at(-1), [
    'ElevationAvailability',
    AVAILABLE,
  ]);
  // The administrator's shell comes and goes with the helper.
  assert.equal(socket.emitted('TerminalAvailability').length, 2);
});

test('nothing is reported to a connection that has gone', async () => {
  const { socket, probes, broadcast } = await boot();
  probes[0]({ Elevation: true });
  socket.connected = false;
  socket.trigger('disconnect');
  broadcast.emit('ElevationChanged');
  assert.equal(socket.emitted('ElevationAvailability').length, 1);
});

// --- The catalog ------------------------------------------------------------------

test('the catalog is trusted to say what runs as administrator only when it arrived encrypted', async () => {
  const Encrypted = await boot();
  assert.deepEqual(Encrypted.Scripts.set, [[[], { Trusted: true }]]);
  const Plain = await boot({ secure: false });
  assert.deepEqual(Plain.Scripts.set, [[[], { Trusted: false }]]);
});

// --- A run --------------------------------------------------------------------------

const optionsOf = (Scripts) => Scripts.executed.map((Args) => Args[5]);

test('the script runner can ask whether the connection is encrypted, as it is at that moment', async () => {
  // Nothing is run as administrator unless it is: asked for every run,
  // whoever started it (the server, the tray, run on launch).
  const { Manager, socket, sockets, Scripts } = await boot();
  assert.equal(typeof Scripts.probe, 'function');
  assert.equal(Scripts.probe(), true);
  assert.equal(Manager.IsEncrypted(), true);

  // Down is not encrypted.
  socket.connected = false;
  assert.equal(Scripts.probe(), false);
  socket.connected = true;
  assert.equal(Scripts.probe(), true);

  // Replaced by a plain connection (TLS failing, or encryption switched off
  // at the server): what was true of the old one is not true of this one.
  await Manager.ConnectVia('client-uuid', '10.0.0.10', 3000, 'plain');
  assert.equal(sockets.length, 2);
  assert.match(sockets[1].url, /^http:/);
  assert.equal(Scripts.probe(), false);
  assert.equal(Manager.IsEncrypted(), false);

  // And back.
  await Manager.ConnectVia('client-uuid', '10.0.0.10', 3000, 'secure');
  assert.match(sockets[2].url, /^https:/);
  assert.equal(Scripts.probe(), true);

  await Manager.Terminate();
  assert.equal(Scripts.probe(), false);
});

test('the script runner can have the scripts fetched again, from the pinned server', async () => {
  // What it does when a script about to run as administrator is not what the
  // server has: the catalog as it is now, then the files, as Deploy Scripts does.
  const Downloads = [];
  const { Manager, socket, Scripts } = await boot({
    scripts: {
      DownloadScripts: async (...Args) => {
        Downloads.push(Args);
      },
    },
  });
  assert.equal(typeof Scripts.resync, 'function');
  Downloads.length = 0;
  const Asked = socket.emitted('GetScripts').length;
  await Scripts.resync();
  assert.equal(socket.emitted('GetScripts').length, Asked + 1);
  assert.deepEqual(Downloads, [['10.0.0.10', 3000, [], { Trust: PINNED }]]);

  // A deploy that fails is the sync failing, with its reason.
  const Failing = await boot({
    scripts: {
      DownloadScripts: async () => {
        throw new Error('checksum mismatch');
      },
    },
  });
  await assert.rejects(Failing.Scripts.resync(), { message: 'checksum mismatch' });

  // Nothing to fetch from while the connection is down, or gone.
  socket.connected = false;
  await assert.rejects(Scripts.resync(), { message: 'not connected to the server' });
  socket.connected = true;
  await Manager.Terminate();
  await assert.rejects(Scripts.resync(), { message: 'not connected to the server' });
});

test('a plain connection is never an encrypted one, connected or not', async () => {
  const { Manager, socket, Scripts } = await boot({ secure: false });
  assert.match(socket.url, /^http:/);
  assert.equal(Scripts.probe(), false);
  assert.equal(Manager.IsEncrypted(), false);
});

test("a run is passed the server's word on administrator rights, and how it arrived", async () => {
  const { socket, Scripts } = await boot();
  await socket.trigger('ExecuteScript', 'r1', 'script-1', {}, { Elevated: true });
  await socket.trigger('ExecuteScript', 'r2', 'script-1', {}, { Elevated: false });
  assert.deepEqual(optionsOf(Scripts), [
    { Elevated: true, Encrypted: true },
    { Elevated: false, Encrypted: true },
  ]);
  assert.deepEqual(
    Scripts.executed.map((Args) => [Args[0], Args[1]]),
    [
      ['r1', 'script-1'],
      ['r2', 'script-1'],
    ]
  );
  assert.deepEqual(socket.emitted('ScriptExecutionResponse'), [
    ['ScriptExecutionResponse', 'r1', null, true],
    ['ScriptExecutionResponse', 'r2', null, true],
  ]);
});

test('a server that says nothing about it is passed on as having said nothing', async () => {
  const { socket, Scripts } = await boot();
  // A server that predates the setting sends three arguments...
  await socket.trigger('ExecuteScript', 'r1', 'script-1', {});
  // ...and nothing but a plain true or false is an answer.
  for (const Odd of [null, 'yes', 1, [], {}, { Elevated: 'true' }, { Elevated: 1 }]) {
    await socket.trigger('ExecuteScript', 'r2', 'script-1', {}, Odd);
  }
  assert.ok(Scripts.executed.length === 8);
  for (const Options of optionsOf(Scripts)) {
    assert.deepEqual(Options, { Elevated: null, Encrypted: true });
  }
});

test('on a plain connection a run is passed on as unencrypted, whatever it asks for', async () => {
  const { socket, Scripts } = await boot({ secure: false });
  await socket.trigger('ExecuteScript', 'r1', 'script-1', {}, { Elevated: true });
  assert.deepEqual(optionsOf(Scripts), [{ Elevated: true, Encrypted: false }]);
});

test('a run that is refused goes back to the server as a failure with the reason', async () => {
  const Reason =
    'This script is set to run as administrator, and the administrator helper is not installed on this client.';
  const { socket } = await boot({ scripts: { Execute: async () => [Reason, false] } });
  await socket.trigger('ExecuteScript', 'r1', 'script-1', {}, { Elevated: true });
  assert.deepEqual(socket.emitted('ScriptExecutionResponse'), [
    ['ScriptExecutionResponse', 'r1', Reason, null],
  ]);
});

// --- A Live Terminal the helper starts ---------------------------------------------

test('a terminal the helper starts is answered once it is running', async () => {
  let Started;
  const { socket } = await boot({
    terminal: {
      Open: () =>
        new Promise((Resolve) => {
          Started = Resolve;
        }),
    },
  });
  let Answer = null;
  socket.trigger('TerminalOpen', { SessionID: 't1', Shell: 'administrator' }, (Result) => {
    Answer = Result;
  });
  await settle();
  assert.equal(Answer, null, 'not before the helper has the shell running');
  const Shell = { ID: 'administrator', Label: 'Administrator', Elevated: true };
  Started({ Ok: true, Shell });
  await settle();
  assert.deepEqual(Answer, { Ok: true, Shell });
});

test('a terminal the helper could not start is answered with the reason', async () => {
  const { socket } = await boot({
    terminal: { Open: () => Promise.reject(new Error('the helper did not connect')) },
  });
  let Answer = null;
  socket.trigger('TerminalOpen', { SessionID: 't1', Shell: 'administrator' }, (Result) => {
    Answer = Result;
  });
  await settle();
  assert.deepEqual(Answer, { Ok: false, Error: 'the helper did not connect' });

  // And one that throws outright is answered the same way.
  const Thrown = await boot({
    terminal: {
      Open: () => {
        throw new Error('no pseudo-terminal');
      },
    },
  });
  let Second = null;
  Thrown.socket.trigger('TerminalOpen', { SessionID: 't1' }, (Result) => {
    Second = Result;
  });
  assert.deepEqual(Second, { Ok: false, Error: 'no pseudo-terminal' });
});

// --- Run on Launch ------------------------------------------------------------------

test('a run-on-launch script that could not be started is reported once', async () => {
  const Failure = { ScriptID: 'open-show', Error: 'No administrator helper here.' };
  const { socket, probes, broadcast } = await boot();
  probes[0]({ Elevation: true });
  assert.deepEqual(socket.emitted('LaunchScriptFailed'), []);
  broadcast.emit('LaunchScriptFailed', Failure);
  assert.deepEqual(socket.emitted('LaunchScriptFailed'), [['LaunchScriptFailed', Failure]]);

  // The connection dropping and coming back does not say it again.
  socket.trigger('disconnect');
  socket.trigger('connect');
  await settle();
  probes.at(-1)({ Elevation: true });
  assert.equal(socket.emitted('LaunchScriptFailed').length, 1);
});

test('with no connection it is kept, and reported on the next one', async () => {
  // Being without one is itself why a script that runs as administrator is refused.
  const Failure = { ScriptID: 'open-show', Error: 'It needs an encrypted connection.' };
  const { socket, probes, broadcast } = await boot();
  socket.connected = false;
  socket.trigger('disconnect');
  broadcast.emit('LaunchScriptFailed', Failure);
  assert.deepEqual(socket.emitted('LaunchScriptFailed'), []);

  socket.connected = true;
  socket.trigger('connect');
  await settle();
  assert.deepEqual(socket.emitted('LaunchScriptFailed'), [], 'not before the server has answered');
  probes.at(-1)({});
  assert.deepEqual(socket.emitted('LaunchScriptFailed'), [['LaunchScriptFailed', Failure]]);
});
