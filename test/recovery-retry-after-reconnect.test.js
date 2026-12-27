// A recovery retry that waits out its cooldown while the client reconnects.
const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { loadWithMocks, createSilentLogger } = require('./test-helpers');
const REAL_UTILS = require(path.join(__dirname, '..', 'dist', 'Modules', 'Utils', 'index.js'));
test.afterEach(() => mock.timers.reset());

test('a client that has reconnected is not torn down by an earlier scheduled retry', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1e12 });
  const bus = new EventEmitter();
  const Calls = [];
  const R = loadWithMocks(path.join(__dirname, '..', 'dist', 'main', 'recovery.js'), {
    '../Modules/Logger': { CreateLogger: () => createSilentLogger() },
    '../Modules/Broadcast': { Manager: bus },
    '../Modules/MainClient': {
      Manager: {
        Init: async () => Calls.push('Init'),
        Terminate: async () => Calls.push('Terminate'),
      },
    },
    '../Modules/ProfileManager': {
      Manager: {
        GetProfile: async () => ({ UUID: 'u', Server: {} }),
        UpdateServerEndpoint: async () => {},
      },
    },
    '../Modules/Utils': { ...REAL_UTILS, Wait: async () => {} },
    './discovery': { discoverSingleServer: async () => null },
    './recovery-status': {
      RECOVERY_COOLDOWN_MS: 15000,
      sendRecoveryStatus: () => {},
      recoveryMetrics: { Attempts: 0, LastAttemptAt: 0, LastFailureAt: 0 },
    },
    './service-lifecycle': {
      isServiceReinitializing: () => false,
      restartService: async () => Calls.push('restart'),
    },
  });
  const Info = { IP: '10.0.0.10', Port: 3000 };
  await R.handlePrimaryFailure(Info); // first attempt: nothing found, service restarted
  mock.timers.tick(5000);
  await R.handlePrimaryFailure(Info); // inside the cooldown: a retry is scheduled in 10 s
  mock.timers.tick(2000);
  Calls.length = 0;
  bus.emit('MainClientConnectionStatus', { State: 'connected', IP: Info.IP, Port: Info.Port });
  mock.timers.tick(10000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(Calls, [], 'the working connection was terminated');
});
