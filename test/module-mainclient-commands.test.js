const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  loadWithMocks,
  createSilentLogger,
  createNoServerTrust,
  createNoTerminal,
} = require('./test-helpers');

// Utils is pure and side-effect free, so the real module is spread in and only
// Wait is overridden (to avoid real delays). Stubbing Utils wholesale meant that
// adding a helper to it - ReadIdentityToken, ErrorMessage - silently handed the
// module under test an `undefined` function.
const REAL_UTILS = require(path.join(__dirname, '..', 'dist', 'Modules', 'Utils', 'index.js'));

function createSocket() {
  const handlers = new Map();
  const emits = [];
  const volatileEmits = [];
  const socket = {
    connected: true,
    volatile: {
      emit: (event, payload) => {
        volatileEmits.push([event, payload]);
      },
    },
    on(event, callback) {
      handlers.set(event, callback);
    },
    emit(event, ...args) {
      emits.push([event, ...args]);
      const maybeCallback = args[args.length - 1];
      if (event === 'GetScripts' && typeof maybeCallback === 'function') {
        maybeCallback([{ ID: 'scriptA' }]);
      }
    },
    disconnect() {
      const handler = handlers.get('disconnect');
      if (handler) handler();
    },
    async trigger(event, ...args) {
      const handler = handlers.get(event);
      if (handler) return handler(...args);
      return undefined;
    },
    getHandlers() {
      return handlers;
    },
    getEmits() {
      return emits;
    },
    getVolatileEmits() {
      return volatileEmits;
    },
  };
  return socket;
}

// The interval timers, as the test controls them: every handle setInterval hands
// out is kept, and clearInterval does nothing. `restore` puts the real timers
// back.
function installFakeIntervals() {
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  const intervals = {
    intervalHandles: [],
    restore() {
      global.setInterval = originalSetInterval;
      global.clearInterval = originalClearInterval;
    },
  };

  global.setInterval = (callback) => {
    const handle = { callback };
    intervals.intervalHandles.push(handle);
    return handle;
  };
  global.clearInterval = () => {};
  return intervals;
}

// What the stand-ins below record, and the one thing the test switches
// (`executeShouldFail`).
function createCommandState() {
  return {
    createdSocket: null,
    processStops: 0,
    networkStops: 0,
    setScriptsCalls: 0,
    deleteScriptsCalls: 0,
    downloadCalls: 0,
    executeCalls: 0,
    executeShouldFail: false,
    broadcastEvents: [],
    onUsbConnect: null,
    onUsbDisconnect: null,
  };
}

// ../Broadcast: records every event, and answers the software updates at once.
function createBroadcastStub(state) {
  return {
    Manager: {
      emit: (event, ...args) => {
        state.broadcastEvents.push([event, ...args]);
        if (event === 'UpdateSoftware') {
          const cb = args[0];
          if (typeof cb === 'function') cb(null);
        }
        if (event === 'UpdateSoftwareFromLAN') {
          const progressCb = args[1];
          const doneCb = args[2];
          if (typeof progressCb === 'function') progressCb(45, 'Downloading');
          if (typeof doneCb === 'function') doneCb(null);
        }
      },
    },
  };
}

// ../ScriptManager: counts what it is asked to do; Execute fails while
// `state.executeShouldFail` is set.
function createScriptManagerStub(state) {
  return {
    Manager: {
      SetScripts: async () => {
        state.setScriptsCalls += 1;
      },
      DownloadScripts: async () => {
        state.downloadCalls += 1;
      },
      DeleteScripts: async () => {
        state.deleteScriptsCalls += 1;
      },
      GetLastAppliedDeploymentFingerprint: async () => 'fp-123',
      Execute: async () => {
        state.executeCalls += 1;
        if (state.executeShouldFail) return ['failed', false];
        return [null, true];
      },
    },
  };
}

// Everything MainClient loads, as stand-ins recording into `state`.
function createCommandMocks(state) {
  return {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    '../Broadcast': createBroadcastStub(state),
    'socket.io-client': {
      io: () => {
        state.createdSocket = createSocket();
        return state.createdSocket;
      },
    },
    '../OS': {
      Manager: {
        Hostname: 'test-host',
        OperatingSystem: 'macOS',
        GetVitals: async () => ({ CPU: { UsagePercentage: 1 } }),
        GetMacAddresses: async () => [null, { en0: 'aa' }],
        GetNetworkInterfaces: async () => [null, [{ name: 'en0', addresses: [] }]],
      },
    },
    '../Config': { Config: { Application: { Version: '9.9.9' } } },
    '../USBMonitor': {
      Manager: {
        GetUSBDevices: async () => [null, [{ ProductID: 2 }]],
        OnUSBConnect: (cb) => {
          state.onUsbConnect = cb;
        },
        OnUSBDisconnect: (cb) => {
          state.onUsbDisconnect = cb;
        },
      },
    },
    '../DisplayMonitor': {
      Manager: {
        GetDisplays: async () => [null, []],
        OnDisplayChange: () => {},
      },
    },
    '../ScriptManager': createScriptManagerStub(state),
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
        Start: async () => {},
        Stop: async () => {
          state.processStops += 1;
        },
      },
    },
    '../NetworkMonitor': {
      Manager: {
        Start: async () => {},
        Stop: async () => {
          state.networkStops += 1;
        },
      },
    },
    '../Utils': { ...REAL_UTILS, Wait: async () => {} },
    '../ServerTrust': createNoServerTrust(),
    '../Terminal': createNoTerminal(),
    '../ProfileManager': {
      Manager: {
        GetProfile: async () => ({
          Server: { ServerIdentity: 'server-token-1' },
        }),
      },
    },
  };
}

test('MainClient handles command events and reconnect lifecycle branches', async () => {
  const intervals = installFakeIntervals();
  const state = createCommandState();

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'MainClient', 'index.js');
  const { Manager } = loadWithMocks(modulePath, createCommandMocks(state));

  try {
    await Manager.Init('uuid-main', '127.0.0.1', 3000);
    await state.createdSocket.trigger('connect');

    assert.equal(state.setScriptsCalls, 1);
    assert.equal(
      state.createdSocket.getVolatileEmits().some(([event]) => event === 'Heartbeat'),
      true
    );
    assert.equal(
      state.createdSocket.getEmits().some(([event]) => event === 'SystemInfo'),
      true
    );
    assert.equal(
      state.createdSocket.getEmits().some(([event]) => event === 'NetworkInterfaces'),
      true
    );

    await state.createdSocket.trigger('UpdateSoftware', 'r-1');
    assert.equal(
      state.createdSocket
        .getEmits()
        .some(([event, requestId]) => event === 'ScriptExecutionResponse' && requestId === 'r-1'),
      true
    );

    await state.createdSocket.trigger('UpdateSoftwareFromLAN', 'r-2', {
      FeedPath: '/feed',
      ReleaseVersion: '1.2.3',
    });
    assert.equal(
      state.createdSocket
        .getEmits()
        .some(([event, requestId]) => event === 'ScriptExecutionProgress' && requestId === 'r-2'),
      true
    );

    await state.createdSocket.trigger('DeleteScripts', 'r-3');
    assert.equal(state.deleteScriptsCalls, 1);

    await state.createdSocket.trigger('UpdateScripts', 'r-4');
    assert.equal(state.downloadCalls, 1);

    await state.createdSocket.trigger('Unadopt', {
      Reason: 'server_identity_mismatch',
      ServerIdentity: 'different-server-token',
    });
    assert.equal(
      state.broadcastEvents.some(
        ([event, payload]) =>
          event === 'ServerAdoptionRejected' &&
          payload &&
          payload.Reason === 'server_identity_mismatch' &&
          payload.ServerIdentity === 'different-server-token'
      ),
      true
    );

    await state.createdSocket.trigger('connect_error', new Error('ECONNREFUSED'));
    await state.createdSocket.trigger('connect_error', new Error('ECONNREFUSED'));
    await state.createdSocket.trigger('connect_error', new Error('ECONNREFUSED'));
    assert.equal(
      state.broadcastEvents.some(([event]) => event === 'ServerConnectFailed'),
      true
    );

    state.executeShouldFail = true;
    await state.createdSocket.trigger('ExecuteScript', 'r-5', 'script-a');
    state.executeShouldFail = false;
    await state.createdSocket.trigger('ExecuteScript', 'r-6', 'script-a');
    assert.equal(state.executeCalls, 2);

    state.createdSocket.connected = false;
    await state.onUsbConnect({ ProductID: 9 });
    await state.onUsbDisconnect({ ProductID: 9 });

    await state.createdSocket.trigger('disconnect');
    assert.equal(state.processStops >= 1, true);
    assert.equal(state.networkStops >= 1, true);

    await Manager.Terminate();
  } finally {
    intervals.restore();
  }
});

test('MainClient reports UpdateScripts download errors and pre-download failures', async () => {
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  global.setInterval = () => ({ id: 'i' });
  global.clearInterval = () => {};

  let createdSocket = null;
  let shouldThrowGetScripts = false;
  let shouldFailDownload = false;

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'MainClient', 'index.js');
  const { Manager } = loadWithMocks(modulePath, {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    '../Broadcast': { Manager: { emit: () => {} } },
    'socket.io-client': {
      io: () => {
        const handlers = new Map();
        const emits = [];
        createdSocket = {
          connected: true,
          volatile: { emit: () => {} },
          on: (event, cb) => handlers.set(event, cb),
          disconnect: () => {
            const handler = handlers.get('disconnect');
            if (handler) handler();
          },
          emit: (event, ...args) => {
            emits.push([event, ...args]);
            if (event === 'GetScripts') {
              if (shouldThrowGetScripts) throw new Error('pre-download');
              const cb = args[args.length - 1];
              if (typeof cb === 'function') cb([{ ID: 'a' }]);
            }
          },
          trigger: async (event, ...args) => handlers.get(event)?.(...args),
          getEmits: () => emits,
        };
        return createdSocket;
      },
    },
    '../OS': {
      Manager: {
        Hostname: 'h',
        OperatingSystem: 'macOS',
        GetVitals: async () => ({}),
        GetMacAddresses: async () => [null, {}],
        GetNetworkInterfaces: async () => [null, []],
      },
    },
    '../Config': { Config: { Application: { Version: 'v' } } },
    '../USBMonitor': {
      Manager: {
        GetUSBDevices: async () => [null, []],
        OnUSBConnect: () => {},
        OnUSBDisconnect: () => {},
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
        DeleteScripts: async () => {},
        Execute: async () => [null, true],
        GetLastAppliedDeploymentFingerprint: async () => null,
        DownloadScripts: async () => {
          if (shouldFailDownload) throw new Error('download failed');
        },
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
    '../ProcessMonitor': { Manager: { Start: async () => {}, Stop: async () => {} } },
    '../NetworkMonitor': { Manager: { Start: async () => {}, Stop: async () => {} } },
    '../Utils': { ...REAL_UTILS, Wait: async () => {} },
  });

  try {
    await Manager.Init('uuid', '127.0.0.1', 3000);
    await createdSocket.trigger('connect');

    shouldFailDownload = true;
    await createdSocket.trigger('UpdateScripts', 'req-download-fail');
    assert.equal(
      createdSocket
        .getEmits()
        .some(
          ([event, requestId, message]) =>
            event === 'ScriptExecutionResponse' &&
            requestId === 'req-download-fail' &&
            String(message).includes('download failed')
        ),
      true
    );

    shouldFailDownload = false;
    shouldThrowGetScripts = true;
    await createdSocket.trigger('UpdateScripts', 'req-pre-fail');
    assert.equal(
      createdSocket
        .getEmits()
        .some(
          ([event, requestId, message]) =>
            event === 'ScriptExecutionResponse' &&
            requestId === 'req-pre-fail' &&
            String(message).includes('pre-download')
        ),
      true
    );

    await Manager.Terminate();
  } finally {
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
  }
});
