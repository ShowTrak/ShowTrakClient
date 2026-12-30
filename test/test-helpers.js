const Module = require('node:module');

// Strip the relative prefix from a require request so a mock matches the module
// it names regardless of where in the tree the requiring file sits.
//
// Mocks are registered with the string main.ts itself used - './Modules/Logger'.
// Once main.ts was decomposed into src/main/*.ts, those files reach the same
// module as '../Modules/Logger', and an exact-string match silently stopped
// intercepting: the real Logger loaded, wrote to the real log directory, and the
// test still passed while no longer testing through its stub. Normalising both
// sides to 'Modules/Logger' keeps a mock pinned to a module identity rather than
// to one caller's relative depth.
//
// Bare specifiers ('electron', 'socket.io-client') have no prefix to strip and
// are unaffected.
function normalizeRequest(request) {
  if (typeof request !== 'string') return request;
  return request.replace(/^(?:\.\.?\/)+/, '');
}

// Whether two normalised specifiers name the same module.
//
// Stripping the relative prefix is not enough on its own, because how a module is
// reached depends on where the requiring file sits: main.ts says './Modules/Logger'
// while ProfileManager says '../Logger' for the very same file. Those normalise to
// 'Modules/Logger' and 'Logger', so an equality check silently stopped intercepting
// - four test files believed they had stubbed the Logger while the real one loaded
// and wrote to the developer's home directory.
//
// One is treated as matching the other when it is a segment-boundary suffix, so
// 'Logger' matches 'Modules/Logger' but 'Broadcast' never matches 'Bonjour'.
function specifiersMatch(mockKey, request) {
  if (mockKey === request) return true;
  const longer = mockKey.length >= request.length ? mockKey : request;
  const shorter = mockKey.length >= request.length ? request : mockKey;
  return longer.endsWith(`/${shorter}`);
}

function withMocks(given = {}, run) {
  // The administrator helper is never asked about for real from a test: asking
  // is running sudo (or Task Scheduler) on whoever's machine this is, and the
  // answer differs between a developer's laptop and CI, where sudo needs no
  // password. A test that is about it passes its own; the module's own tests
  // load it directly and are not affected.
  //
  // The same for this machine's screen and for File Management, whose
  // preferences are files in the developer's own profile.
  const mocks = { ...given };
  for (const [name, create] of [
    ['Elevation', createNoElevation],
    ['RemoteDesktop', createNoRemoteDesktop],
    ['FileTransfer/preference', createFilePreference],
  ]) {
    const isIt = new RegExp(`(^|/)${name}$`);
    if (!Object.keys(given).some((key) => isIt.test(normalizeRequest(key)))) {
      mocks[`Modules/${name}`] = create();
    }
  }
  // Precompute the normalised lookup once per withMocks call. Exact matches take
  // precedence so a test can still target one specific spelling if it needs to.
  const normalized = new Map();
  for (const key of Object.keys(mocks)) {
    const normalizedKey = normalizeRequest(key);
    // First registration wins, so an exact key is never shadowed by a later one
    // that happens to normalise to the same thing.
    if (!normalized.has(normalizedKey)) normalized.set(normalizedKey, mocks[key]);
  }

  const originalLoad = Module._load;
  Module._load = function patchedLoader(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    const normalizedRequest = normalizeRequest(request);
    if (normalized.has(normalizedRequest)) {
      return normalized.get(normalizedRequest);
    }
    // Fall back to a segment-boundary suffix match, so a mock registered with one
    // caller's relative depth still intercepts another's.
    for (const [key, value] of normalized) {
      if (specifiersMatch(key, normalizedRequest)) return value;
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const restore = () => {
    Module._load = originalLoad;
  };

  // An ASYNC body has to keep the mocks installed until it settles, not until it
  // returns its promise. Restoring in a plain `finally` unpatched Module._load the
  // moment the async function hit its first await, so any LAZY `require()` later
  // in the body - e.g. app-updater's deliberate `require('electron-updater')`
  // inside ensureAutoUpdater - resolved to the real module and threw.
  let result;
  try {
    result = run();
  } catch (err) {
    restore();
    throw err;
  }
  if (result && typeof result.then === 'function') {
    return result.then(
      (value) => {
        restore();
        return value;
      },
      (err) => {
        restore();
        throw err;
      }
    );
  }
  restore();
  return result;
}

// Load a module fresh (bypassing require.cache) with `mocks` intercepting its
// dependencies.
//
// Only the entry module is evicted from the cache. That was fine while main.js
// was one file, but a decomposed main.js pulls in src/main/*.js, and those would
// be served from cache on a second load - still holding the PREVIOUS test's
// mocked Logger, window and updater state. `clearCache` evicts the whole
// first-party subtree so each load genuinely re-runs it.
function loadWithMocks(modulePath, mocks = {}, { clearCache = true } = {}) {
  const resolved = require.resolve(modulePath);
  if (clearCache) {
    clearFirstPartyCache(resolved);
  } else {
    delete require.cache[resolved];
  }
  return withMocks(mocks, () => require(modulePath));
}

// Process-wide listeners a module attaches at load time: Logger latches its
// console sink off on a stdout/stderr 'error', and the process guards hook
// uncaughtException/unhandledRejection. In the app each runs once, but a test
// file that fresh-loads such a module per test adds another set every time and
// trips MaxListenersExceededWarning after ten.
const LOAD_TIME_LISTENERS = [
  [process, 'uncaughtException'],
  [process, 'unhandledRejection'],
  [process.stdout, 'error'],
  [process.stderr, 'error'],
];

// Run `load` (typically a loadWithMocks call) and return its result plus a
// `release` that detaches exactly the load-time listeners it added. Call
// release from afterEach so each test's copy is gone before the next loads.
function trackLoadTimeListeners(load) {
  const Before = LOAD_TIME_LISTENERS.map(([Emitter, Event]) => new Set(Emitter.listeners(Event)));
  const result = load();
  const Added = [];
  LOAD_TIME_LISTENERS.forEach(([Emitter, Event], Index) => {
    for (const Listener of Emitter.listeners(Event)) {
      if (!Before[Index].has(Listener)) Added.push([Emitter, Event, Listener]);
    }
  });
  const release = () => {
    for (const [Emitter, Event, Listener] of Added) Emitter.removeListener(Event, Listener);
    Added.length = 0;
  };
  return { result, release };
}

// Evict `entry` and every already-loaded module under the same build root
// (dist/ or dist-test/), leaving node_modules cached.
function clearFirstPartyCache(entry) {
  const root = findBuildRoot(entry);
  for (const key of Object.keys(require.cache)) {
    if (key.includes('node_modules')) continue;
    if (root && !key.startsWith(root)) continue;
    delete require.cache[key];
  }
  delete require.cache[entry];
}

function findBuildRoot(entry) {
  const match = /^(.*[/\\](?:dist|dist-test))[/\\]/.exec(entry);
  return match ? match[1] : null;
}

// A Logger stub covering the whole logger surface - and anything added to it later.
//
// Stubs were previously written inline as partial object literals, so a module
// that started calling a method the stub omitted failed with
// "Logger.debug is not a function" from inside the code under test. That is a
// test-harness gap masquerading as a product bug, and it is not the stub author's
// job to track the Logger's surface. Unknown properties resolve to a no-op.
//
// Pass `overrides` to capture a level, e.g.
// `createSilentLogger({ error: (...a) => errors.push(a) })`.
function createSilentLogger(overrides = {}) {
  const noop = () => {};
  const base = {
    log: noop,
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    trace: noop,
    success: noop,
    silent: noop,
    database: noop,
    databaseError: noop,
    ...overrides,
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return typeof prop === 'string' ? noop : undefined;
    },
    has() {
      return true;
    },
  });
}

// Remote Desktop with no session open and nothing to offer. `Calls` is what was
// asked of it.
function createNoRemoteDesktop(overrides = {}) {
  const Calls = [];
  const Record =
    (Name, Result) =>
    (...Args) => {
      Calls.push([Name, ...Args]);
      return typeof Result === 'function' ? Result(...Args) : Result;
    };
  const Status = {
    Mode: 'control',
    Detail: '',
    Supported: true,
    Missing: { control: [], view: [] },
    MacVersion: null,
    Resume: null,
    Service: null,
  };
  const Refusal = { Ok: false, Error: 'Remote Desktop is not available on this client' };
  return {
    Calls,
    Manager: {
      GetMode: () => 'control',
      SetMode: Record('SetMode', (Mode) => ({ ...Status, Mode })),
      ResetPreference: Record('ResetPreference'),
      Status: () => Status,
      Refresh: Record('Refresh'),
      Availability: () => ({
        Available: false,
        Reason: 'unsupported',
        Control: false,
        ControlReason: null,
        SecureDesktop: null,
      }),
      Open: Record('Open', Refusal),
      Close: Record('Close'),
      CloseAll: Record('CloseAll'),
      EndForQuit: Record('EndForQuit'),
      ActiveCount: () => 0,
      Still: Record('Still', async () => Refusal),
      OpenPermission: Record('OpenPermission', async () => {}),
      TestPicture: Record('TestPicture', async () => {}),
      RestartForSetup: Record('RestartForSetup'),
      ResumeSetup: Record('ResumeSetup', false),
      EndSetup: Record('EndSetup'),
      InstallService: Record('InstallService', async () => Status),
      RemoveService: Record('RemoveService', async () => Status),
      RemoveServiceForUninstall: Record('RemoveServiceForUninstall', async () => {}),
      ...overrides,
    },
  };
}

// A ServerTrust with nothing pinned, for tests of modules that consult it but
// are not about encryption. Without it the real module loads and reads - and on
// an Adopt, DELETES - ServerTrust.json in the developer's own profile folder.
function createNoServerTrust(overrides = {}) {
  return {
    Manager: {
      Get: () => null,
      IsCertificate: () => false,
      SameCertificate: () => false,
      Fingerprint: () => '',
      Prepare: () => null,
      Save: (State) => State,
      Pin: () => null,
      SetRequired: () => {},
      Suspend: () => {},
      Clear: () => {},
      TlsOptions: () => ({}),
      Probe: async () => false,
      Download: async () => {
        throw new Error('no pinned server in this test');
      },
      ...overrides,
    },
  };
}

// A Terminal that offers nothing and records what it is asked, for tests of
// modules that are wired to it but are not about the Live Terminal. Without it
// the real module loads, and with it the real preference file.
function createNoTerminal(overrides = {}) {
  const Calls = [];
  const Record =
    (Name, Result) =>
    (...Args) => {
      Calls.push([Name, ...Args]);
      return typeof Result === 'function' ? Result(...Args) : Result;
    };
  return {
    Calls,
    Manager: {
      IsAllowed: () => true,
      SetAllowed: Record('SetAllowed', true),
      ResetPreference: Record('ResetPreference'),
      Availability: Record('Availability', (Encrypted) => ({
        Available: false,
        Reason: Encrypted ? 'unsupported' : 'unencrypted',
        Shells: [],
      })),
      Open: Record('Open', { Ok: false, Error: 'no terminal in this test' }),
      Input: Record('Input'),
      Resize: Record('Resize'),
      Ack: Record('Ack'),
      Close: Record('Close'),
      CloseAll: Record('CloseAll'),
      ActiveCount: () => 0,
      ...overrides,
    },
  };
}

// File Management, allowed, which records what it is asked and changes no file.
function createFilePreference(overrides = {}) {
  const Calls = [];
  return {
    Calls,
    Preference: {
      IsAllowed: () => true,
      SetAllowed: (Allowed) => (Calls.push(['SetAllowed', Allowed]), Allowed),
      Reset: () => Calls.push(['Reset']),
      ...overrides,
    },
  };
}

// An Elevation with no helper and no administrator rights, which records what
// it is asked: the default for every test (see withMocks).
function createNoElevation(overrides = {}) {
  const Calls = [];
  const Record =
    (Name, Result) =>
    (...Args) => {
      Calls.push([Name, ...Args]);
      return typeof Result === 'function' ? Result(...Args) : Result;
    };
  const Status = () => ({
    Mode: 'none',
    CanInstall: false,
    CanRemove: false,
    Detail: 'No administrator helper in this test.',
    ManualCommand: null,
    Busy: false,
  });
  const Refuse = () => {
    throw new Error('no administrator helper in this test');
  };
  return {
    Calls,
    Manager: {
      Start: Record('Start'),
      Status,
      Refresh: Record('Refresh', async () => Status()),
      Mode: () => null,
      Checked: () => true,
      StartFailing: () => false,
      Availability: Record('Availability', (Encrypted) => ({
        Available: false,
        Reason: Encrypted ? 'not-installed' : 'unencrypted',
        Mode: null,
      })),
      Install: Record('Install', async () => Refuse()),
      Remove: Record('Remove', async () => Refuse()),
      SpawnPipe: Record('SpawnPipe', Refuse),
      SpawnPty: Record('SpawnPty', Refuse),
      Shutdown: Record('Shutdown'),
      ...overrides,
    },
  };
}

module.exports = {
  createFilePreference,
  createNoElevation,
  createNoRemoteDesktop,
  withMocks,
  loadWithMocks,
  trackLoadTimeListeners,
  normalizeRequest,
  createSilentLogger,
  createNoServerTrust,
  createNoTerminal,
};
