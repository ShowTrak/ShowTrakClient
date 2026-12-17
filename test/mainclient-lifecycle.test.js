const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

// Utils is pure and side-effect free, so the real module is spread in and only
// Wait is overridden (to avoid real delays). Stubbing Utils wholesale meant that
// adding a helper to it - ReadIdentityToken, ErrorMessage - silently handed the
// module under test an `undefined` function.
const REAL_UTILS = require(path.join(__dirname, '..', 'dist', 'Modules', 'Utils', 'index.js'));
const { createSilentLogger, createNoServerTrust, createNoTerminal } = require('./test-helpers');

function loadWithMocks(modulePath, mocks) {
  const resolved = require.resolve(modulePath);
  delete require.cache[resolved];

  const originalLoad = Module._load;
  Module._load = function patchedLoader(request, _parent, _isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.apply(this, arguments);
  };

  try {
    return require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
}

// The interval timers, as the test controls them: setInterval hands back a
// handle that is kept as active until clearInterval is called with it, and every
// clearInterval call is counted. `restore` puts the real timers back.
function installFakeIntervals() {
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;

  let intervalId = 0;
  const intervals = {
    activeIntervals: new Set(),
    clearIntervalCalls: 0,
    restore() {
      global.setInterval = originalSetInterval;
      global.clearInterval = originalClearInterval;
    },
  };

  global.setInterval = (callback, _delay) => {
    intervalId += 1;
    const handle = { id: intervalId, callback };
    intervals.activeIntervals.add(handle);
    return handle;
  };

  global.clearInterval = (handle) => {
    intervals.clearIntervalCalls += 1;
    intervals.activeIntervals.delete(handle);
  };

  return intervals;
}

function createSocket() {
  const handlers = new Map();
  return {
    connected: true,
    volatile: { emit: () => {} },
    on(event, callback) {
      handlers.set(event, callback);
    },
    emit(event, ...args) {
      const maybeCb = args[args.length - 1];
      if (event === 'GetScripts' && typeof maybeCb === 'function') {
        maybeCb([]);
      }
    },
    disconnect() {
      const disconnectHandler = handlers.get('disconnect');
      if (disconnectHandler) disconnectHandler();
    },
    trigger(event, ...args) {
      const handler = handlers.get(event);
      if (handler) return handler(...args);
    },
  };
}

// Everything MainClient loads, as stand-ins. What the test watches is counted
// into `seen`: the USB listeners registered and whether the USB watcher runs,
// the process and network monitors started and stopped, and every socket opened.
function createMainClientMocks(seen) {
  return {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    '../Broadcast': { Manager: { emit: () => {} } },
    'socket.io-client': {
      io: () => {
        const socket = createSocket();
        seen.createdSockets.push(socket);
        return socket;
      },
    },
    '../OS': {
      Manager: {
        Hostname: 'test-host',
        GetVitals: async () => ({}),
        GetMacAddresses: async () => [null, {}],
        GetNetworkInterfaces: async () => [null, []],
      },
    },
    '../Config': { Config: { Application: { Version: 'test' } } },
    '../USBMonitor': {
      Manager: {
        Start: () => {
          seen.usbWatching = true;
        },
        Stop: () => {
          seen.usbWatching = false;
        },
        GetUSBDevices: async () => [null, []],
        OnUSBConnect: () => {
          seen.onUsbConnectRegistrations += 1;
        },
        OnUSBDisconnect: () => {
          seen.onUsbDisconnectRegistrations += 1;
        },
      },
    },
    '../DisplayMonitor': {
      Manager: {
        GetDisplays: async () => [null, []],
        OnDisplayChange: () => {},
      },
    },
    '../ScriptManager': {
      Manager: {
        SetScripts: async () => {},
        DownloadScripts: async () => {},
        DeleteScripts: async () => {},
        GetLastAppliedDeploymentFingerprint: async () => null,
      },
    },
    '../ServerTrust': createNoServerTrust(),
    '../Terminal': createNoTerminal(),
    '../ProfileManager': {
      Manager: {
        GetProfile: async () => ({
          Server: { ServerIdentity: 'server-token-1' },
        }),
      },
    },
    '../AudioMonitor': {
      Manager: {
        Start: async () => {},
        Stop: () => {},
        RequestSample: () => {},
        SetLevel: async () => ({ Success: true, Error: null }),
      },
    },
    '../PowerMonitor': { Manager: { Start: async () => {}, Stop: () => {}, Dispose: () => {} } },
    '../TemperatureMonitor': {
      Manager: { Start: async () => {}, Stop: () => {}, Dispose: () => {} },
    },
    '../StorageMonitor': {
      Manager: { Start: async () => {}, Stop: () => {}, RequestSample: () => {} },
    },
    '../ProcessMonitor': {
      Manager: {
        Start: async () => {
          seen.processStarts += 1;
        },
        Stop: async () => {
          seen.processStops += 1;
        },
      },
    },
    '../NetworkMonitor': {
      Manager: {
        Start: async () => {
          seen.networkStarts += 1;
        },
        Stop: async () => {
          seen.networkStops += 1;
        },
      },
    },
    '../Utils': { ...REAL_UTILS, Wait: async () => {} },
  };
}

test('MainClient reinit clears timers and does not re-register USB listeners', async () => {
  const intervals = installFakeIntervals();
  const seen = {
    createdSockets: [],
    usbWatching: false,
    onUsbConnectRegistrations: 0,
    onUsbDisconnectRegistrations: 0,
    processStarts: 0,
    processStops: 0,
    networkStarts: 0,
    networkStops: 0,
  };

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'MainClient', 'index.js');
  const { Manager } = loadWithMocks(modulePath, createMainClientMocks(seen));

  try {
    await Manager.Init('uuid-1', '127.0.0.1', 3000);
    await seen.createdSockets[0].trigger('connect');
    const clearsAfterFirstConnect = intervals.clearIntervalCalls;

    await Manager.Init('uuid-1', '127.0.0.1', 3000);
    await seen.createdSockets[1].trigger('connect');

    assert.equal(seen.onUsbConnectRegistrations, 1);
    assert.equal(seen.onUsbDisconnectRegistrations, 1);
    assert.equal(seen.usbWatching, true, 'the USB hotplug watcher runs once the client is adopted');
    assert.ok(intervals.clearIntervalCalls > clearsAfterFirstConnect);
    assert.ok(seen.processStarts >= 2);
    assert.ok(seen.networkStarts >= 2);

    await Manager.Terminate();
    assert.ok(seen.processStops >= 1);
    assert.ok(seen.networkStops >= 1);
    assert.equal(intervals.activeIntervals.size, 0);
    assert.equal(seen.usbWatching, false, 'and stops with the client');
  } finally {
    intervals.restore();
  }
});

test('a server that stays away is logged once a minute, not on every reconnect attempt', () => {
  const { shouldWarnConnectError } = require(
    path.join(__dirname, '..', 'dist', 'Modules', 'MainClient', 'index.js')
  );
  const warned = [];
  for (let attempt = 1; attempt <= 36; attempt += 1) {
    if (shouldWarnConnectError(attempt)) warned.push(attempt);
  }
  assert.deepEqual(warned, [1, 12, 24, 36]);
});
