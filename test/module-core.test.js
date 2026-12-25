const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const { loadWithMocks, withMocks, createSilentLogger } = require('./test-helpers');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('AppData initialize creates required directories and open folder checks existence', async () => {
  const appDataRoot = tempDir('showtrak-client-appdata-');
  const oldAppData = process.env.APPDATA;
  process.env.APPDATA = appDataRoot;

  const opened = [];
  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'AppData', 'index.js');
  const { Manager } = loadWithMocks(modulePath, {
    electron: {
      shell: {
        openPath: (folderPath) => {
          opened.push(folderPath);
        },
      },
    },
  });

  try {
    Manager.Initialize();
    Manager.Initialize();

    const profileDir = Manager.GetProfileDirectory();
    const logsDir = Manager.GetLogsDirectory();
    const scriptsDir = Manager.GetScriptsDirectory();

    assert.equal(fs.existsSync(profileDir), true);
    assert.equal(fs.existsSync(logsDir), true);
    assert.equal(fs.existsSync(scriptsDir), true);

    assert.equal(
      withMocks(
        {
          electron: {
            shell: {
              openPath: (folderPath) => {
                opened.push(folderPath);
              },
            },
          },
        },
        () => Manager.OpenFolder(profileDir)
      ),
      true
    );
    assert.equal(Manager.OpenFolder(path.join(appDataRoot, 'missing')), false);
    assert.equal(opened.length, 1);
  } finally {
    process.env.APPDATA = oldAppData;
  }
});

test('Broadcast manager emits and handles events', async () => {
  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'Broadcast', 'index.js');
  const { Manager } = require(modulePath);

  let payload = null;
  Manager.once('unit:test:event', (value) => {
    payload = value;
  });

  Manager.emit('unit:test:event', { ok: true });
  assert.deepEqual(payload, { ok: true });
});

test('the shared checksum helpers hash files and buffers as SHA-1, identically', async () => {
  // Asserted against a known digest rather than a stub, because the VALUE is the
  // contract: the Server hashes script files with SHA-1 and ships the result in
  // the manifest, and the client compares against it both to detect staleness
  // and to verify downloaded bytes before writing them. A change of algorithm
  // would break deployment silently, so the digest is pinned here.
  //
  // Lives in the shared submodule (@showtrak/protocol/runtime) precisely because
  // both sides must agree; requiring it by name also proves the `file:./shared`
  // symlink resolves from a test process.
  const { ChecksumFile, ChecksumBuffer } = require('@showtrak/protocol/runtime');

  const fs = require('node:fs');
  const dir = tempDir('showtrak-client-checksum-');
  const filePath = path.join(dir, 'script.sh');
  const contents = 'hello showtrak\n';
  fs.writeFileSync(filePath, contents);

  // sha1('hello showtrak\n')
  const expected = 'e11dda1619bace97f119a425eb2e076933bd08a4';

  assert.equal(await ChecksumFile(filePath), expected);
  assert.equal(
    ChecksumBuffer(Buffer.from(contents)),
    expected,
    'the buffer and file paths must agree, or a verified download would be rejected'
  );
});

test('ChecksumFile resolves null for an unreadable file and reports why', async () => {
  // Callers treat "no checksum" as "assume stale and re-download", so this must
  // resolve rather than reject.
  const { ChecksumFile } = require('@showtrak/protocol/runtime');

  const reported = [];
  assert.equal(
    await ChecksumFile('/definitely/not/a/real/path/xyz', (m) => reported.push(m)),
    null
  );
  assert.equal(reported.length, 1, 'the read failure should still be reportable');
});

test('Config exposes app and shared versions', async () => {
  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'Config', 'index.js');
  const { Config } = require(modulePath);
  assert.equal(typeof Config.Application.Version, 'string');
  assert.equal(Config.Shared.Version, Config.Application.Version);
  assert.equal(Config.Application.Name, 'ShowTrak Client');
});

test('Utils.Wait resolves asynchronously', async () => {
  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'Utils', 'index.js');
  const Utils = require(modulePath);

  const start = Date.now();
  await Utils.Wait(5);
  assert.equal(Date.now() >= start, true);
});

test('ProfileManager creates and updates profile states', async () => {
  const profileRoot = tempDir('showtrak-client-profile-');
  const emitted = [];
  const fs = require('node:fs');
  const manualServerPath = path.join(profileRoot, 'ManualServer.json');

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'ProfileManager', 'index.js');
  const { Manager } = loadWithMocks(modulePath, {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    '../AppData': {
      Manager: {
        Initialize: () => {},
        GetProfileDirectory: () => profileRoot,
      },
    },
    '../Broadcast': {
      Manager: {
        emit: (event, payload) => emitted.push([event, payload]),
      },
    },
    '../HardwareIdentity': {
      Manager: {
        Resolve: async () => ({
          UUID: 'generated-uuid',
          Source: 'firmware',
          Witness: 'firmware-witness',
        }),
      },
    },
  });

  const profileA = await Manager.GetProfile();
  assert.equal(profileA.UUID, 'generated-uuid');
  assert.equal(profileA.Adopted, false);

  await Manager.Adopt('127.0.0.1', 9000, { ServerIdentity: 'server-token-a' });
  const adopted = await Manager.GetProfile();
  assert.equal(adopted.Adopted, true);
  assert.equal(adopted.Server.IP, '127.0.0.1');
  assert.equal(adopted.Server.ServerIdentity, 'server-token-a');
  assert.equal(adopted.ServerIdentityLock, 'server-token-a');

  await Manager.UpdateServerEndpoint('127.0.0.2', 9000);
  const recovered = await Manager.GetProfile();
  assert.equal(recovered.Server.IP, '127.0.0.2');
  assert.equal(recovered.Server.ServerIdentity, 'server-token-a');

  // Manual server endpoint persists through adoption transitions so cross-VLAN
  // agents keep targeting the operator-defined server.
  await Manager.SetManualServer('10.20.30.40', 3000);
  const withManual = await Manager.GetProfile();
  assert.deepEqual(withManual.ManualServer, { Host: '10.20.30.40', Port: 3000 });
  assert.equal(fs.existsSync(manualServerPath), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(manualServerPath, 'utf-8')), {
    Host: '10.20.30.40',
    Port: 3000,
  });

  const manualLookup = await Manager.GetManualServer();
  assert.deepEqual(manualLookup, { Host: '10.20.30.40', Port: 3000 });

  await Manager.Adopt('10.20.30.40', 3000, { ServerIdentity: 'server-token-b' });
  const adoptedManual = await Manager.GetProfile();
  assert.deepEqual(adoptedManual.ManualServer, { Host: '10.20.30.40', Port: 3000 });

  await Manager.ResetAdoption();
  const resetWithManual = await Manager.GetProfile();
  assert.equal(resetWithManual.Adopted, false);
  assert.deepEqual(resetWithManual.ManualServer, { Host: '10.20.30.40', Port: 3000 });
  assert.equal(resetWithManual.ServerIdentityLock, 'server-token-b');

  await assert.rejects(() => Manager.SetManualServer('', 3000));
  await assert.rejects(() => Manager.SetManualServer('10.20.30.40', 70000));

  await Manager.ClearManualServer();
  const cleared = await Manager.GetProfile();
  assert.equal(Object.prototype.hasOwnProperty.call(cleared, 'ManualServer'), false);
  assert.equal(await Manager.GetManualServer(), null);
  assert.equal(fs.existsSync(manualServerPath), false);

  await Manager.ResetAdoption();
  const reset = await Manager.GetProfile();
  assert.equal(reset.Adopted, false);

  await Manager.ResetProfileToFactoryDefaults();
  const resetFactory = await Manager.GetProfile();
  assert.equal(resetFactory.UUID, 'generated-uuid');
  assert.equal(resetFactory.Adopted, false);
  assert.equal(fs.existsSync(manualServerPath), false);

  await Manager.ForceResetProfile();
  const resetForced = await Manager.GetProfile();
  assert.equal(resetForced.UUID, 'generated-uuid');

  assert.equal(
    emitted.some(([event]) => event === 'ProfileUpdated'),
    true
  );
});

test('ProfileManager migrates legacy manual server storage from Profile.json', async () => {
  const profileRoot = tempDir('showtrak-client-profile-migrate-');
  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'ProfileManager', 'index.js');
  const fs = require('node:fs');

  fs.writeFileSync(
    path.join(profileRoot, 'Profile.json'),
    JSON.stringify(
      {
        UUID: 'legacy-uuid',
        Adopted: false,
        ManualServer: { Host: '192.168.10.5', Port: 4000 },
      },
      null,
      2
    )
  );

  const { Manager } = loadWithMocks(modulePath, {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    '../AppData': {
      Manager: {
        Initialize: () => {},
        GetProfileDirectory: () => profileRoot,
      },
    },
    '../Broadcast': {
      Manager: {
        emit: () => {},
      },
    },
    '../HardwareIdentity': {
      Manager: {
        Resolve: async () => ({
          UUID: 'generated-uuid',
          Source: 'firmware',
          Witness: 'firmware-witness',
        }),
      },
    },
  });

  const profile = await Manager.GetProfile();
  const storedProfile = JSON.parse(
    fs.readFileSync(path.join(profileRoot, 'Profile.json'), 'utf-8')
  );
  const storedManual = JSON.parse(
    fs.readFileSync(path.join(profileRoot, 'ManualServer.json'), 'utf-8')
  );

  // A legacy profile carries a random UUID that a Clonezilla image would have
  // duplicated across machines, so it is deliberately replaced by the
  // hardware-derived one. This costs a one-time re-adopt and is the whole point
  // of the feature.
  assert.equal(profile.UUID, 'generated-uuid');
  assert.equal(profile.Identity.Source, 'firmware');
  assert.deepEqual(profile.ManualServer, { Host: '192.168.10.5', Port: 4000 });
  assert.equal(Object.prototype.hasOwnProperty.call(storedProfile, 'ManualServer'), false);
  assert.deepEqual(storedManual, { Host: '192.168.10.5', Port: 4000 });
});

test('USBMonitor formats connected devices and emits callbacks', async () => {
  let lastInstance = null;

  class FakeWebUSB {
    constructor() {
      this.listeners = new Map();
      lastInstance = this;
    }

    async getDevices() {
      return [
        {
          vendorId: 10,
          productId: 11,
          manufacturerName: 'Vendor',
          productName: 'Device',
          serialNumber: 'SER1',
        },
      ];
    }

    addEventListener(event, handler) {
      this.listeners.set(event, handler);
    }

    removeEventListener(event, handler) {
      if (this.listeners.get(event) === handler) this.listeners.delete(event);
    }

    emit(event, device) {
      const handler = this.listeners.get(event);
      if (handler) handler({ device });
    }
  }

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'USBMonitor', 'index.js');
  const { Manager, _internal } = loadWithMocks(modulePath, {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    usb: {
      WebUSB: FakeWebUSB,
    },
  });
  // On Windows the device list also asks Plug and Play for each device's state.
  // Left real, that starts the shared PowerShell host, which stays up for five
  // idle minutes and keeps this test's process alive for as long, and it adds
  // the machine's own faulty devices to the list counted below.
  _internal.QueryWindowsUSBStates = async () => [null, []];

  // Importing the module watches nothing and queries nothing.
  assert.equal(lastInstance, null, 'no WebUSB (and so no hotplug watcher) at import');

  const [err, devices] = await Manager.GetUSBDevices();
  assert.equal(err, null);
  assert.equal(devices.length, 1);
  assert.equal(devices[0].VendorID, 10);
  assert.equal(lastInstance.listeners.size, 0, 'listing devices does not start the watcher');

  Manager.Start();
  Manager.Start();
  assert.equal(lastInstance.listeners.size, 2, 'Start is idempotent');

  let connected = null;
  let disconnected = null;
  Manager.OnUSBConnect((device) => {
    connected = device;
  });
  Manager.OnUSBDisconnect((device) => {
    disconnected = device;
  });

  const rawDevice = {
    vendorId: 22,
    productId: 33,
    manufacturerName: 'Acme',
    productName: 'Thing',
    serialNumber: 'S2',
  };

  lastInstance.emit('connect', rawDevice);
  lastInstance.emit('disconnect', rawDevice);

  assert.equal(connected.ProductID, 33);
  assert.equal(disconnected.SerialNumber, 'S2');

  // Stopping removes the listeners, which is what stops usb's native watcher.
  Manager.Stop();
  assert.equal(lastInstance.listeners.size, 0);
});

test('DisplayMonitor formats displays and registers change listeners', async () => {
  const registeredEvents = [];
  const fakeScreen = {
    getAllDisplays: () => [
      {
        id: 100,
        label: 'Built-in',
        size: { width: 1920, height: 1080 },
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 2,
        displayFrequency: 60,
        rotation: 0,
        internal: true,
      },
      {
        id: 200,
        label: 'External',
        size: { width: 2560, height: 1440 },
        bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
        scaleFactor: 1,
        displayFrequency: 144,
        rotation: 0,
        internal: false,
      },
    ],
    getPrimaryDisplay: () => ({ id: 100 }),
    on: (event) => registeredEvents.push(event),
  };

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'DisplayMonitor', 'index.js');
  const mod = loadWithMocks(modulePath, {
    '../Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    electron: { screen: fakeScreen },
  });
  const { Manager } = mod;

  // Override the (OS-specific) hardware identity lookup so the test is fully
  // deterministic and never shells out. The external monitor gets a stable
  // EDID fingerprint; the built-in panel is left unidentified.
  mod._internal.GetDisplayIdentities = async () => [
    { Fingerprint: 'edid:DEL:1234:SER9', Name: 'DELL U2721', Width: 2560, Height: 1440 },
  ];

  const [err, displays] = await Manager.GetDisplays();
  assert.equal(err, null);
  assert.equal(displays.length, 2);
  // Built-in panel: no identity match -> stable composite from resolution +
  // refresh (physical 3840x2160 @60, internal panel).
  assert.equal(displays[0].SessionID, '100');
  assert.equal(displays[0].ScreenNumber, 1);
  assert.equal(displays[0].DisplayID, 'attr:::3840x2160@60:i');
  assert.equal(displays[0].IsStableIdentity, true);
  assert.equal(displays[0].IdentitySource, 'attributes');
  assert.equal(displays[0].Width, 1920);
  assert.equal(displays[0].Height, 1080);
  assert.equal(displays[0].RefreshRate, 60);
  assert.equal(displays[0].Primary, true);
  // External monitor: matched by resolution -> stable EDID id + label.
  assert.equal(displays[1].SessionID, '200');
  assert.equal(displays[1].ScreenNumber, 2);
  assert.equal(displays[1].DisplayID, 'edid:DEL:1234:SER9');
  assert.equal(displays[1].HardwareID, 'edid:DEL:1234:SER9');
  assert.equal(displays[1].IsStableIdentity, true);
  assert.equal(displays[1].IdentitySource, 'edid');
  // Electron already provided a label, so it is preserved over the EDID name.
  assert.equal(displays[1].Label, 'External');
  assert.equal(displays[1].Primary, false);

  let changeFired = 0;
  Manager.OnDisplayChange(() => {
    changeFired += 1;
  });
  assert.deepEqual(registeredEvents, [
    'display-added',
    'display-removed',
    'display-metrics-changed',
  ]);
  void changeFired;
});

test('DisplayMonitor coalesces a burst of screen events into one callback', async () => {
  // Electron fires these in bursts: a hotplug is display-added followed by
  // several display-metrics-changed as the OS settles the layout, and
  // metrics-changed also fires for changes that do not affect the reported
  // payload at all (the dock auto-hiding moves every display's workArea).
  // Each event invalidates the identity cache, and refilling it costs ~250ms on
  // macOS (system_profiler) and more on Windows (a PowerShell WMI query) - so
  // an undebounced burst is the most expensive thing this module can do.
  const handlers = {};
  const fakeScreen = {
    getAllDisplays: () => [],
    getPrimaryDisplay: () => ({ id: 1 }),
    on: (event, handler) => {
      handlers[event] = handler;
    },
  };

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'DisplayMonitor', 'index.js');
  const mod = loadWithMocks(modulePath, {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    electron: { screen: fakeScreen },
  });

  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  let scheduled = null;
  let nextId = 0;
  global.setTimeout = (callback, ms) => {
    const handle = { id: (nextId += 1), unref() {} };
    scheduled = { callback, ms, handle };
    return handle;
  };
  global.clearTimeout = (handle) => {
    if (scheduled && handle && scheduled.handle.id === handle.id) scheduled = null;
  };

  try {
    let fired = 0;
    mod.Manager.OnDisplayChange(() => {
      fired += 1;
    });
    // Seed the identity cache so the invalidation is observable.
    mod._internal.identityCache = {
      at: Date.now(),
      value: [{ Fingerprint: 'edid:X' }],
      valid: true,
    };

    handlers['display-added']();
    handlers['display-metrics-changed']();
    handlers['display-metrics-changed']();

    assert.equal(fired, 0, 'nothing is reported until the burst settles');
    assert.equal(
      mod._internal.identityCache.value.length,
      0,
      'a topology change still invalidates the identity cache immediately'
    );
    assert.equal(scheduled.ms, mod._constants.DISPLAY_EVENT_DEBOUNCE_MS);

    scheduled.callback();
    assert.equal(fired, 1, 'three events produce one report, not three');

    // A later, separate change is still reported promptly.
    handlers['display-removed']();
    scheduled.callback();
    assert.equal(fired, 2);

    // The dock or taskbar moving changes only the work area: nothing reported
    // or identified changed, so it costs neither a lookup nor a report.
    mod._internal.identityCache = {
      at: Date.now(),
      value: [{ Fingerprint: 'edid:X' }],
      valid: true,
    };
    scheduled = null;
    handlers['display-metrics-changed']({}, { id: 1 }, ['workArea']);
    assert.equal(scheduled, null);
    assert.equal(mod._internal.identityCache.value.length, 1);
    handlers['display-metrics-changed']({}, { id: 1 }, ['workArea', 'bounds']);
    assert.equal(mod._internal.identityCache.value.length, 0);
    scheduled.callback();
    assert.equal(fired, 3);
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
});

test('DisplayMonitor keeps hardware identities until a screen change, not for 30 seconds', async () => {
  const fakeScreen = {
    getAllDisplays: () => [{ id: 7, size: { width: 1920, height: 1080 }, bounds: {} }],
    getPrimaryDisplay: () => ({ id: 7 }),
    on: () => {},
  };
  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'DisplayMonitor', 'index.js');
  const mod = loadWithMocks(modulePath, {
    '../Logger': { CreateLogger: () => createSilentLogger() },
    electron: { screen: fakeScreen },
  });
  let lookups = 0;
  let answer = [{ Fingerprint: 'edid:DEL:1:2', Width: 1920, Height: 1080, Primary: true }];
  mod._internal.GetDisplayIdentities = async () => {
    lookups += 1;
    return answer;
  };
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    await mod.Manager.GetDisplays();
    now += 60_000; // the minute's forced resync
    const [, displays] = await mod.Manager.GetDisplays();
    assert.equal(lookups, 1, 'the resync does not repeat the OS lookup');
    assert.equal(displays[0].DisplayID, 'edid:DEL:1:2');
    mod._internal.InvalidateIdentityCache();
    await mod.Manager.GetDisplays();
    assert.equal(lookups, 2, 'a screen change does');
    now += mod._constants.IDENTITY_CACHE_TTL_MS;
    await mod.Manager.GetDisplays();
    assert.equal(lookups, 3, 'and the safety-net TTL does');

    // An empty answer is cached too, for less long.
    answer = [];
    mod._internal.InvalidateIdentityCache();
    await mod.Manager.GetDisplays();
    now += 60_000;
    await mod.Manager.GetDisplays();
    assert.equal(lookups, 4);
    now += mod._constants.EMPTY_IDENTITY_CACHE_TTL_MS;
    await mod.Manager.GetDisplays();
    assert.equal(lookups, 5);
  } finally {
    Date.now = realNow;
  }
});

test('Logger writes file lines and supports all log levels', async () => {
  const logRoot = tempDir('showtrak-client-logger-');
  const appended = [];
  const printed = [];
  const createdFiles = new Set();

  const originalConsoleLog = console.log;
  console.log = (...args) => printed.push(args);

  // The level is read at module load. Under `node --test` there is no Electron,
  // so `process.defaultApp` is undefined and the module correctly reads that as
  // a shipped build (level 'info') - which would suppress debug/database here.
  // This test is about every method reaching its sinks, so it asks for them all;
  // the gating itself is covered in logger-levels.test.js.
  const previousLogLevel = process.env.LOG_LEVEL;
  process.env.LOG_LEVEL = 'trace';

  const modulePath = path.join(__dirname, '..', 'dist', 'Modules', 'Logger', 'index.js');
  const { CreateLogger } = loadWithMocks(modulePath, {
    picocolors: {
      cyan: (value) => String(value),
      magenta: (value) => String(value),
      red: (value) => String(value),
      gray: (value) => String(value),
      green: (value) => String(value),
    },
    fs: {
      existsSync: (target) => createdFiles.has(target) || fs.existsSync(target),
      mkdirSync: (target, options) => {
        fs.mkdirSync(target, options);
        createdFiles.add(target);
      },
      openSync: (target, flags) => {
        createdFiles.add(target);
        return fs.openSync(target, flags);
      },
      closeSync: (fd) => fs.closeSync(fd),
      readdirSync: (target) => fs.readdirSync(target),
      unlinkSync: (target) => fs.unlinkSync(target),
      writeSync: (fd, content, position, encoding) => {
        appended.push([fd, content]);
        return fs.writeSync(fd, content, position, encoding);
      },
    },
    path,
    'electron-squirrel-startup': false,
    '../AppData': {
      Manager: {
        GetLogsDirectory: () => logRoot,
      },
    },
  });

  try {
    const logger = CreateLogger('Unit');
    assert.equal(createdFiles.size >= 1, true, "the day's file exists from load");
    logger.log('log');
    logger.info('info');
    logger.silent('silent');
    logger.warn('warn');
    logger.error('error');
    logger.debug('debug');
    logger.success('success');
    logger.database('db');
    logger.databaseError('dberr');

    assert.equal(printed.length > 0, true);
    assert.equal(appended.length >= 8, true);
  } finally {
    console.log = originalConsoleLog;
    if (previousLogLevel === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = previousLogLevel;
  }
});
