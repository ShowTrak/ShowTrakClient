const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

// Covers src/uninstall-main.ts, what the app does when the Windows uninstaller
// starts it to clear up, and that src/entry.ts starts it for that and nothing else.

const DIST = path.join(__dirname, '..', 'dist');
const JOBS = ['./main', './helper-main', './uninstall-main'];
const settle = () => new Promise((Resolve) => setImmediate(Resolve));

function load({ removal }) {
  const Calls = [];
  const Warned = [];
  const Switches = [];
  let shortcutsRemoved;
  loadWithMocks(path.join(DIST, 'uninstall-main.js'), {
    electron: {
      app: {
        quit: () => Calls.push('quit'),
        disableHardwareAcceleration: () => {},
        commandLine: { appendSwitch: (...Switch) => Switches.push(Switch.join('=')) },
      },
    },
    '@showtrak/protocol/electron-main': {
      HandleSquirrelStartup: ({ Quit }) => {
        Calls.push('shortcuts');
        shortcutsRemoved = Quit;
        return true;
      },
    },
    './Modules/Logger': {
      CreateLogger: () => createSilentLogger({ warn: (...Args) => Warned.push(Args) }),
    },
    './Modules/Elevation': {
      Manager: {
        RemoveForUninstall: () => {
          Calls.push('helper');
          return removal;
        },
        Shutdown: () => Calls.push('shutdown'),
      },
    },
  });
  return { Calls, Warned, Switches, finishShortcuts: () => shortcutsRemoved() };
}

test('the shortcuts and the helper go side by side, and the app quits once both are done', async () => {
  let finishHelper;
  const H = load({ removal: new Promise((Resolve) => (finishHelper = Resolve)) });
  assert.deepEqual(H.Calls, ['shortcuts', 'helper']);
  H.finishShortcuts();
  await settle();
  assert.deepEqual(H.Calls, ['shortcuts', 'helper'], 'still waiting for the helper');
  finishHelper();
  await settle();
  assert.deepEqual(H.Calls, ['shortcuts', 'helper', 'shutdown', 'quit']);
});

test('Electron starts no processes that would outlive it and keep the program from being deleted', () => {
  const H = load({ removal: Promise.resolve() });
  assert.deepEqual(H.Switches, ['in-process-gpu', 'enable-features=NetworkServiceInProcess2']);
});

test('a helper that cannot be removed does not stop the uninstall', async () => {
  const H = load({ removal: Promise.reject(new Error('Task Scheduler refused')) });
  H.finishShortcuts();
  await settle();
  assert.deepEqual(H.Calls.slice(2), ['shutdown', 'quit']);
  assert.match(String(H.Warned[0]), /left behind.*Task Scheduler refused/);
});

test('nor does one that never answers: the uninstaller only waits ten seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const H = load({ removal: new Promise(() => {}) });
  H.finishShortcuts();
  t.mock.timers.tick(6999);
  await settle();
  assert.deepEqual(H.Calls, ['shortcuts', 'helper']);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(H.Calls.slice(2), ['shutdown', 'quit']);
});

test('the command line decides which of its jobs the program does', (t) => {
  const Platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const Argv = process.argv;
  t.after(() => {
    Object.defineProperty(process, 'platform', Platform);
    process.argv = Argv;
  });
  const started = (System, ...Args) => {
    Object.defineProperty(process, 'platform', { value: System, configurable: true });
    process.argv = ['showtrak-client', ...Args];
    const Started = [];
    const entry = path.join(DIST, 'entry.js');
    delete require.cache[require.resolve(entry)];
    const Load = Module._load;
    Module._load = function load(Request, ...Rest) {
      if (JOBS.includes(Request)) return Started.push(Request.slice(2));
      return Load.call(this, Request, ...Rest);
    };
    try {
      require(entry);
    } finally {
      Module._load = Load;
    }
    return Started;
  };
  assert.deepEqual(started('win32'), ['main']);
  assert.deepEqual(started('win32', '--squirrel-uninstall', '3.32.1'), ['uninstall-main']);
  // The other three are the client's, which has the shortcuts made and quits.
  for (const Flag of ['--squirrel-install', '--squirrel-updated', '--squirrel-obsolete']) {
    assert.deepEqual(started('win32', Flag, '3.32.1'), ['main'], Flag);
  }
  assert.deepEqual(started('win32', '--administrator-helper'), ['helper-main']);
  assert.deepEqual(started('linux', '--squirrel-uninstall'), ['main']);
});
