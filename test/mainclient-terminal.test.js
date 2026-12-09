const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  loadWithMocks,
  createSilentLogger,
  createNoServerTrust,
  createNoTerminal,
} = require('./test-helpers');

// Covers how src/Modules/MainClient wires the Live Terminal to the server
// connection: when the server is told what this machine offers, how its
// requests reach the Terminal module, and that a session ends with the
// connection. The Terminal module itself is a recording stand-in here.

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

async function boot({ secure = true, terminal = {} } = {}) {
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
          SetScripts: async () => {},
          DownloadScripts: async () => {},
          DeleteScripts: async () => {},
          GetLastAppliedDeploymentFingerprint: async () => 'fp',
          Execute: async () => [null, true],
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
  return { Manager, socket, sockets, probes, broadcast, Terminal };
}

const calls = (Terminal, Name) => Terminal.Calls.filter((Call) => Call[0] === Name);

test('a server with the Live Terminal is told what this machine offers', async () => {
  const { socket, probes } = await boot();
  assert.match(socket.url, /^https:/);
  assert.deepEqual(
    socket.emitted('TerminalAvailability'),
    [],
    'not before the server says it knows'
  );
  probes[0]({ Deltas: true, Terminal: true });
  assert.deepEqual(socket.emitted('TerminalAvailability'), [
    [
      'TerminalAvailability',
      { Available: true, Reason: null, Shells: [{ ID: 'zsh', Label: 'zsh' }] },
    ],
  ]);
});

test('an older server never hears of it', async () => {
  const { socket, probes, broadcast } = await boot();
  probes[0]({ Deltas: true, ExecutionOutput: true });
  broadcast.emit('TerminalPreferenceChanged', false);
  assert.deepEqual(socket.emitted('TerminalAvailability'), []);
});

test('on a plain connection the server is told there is no terminal to be had', async () => {
  const { socket, probes } = await boot({ secure: false });
  assert.match(socket.url, /^http:/);
  probes[0]({ Deltas: true, Terminal: true });
  assert.deepEqual(socket.emitted('TerminalAvailability'), [
    ['TerminalAvailability', { Available: false, Reason: 'unencrypted', Shells: [] }],
  ]);
});

test('learning of another shell on this machine tells the server at once', async () => {
  const Shells = [{ ID: 'powershell', Label: 'PowerShell' }];
  const { socket, probes, broadcast } = await boot({
    terminal: { Availability: () => ({ Available: true, Reason: null, Shells: [...Shells] }) },
  });
  probes[0]({ Terminal: true });
  // The question that takes a moment to answer (is there a Linux under WSL).
  Shells.push({ ID: 'wsl', Label: 'WSL' });
  broadcast.emit('TerminalAvailabilityChanged');
  assert.deepEqual(
    socket.emitted('TerminalAvailability').map((Sent) => Sent[1].Shells.map((Shell) => Shell.ID)),
    [['powershell'], ['powershell', 'wsl']]
  );
});

test('changing the preference in the config window tells the server at once', async () => {
  let Allowed = true;
  const { socket, probes, broadcast } = await boot({
    terminal: {
      Availability: () =>
        Allowed
          ? { Available: true, Reason: null, Shells: [{ ID: 'zsh', Label: 'zsh' }] }
          : { Available: false, Reason: 'disabled', Shells: [] },
    },
  });
  probes[0]({ Terminal: true });
  Allowed = false;
  broadcast.emit('TerminalPreferenceChanged', false);
  assert.deepEqual(socket.emitted('TerminalAvailability').at(-1)[1], {
    Available: false,
    Reason: 'disabled',
    Shells: [],
  });
  assert.equal(socket.emitted('TerminalAvailability').length, 2);
});

test('an open request is answered with what the Terminal module decides, for this connection', async () => {
  const Opened = [];
  const { socket } = await boot({
    terminal: {
      Open: (Request, Encrypted, Sink) => {
        Opened.push({ Request, Encrypted, Sink });
        return { Ok: true, Shell: { ID: 'zsh', Label: 'zsh' } };
      },
    },
  });
  let Answer = null;
  socket.trigger('TerminalOpen', { SessionID: 't1', Cols: 80, Rows: 24 }, (Result) => {
    Answer = Result;
  });
  assert.deepEqual(Answer, { Ok: true, Shell: { ID: 'zsh', Label: 'zsh' } });
  assert.equal(Opened[0].Encrypted, true);
  assert.deepEqual(Opened[0].Request, { SessionID: 't1', Cols: 80, Rows: 24 });

  // What the session produces goes back on the same connection.
  Opened[0].Sink.Output('t1', 'hello');
  Opened[0].Sink.Exit('t1', { ExitCode: 0, Signal: null, Reason: null });
  assert.deepEqual(socket.emitted('TerminalOutput'), [['TerminalOutput', 't1', 'hello']]);
  assert.deepEqual(socket.emitted('TerminalExit'), [
    ['TerminalExit', 't1', { ExitCode: 0, Signal: null, Reason: null }],
  ]);

  // ...and nowhere once that connection has gone.
  socket.connected = false;
  Opened[0].Sink.Output('t1', 'late');
  assert.equal(socket.emitted('TerminalOutput').length, 1);

  // A request without an acknowledgement is still handled.
  assert.doesNotThrow(() => socket.trigger('TerminalOpen', { SessionID: 't2' }));
});

test('a request on a plain connection reaches the Terminal module as unencrypted', async () => {
  const Seen = [];
  const { socket } = await boot({
    secure: false,
    terminal: {
      Open: (_Request, Encrypted) => {
        Seen.push(Encrypted);
        return { Ok: false, Error: 'Live Terminal needs an encrypted connection' };
      },
    },
  });
  let Answer = null;
  socket.trigger('TerminalOpen', { SessionID: 't1', Cols: 80, Rows: 24 }, (Result) => {
    Answer = Result;
  });
  assert.deepEqual(Seen, [false]);
  assert.equal(Answer.Ok, false);
});

test('input, resize, acknowledgements and close are passed straight through', async () => {
  const { socket, Terminal } = await boot();
  socket.trigger('TerminalInput', 't1', 'ls\r');
  socket.trigger('TerminalResize', 't1', 120, 40);
  socket.trigger('TerminalAck', 't1', 4096);
  socket.trigger('TerminalClose', 't1');
  assert.deepEqual(calls(Terminal, 'Input'), [['Input', 't1', 'ls\r']]);
  assert.deepEqual(calls(Terminal, 'Resize'), [['Resize', 't1', 120, 40]]);
  assert.deepEqual(calls(Terminal, 'Ack'), [['Ack', 't1', 4096]]);
  assert.deepEqual(calls(Terminal, 'Close'), [['Close', 't1']]);
});

test('losing the server ends the session, and stops reporting to that connection', async () => {
  const { socket, probes, broadcast, Terminal } = await boot();
  probes[0]({ Terminal: true });
  socket.connected = false;
  socket.trigger('disconnect');
  assert.deepEqual(calls(Terminal, 'CloseAll'), [['CloseAll', 'client-disconnected']]);
  broadcast.emit('TerminalPreferenceChanged', true);
  assert.equal(socket.emitted('TerminalAvailability').length, 1);
});

test('stopping the client ends the session', async () => {
  const { Manager, Terminal } = await boot();
  await Manager.Terminate();
  assert.deepEqual(calls(Terminal, 'CloseAll').at(-1), ['CloseAll', 'client-disconnected']);
});
