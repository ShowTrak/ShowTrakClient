// Boots src/Modules/MainClient against a socket that records, with everything
// the client measures replaced: for the tests of what it does when a server
// connects, asks for something, or goes.
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  loadWithMocks,
  createSilentLogger,
  createNoRemoteDesktop,
  createNoServerTrust,
  createNoTerminal,
} = require('../test-helpers');

const MAIN_CLIENT = path.join(__dirname, '..', '..', 'dist', 'Modules', 'MainClient', 'index.js');
const REAL_UTILS = require(
  path.join(__dirname, '..', '..', 'dist', 'Modules', 'Utils', 'index.js')
);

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

/**
 * The whole client, connected. `probes` are the questions about what the server
 * can do, each answered by calling it.
 */
async function boot({ secure = true, terminal = {}, remoteDesktop = {} } = {}) {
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
  const RemoteDesktop = createNoRemoteDesktop(remoteDesktop);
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
      '../RemoteDesktop': RemoteDesktop,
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
  return { Manager, socket, sockets, probes, broadcast, Terminal, RemoteDesktop };
}

module.exports = { boot, createSocket, settle, PINNED };
