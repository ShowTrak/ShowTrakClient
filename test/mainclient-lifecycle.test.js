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

test('MainClient reinit clears timers and does not re-register USB listeners', async () => {
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;

  let intervalId = 0;
  const activeIntervals = new Set();
  let clearIntervalCalls = 0;

  global.setInterval = (callback, _delay) => {
    intervalId += 1;
    const handle = { id: intervalId, callback };
    activeIntervals.add(handle);
    return handle;
  };

  global.clearInterval = (handle) => {
    clearIntervalCalls += 1;
    activeIntervals.delete(handle);
  };

  let onUsbConnectRegistrations = 0;
  let onUsbDisconnectRegistrations = 0;
  let processStarts = 0;
  let processStops = 0;
  let networkStarts = 0;
  let networkStops = 0;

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

  const createdSockets = [];
  let usbWatching = false;

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'MainClient', 'index.js');
  const { Manager } = loadWithMocks(modulePath, {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    '../Broadcast': { Manager: { emit: () => {} } },
    'socket.io-client': {
      io: () => {
        const socket = createSocket();
        createdSockets.push(socket);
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
          usbWatching = true;
        },
        Stop: () => {
          usbWatching = false;
        },
        GetUSBDevices: async () => [null, []],
        OnUSBConnect: () => {
          onUsbConnectRegistrations += 1;
        },
        OnUSBDisconnect: () => {
          onUsbDisconnectRegistrations += 1;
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
          processStarts += 1;
        },
        Stop: async () => {
          processStops += 1;
        },
      },
    },
    '../NetworkMonitor': {
      Manager: {
        Start: async () => {
          networkStarts += 1;
        },
        Stop: async () => {
          networkStops += 1;
        },
      },
    },
    '../Utils': { ...REAL_UTILS, Wait: async () => {} },
  });

  try {
    await Manager.Init('uuid-1', '127.0.0.1', 3000);
    await createdSockets[0].trigger('connect');
    const clearsAfterFirstConnect = clearIntervalCalls;

    await Manager.Init('uuid-1', '127.0.0.1', 3000);
    await createdSockets[1].trigger('connect');

    assert.equal(onUsbConnectRegistrations, 1);
    assert.equal(onUsbDisconnectRegistrations, 1);
    assert.equal(usbWatching, true, 'the USB hotplug watcher runs once the client is adopted');
    assert.ok(clearIntervalCalls > clearsAfterFirstConnect);
    assert.ok(processStarts >= 2);
    assert.ok(networkStarts >= 2);

    await Manager.Terminate();
    assert.ok(processStops >= 1);
    assert.ok(networkStops >= 1);
    assert.equal(activeIntervals.size, 0);
    assert.equal(usbWatching, false, 'and stops with the client');
  } finally {
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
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
