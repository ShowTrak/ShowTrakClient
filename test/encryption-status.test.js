const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  createFilePreference,
  createNoTerminal,
  createNoElevation,
  loadWithMocks,
  withMocks,
  createSilentLogger,
} = require('./test-helpers');

// What the client shows and keeps about its encrypted connection, outside the
// connection itself: the Encryption line in the config window, the status the
// main process holds for it, pinning at adoption, and what a factory reset
// leaves behind (nothing).

const dist = (...p) => path.join(__dirname, '..', 'dist', ...p);

// --- The Encryption line ---------------------------------------------------------------------

const { GetServerLinkText } = require(
  path.join(__dirname, '..', 'dist-test', 'UI', 'js', 'app', 'lib', 'status-models.js')
);

const adopted = { Adopted: true, Server: { IP: '10.0.0.10', Port: 3000 } };

test('the window says whether a live connection is encrypted', () => {
  assert.equal(GetServerLinkText(adopted, { Connected: true, Encrypted: true }), 'On');
  assert.equal(GetServerLinkText(adopted, { Connected: true, Encrypted: false }), 'Off');
  // Only exactly true reads as encrypted.
  assert.equal(GetServerLinkText(adopted, { Connected: true, Encrypted: 'yes' }), 'Off');
});

test('with no connection to describe there is only a hyphen', () => {
  for (const [Profile, Link] of [
    [adopted, { Connected: false, Encrypted: false }],
    // Stale "encrypted" from the last connection must not outlive it.
    [adopted, { Connected: false, Encrypted: true }],
    [adopted, null],
    [adopted, undefined],
    [
      { Adopted: false, Server: null },
      { Connected: true, Encrypted: true },
    ],
    [
      { Adopted: true, Server: null },
      { Connected: true, Encrypted: true },
    ],
    [null, { Connected: true, Encrypted: true }],
  ]) {
    assert.equal(GetServerLinkText(Profile, Link), '-');
  }
});

// --- The status the main process keeps ---------------------------------------------

test('connection events fold into the link status, pushed only when it changes', () => {
  const Pushed = [];
  const { getServerLinkStatus, noteServerLink } = loadWithMocks(
    dist('main', 'server-link-status.js'),
    { './renderer-bus': { PushToRenderer: (Channel, Value) => Pushed.push([Channel, Value]) } }
  );
  assert.deepEqual(getServerLinkStatus(), { Connected: false, Encrypted: false });

  noteServerLink({ State: 'connected', IP: 'x', Port: 1, Encrypted: true });
  assert.deepEqual(getServerLinkStatus(), { Connected: true, Encrypted: true });
  noteServerLink({ State: 'connected', IP: 'x', Port: 1, Encrypted: true });
  assert.equal(Pushed.length, 1, 'the same status again is not pushed');

  // A connection error is not a connection, and is never "encrypted".
  noteServerLink({ State: 'connect_error', IP: 'x', Port: 1, Encrypted: true });
  assert.deepEqual(getServerLinkStatus(), { Connected: false, Encrypted: false });

  // An older shape with no Encrypted field reads as not encrypted.
  noteServerLink({ State: 'connected', IP: 'x', Port: 1 });
  assert.deepEqual(getServerLinkStatus(), { Connected: true, Encrypted: false });
  noteServerLink({ State: 'disconnected', IP: 'x', Port: 1 });
  noteServerLink(null);
  assert.deepEqual(
    Pushed.map((P) => [P[0], P[1].Connected, P[1].Encrypted]),
    [
      ['ServerLinkStatus', true, true],
      ['ServerLinkStatus', false, false],
      ['ServerLinkStatus', true, false],
      ['ServerLinkStatus', false, false],
    ]
  );
});

// --- Adoption ----------------------------------------------------------------------

async function adoptWith(Info, { usable = true, answers = true, during, adopt, again } = {}) {
  const Order = [];
  let socket;
  const Handlers = new Map();
  const OriginalSetInterval = global.setInterval;
  global.setInterval = () => ({});
  try {
    const { Manager } = loadWithMocks(dist('Modules', 'AdoptionClient', 'index.js'), {
      '../Logger': { CreateLogger: () => createSilentLogger() },
      'socket.io-client': {
        io: (url, options) => {
          socket = { url, options, connected: true, emit: () => {}, disconnect: () => {} };
          socket.on = (Event, Callback) => Handlers.set(Event, Callback);
          return socket;
        },
      },
      '../Config': { Config: { Application: { Version: 'test' } } },
      '../OS': { Manager: { Hostname: 'test-host' } },
      '../Broadcast': { Manager: { emit: (Event) => Order.push(['Broadcast', Event]) } },
      '../ServerTrust': {
        Manager: {
          Clear: () => Order.push(['Clear']),
          Prepare: (Offer, Options) => {
            if (!Offer) return null;
            Order.push(['Prepare', Offer, Options]);
            return usable ? { Certificate: Offer.Certificate } : null;
          },
          Probe: async (IP, Port, Trust) => {
            Order.push(['Probe', IP, Port, Trust]);
            if (during) await during({ Manager, Handlers });
            return answers;
          },
          Get: () => null,
          Save: (Trust) => Order.push(['Save', Trust]),
        },
      },
      '../ProfileManager': {
        Manager: {
          Adopt: async (...Args) => {
            Order.push(['Adopt', ...Args]);
            if (adopt) await adopt();
          },
        },
      },
    });
    await Manager.Init('uuid-1', '10.0.0.10', 3000, { ServerIdentity: 'server-token' });
    await Handlers.get('Adopt')(Info);
    if (again) await Handlers.get('Adopt')(Info);
    await Manager.Terminate();
  } finally {
    global.setInterval = OriginalSetInterval;
  }
  return { Order, socket };
}

test('a client waiting for adoption always connects over plain HTTP', async () => {
  // Adoption is the first contact: there is nothing to pin yet, and older
  // servers must still be able to adopt.
  const { socket } = await adoptWith(undefined);
  assert.equal(socket.url, 'http://10.0.0.10:3000');
  assert.equal(socket.options.ca, undefined);
  assert.equal(socket.options.auth, undefined);
});

test('adoption by a server that encrypts pins its certificate before the profile is saved', async () => {
  const Offer = { Certificate: 'PEM', Required: false };
  const { Order } = await adoptWith({ Secure: Offer });
  assert.deepEqual(
    Order.map((O) => O[0]),
    ['Prepare', 'Probe', 'Save', 'Adopt', 'Broadcast']
  );
  assert.deepEqual(Order[0], ['Prepare', Offer, { ServerIdentity: 'server-token' }]);
  assert.deepEqual(Order[1], ['Probe', '10.0.0.10', 3000, { Certificate: 'PEM' }]);
});

test('a server that offers a certificate and does not answer TLS is adopted without a pin', async () => {
  // A pinned client never goes back to plain HTTP by itself: behind something
  // that lets no TLS through it would stay offline.
  const { Order } = await adoptWith({ Secure: { Certificate: 'PEM' } }, { answers: false });
  assert.deepEqual(
    Order.map((O) => O[0]),
    ['Prepare', 'Probe', 'Clear', 'Adopt', 'Broadcast']
  );
});

test('told twice that it is adopted, it acts on it once', async () => {
  const Info = { Secure: { Certificate: 'PEM' } };
  const { Order } = await adoptWith(Info, {
    during: ({ Handlers }) => Handlers.get('Adopt')(Info),
  });
  assert.equal(Order.filter((O) => O[0] === 'Adopt').length, 1);
});

test('told again after it was adopted, it does nothing: the pin it has is in use by then', async () => {
  const { Order } = await adoptWith({ Secure: { Certificate: 'PEM' } }, { again: true });
  assert.equal(Order.filter((O) => O[0] === 'Prepare').length, 1);
});

test('an adoption that could not be saved is taken up the next time it is told', async () => {
  let Times = 0;
  const { Order } = await adoptWith(
    { Secure: { Certificate: 'PEM' } },
    {
      again: true,
      adopt: async () => {
        Times += 1;
        if (Times === 1) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      },
    }
  );
  assert.deepEqual(Order.map((O) => O[0]).slice(-5), [
    'Prepare',
    'Probe',
    'Save',
    'Adopt',
    'Broadcast',
  ]);
  assert.equal(Order.filter((O) => O[0] === 'Broadcast').length, 1);
});

test('an adoption overtaken by another server, or a restart, changes nothing', async () => {
  const { Order } = await adoptWith(
    { Secure: { Certificate: 'PEM' } },
    { during: ({ Manager }) => Manager.Terminate() }
  );
  assert.deepEqual(
    Order.map((O) => O[0]),
    ['Prepare', 'Probe']
  );
});

test('adoption by an older server pins nothing, and drops any earlier pin', async () => {
  // The Adopt event from a server before 3.38.0 carries no payload. Whatever
  // was pinned belonged to a previous adoption, possibly of another server.
  for (const Info of [undefined, null, {}, { Secure: null }]) {
    const { Order } = await adoptWith(Info);
    assert.deepEqual(
      Order.map((O) => O[0]),
      ['Clear', 'Adopt', 'Broadcast'],
      JSON.stringify(Info)
    );
  }
});

test('an offer that cannot be pinned does not stop the adoption', async () => {
  const { Order } = await adoptWith({ Secure: { Certificate: 'junk' } }, { usable: false });
  assert.deepEqual(
    Order.map((O) => O[0]),
    ['Prepare', 'Clear', 'Adopt', 'Broadcast']
  );
});

// --- Factory reset -----------------------------------------------------------------

function loadIpcHandlers(Calls) {
  const Registered = new Map();
  const note = (Name) => async () => {
    Calls.push(Name);
  };
  const { registerIpcHandlers } = loadWithMocks(dist('main', 'ipc-handlers.js'), {
    electron: { app: { quit: () => {} } },
    '../Modules/Logger': { CreateLogger: () => createSilentLogger() },
    '../Modules/Config': { Config: { Application: { Version: '3.32.0' } } },
    '../Modules/ServerTrust': { Manager: { Clear: () => Calls.push('ServerTrust.Clear') } },
    '../Modules/UpdateChannel': {
      Manager: { Reset: () => Calls.push('UpdateChannel.Reset'), Get: () => 'Stable' },
    },
    '../Modules/Terminal': createNoTerminal(),
    '../Modules/ProcessMonitor': { Manager: { GetStatus: () => ({ Supported: true }) } },
    '../Modules/ProfileManager': {
      Manager: {
        ResetProfileToFactoryDefaults: note('Profile.Reset'),
        GetProfile: async () => ({ Adopted: false }),
      },
    },
    '../Modules/ScriptManager': { Manager: { DeleteScripts: note('Scripts.Delete') } },
    '../Modules/Variables': { Manager: { Clear: note('Variables.Clear') } },
    '../Modules/IdentifyOverlay': { Manager: {} },
    '../Modules/LaunchCountdownOverlay': { Manager: {} },
    './rpc': {
      Handle: (Channel, Handler) => Registered.set(Channel, Handler),
      assertNoArgs: () => {},
    },
    './app-window': {
      dismissMainWindow: () => {},
      getMainWindow: () => null,
      hasMainWindow: () => false,
    },
    './recovery-status': { getRecoveryStatus: () => ({ State: 'idle', Message: '' }) },
    './server-link-status': {
      getServerLinkStatus: () => ({ Connected: true, Encrypted: true }),
    },
    './app-updater': {
      getAppUpdateStatus: () => ({}),
      checkForUpdatesFromRenderer: async () => {},
      installUpdate: async () => {},
    },
    './service-lifecycle': { restartService: note('Service.Restart') },
  });
  registerIpcHandlers();
  return Registered;
}

test('a factory reset forgets the pinned server and this client key', async () => {
  const Calls = [];
  const Registered = loadIpcHandlers(Calls);
  assert.deepEqual(await Registered.get('Profile:FactoryReset')([]), [null, true]);
  assert.ok(Calls.includes('ServerTrust.Clear'));
  // Before the service restarts and connects again.
  assert.ok(Calls.indexOf('ServerTrust.Clear') < Calls.indexOf('Service.Restart'));
});

test('the config window is told the link status in its first frame', async () => {
  const Registered = loadIpcHandlers([]);
  const [Err, Snapshot] = await Registered.get('Loaded')([]);
  assert.equal(Err, null);
  assert.deepEqual(Snapshot.ServerLinkStatus, { Connected: true, Encrypted: true });
});

// --- Live Terminal preference ------------------------------------------------------

function loadIpcHandlersWithTerminal(Terminal, Extra = {}) {
  const Registered = new Map();
  const { registerIpcHandlers } = loadWithMocks(dist('main', 'ipc-handlers.js'), {
    electron: { app: { quit: () => {} } },
    '../Modules/Logger': { CreateLogger: () => createSilentLogger() },
    '../Modules/Config': { Config: { Application: { Version: '3.32.0' } } },
    '../Modules/ServerTrust': { Manager: { Clear: () => {} } },
    '../Modules/UpdateChannel': { Manager: { Reset: () => {}, Get: () => 'stable' } },
    '../Modules/Terminal': Terminal,
    '../Modules/ProcessMonitor': { Manager: { GetStatus: () => ({ Supported: true }) } },
    '../Modules/ProfileManager': {
      Manager: {
        ResetProfileToFactoryDefaults: async () => {},
        GetProfile: async () => ({ Adopted: false }),
      },
    },
    '../Modules/ScriptManager': { Manager: { DeleteScripts: async () => {} } },
    '../Modules/Variables': { Manager: { Clear: async () => {} } },
    '../Modules/IdentifyOverlay': { Manager: {} },
    '../Modules/LaunchCountdownOverlay': { Manager: {} },
    './rpc': {
      Handle: (Channel, Handler) => Registered.set(Channel, Handler),
      assertNoArgs: () => {},
    },
    './app-window': {
      dismissMainWindow: () => {},
      getMainWindow: () => null,
      hasMainWindow: () => false,
    },
    './recovery-status': { getRecoveryStatus: () => ({ State: 'idle', Message: '' }) },
    './server-link-status': { getServerLinkStatus: () => ({ Connected: false, Encrypted: false }) },
    './app-updater': {
      getAppUpdateStatus: () => ({}),
      checkForUpdatesFromRenderer: async () => {},
      installUpdate: async () => {},
    },
    './service-lifecycle': { restartService: async () => {} },
    ...Extra,
  });
  registerIpcHandlers();
  return Registered;
}

test('the config window is told whether a Live Terminal is allowed, and can change it', async () => {
  const Terminal = createNoTerminal({ IsAllowed: () => false });
  const Registered = loadIpcHandlersWithTerminal(Terminal);
  const [, Snapshot] = await Registered.get('Loaded')([]);
  assert.equal(Snapshot.TerminalAllowed, false);

  assert.deepEqual(await Registered.get('Terminal:SetAllowed')([true]), [null, true]);
  await Registered.get('Terminal:SetAllowed')([false]);
  assert.deepEqual(
    Terminal.Calls.filter((Call) => Call[0] === 'SetAllowed'),
    [
      ['SetAllowed', true],
      ['SetAllowed', false],
    ]
  );
  // Only a plain yes or no: nothing truthy is taken for consent.
  for (const Bad of ['true', 1, null, undefined, {}]) {
    assert.throws(() => Registered.get('Terminal:SetAllowed')([Bad]), /allowed or not/);
  }
  assert.equal(Terminal.Calls.filter((Call) => Call[0] === 'SetAllowed').length, 2);
});

test('the config window can switch File Management off, and a factory reset puts it back', async () => {
  const Files = createFilePreference({ IsAllowed: () => false });
  const Registered = loadIpcHandlersWithTerminal(createNoTerminal(), {
    '../Modules/FileTransfer/preference': Files,
  });
  const [, Snapshot] = await Registered.get('Loaded')([]);
  assert.equal(Snapshot.FileManagementAllowed, false);
  const Set = Registered.get('FileManagement:SetAllowed');
  assert.deepEqual(await Set([true]), [null, true]);
  for (const Bad of ['true', 1, null, undefined, {}]) {
    assert.throws(() => Set([Bad]), /allowed or not/);
  }
  await Registered.get('Profile:FactoryReset')([]);
  assert.deepEqual(Files.Calls, [['SetAllowed', true], ['Reset']]);
});

test('macOS is asked for the folders when File Management goes on, and only then', async (t) => {
  const Platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', Platform));
  const pretend = (value) => Object.defineProperty(process, 'platform', { ...Platform, value });
  let On = false;
  const Files = createFilePreference({
    IsAllowed: () => On,
    SetAllowed: (Allowed) => (On = Allowed),
  });
  const Calls = [];
  const Registered = loadIpcHandlersWithTerminal(createNoTerminal(), {
    '../Modules/FileTransfer/preference': Files,
  });
  // Loaded on first use.
  const Mocks = {
    '../Modules/FileTransfer/folders': {
      AskForFolders: (IsWanted) => Calls.push(['ask', IsWanted()]),
      BlockedFolders: async () => {
        Calls.push(['look']);
        return ['Desktop'];
      },
      OpenFolderPage: async () => Calls.push(['open']),
    },
  };
  const call = (Name, ...Args) =>
    withMocks(Mocks, () => Registered.get(`FileManagement:${Name}`)(Args));

  pretend('darwin');
  await Registered.get('Loaded')([]);
  assert.deepEqual(await call('BlockedFolders'), [null, []]);
  assert.deepEqual(Calls, [], 'nothing is looked into while it is off');
  assert.deepEqual(await call('SetAllowed', true), [null, true]);
  assert.deepEqual(await call('BlockedFolders'), [null, ['Desktop']]);
  await call('OpenFolderPage');
  await call('SetAllowed', false);
  assert.deepEqual(Calls.splice(0), [['ask', true], ['look'], ['open']]);

  for (const Other of ['win32', 'linux']) {
    pretend(Other);
    await call('SetAllowed', true);
    assert.deepEqual(await call('BlockedFolders'), [null, []]);
    await call('OpenFolderPage');
  }
  assert.deepEqual(Calls, []);
});

test('a factory reset ends any terminal session and goes back to the default', async () => {
  const Terminal = createNoTerminal();
  const Registered = loadIpcHandlersWithTerminal(Terminal);
  await Registered.get('Profile:FactoryReset')([]);
  assert.deepEqual(
    Terminal.Calls.map((Call) => Call[0]),
    ['CloseAll', 'ResetPreference']
  );
});

// --- Administrator helper ------------------------------------------------------------

test('the config window is told how the administrator helper stands, and the system is asked again', async () => {
  const Status = {
    Mode: 'helper',
    CanInstall: false,
    CanRemove: true,
    Detail: 'Installed.',
    ManualCommand: null,
    Busy: false,
  };
  const Elevation = createNoElevation({ Status: () => Status });
  const Registered = loadIpcHandlersWithTerminal(createNoTerminal(), {
    '../Modules/Elevation': Elevation,
  });
  const [Err, Snapshot] = await Registered.get('Loaded')([]);
  assert.equal(Err, null);
  // What is known now goes in the first frame; a different answer from the
  // system follows as a push (see broadcast-bridge).
  assert.deepEqual(Snapshot.Elevation, Status);
  assert.deepEqual(Elevation.Calls, [['Refresh']]);
});

test('installing and removing the helper answer with how things stand afterwards', async () => {
  const After = (Mode) => ({
    Mode,
    CanInstall: Mode === 'none',
    CanRemove: Mode === 'helper',
    Detail: '',
    ManualCommand: null,
    Busy: false,
  });
  const Elevation = createNoElevation({
    Install: async () => After('helper'),
    Remove: async () => After('none'),
  });
  const Registered = loadIpcHandlersWithTerminal(createNoTerminal(), {
    '../Modules/Elevation': Elevation,
  });
  assert.deepEqual(await Registered.get('Elevation:Install')([]), [null, After('helper')]);
  assert.deepEqual(await Registered.get('Elevation:Remove')([]), [null, After('none')]);
});

test('approval that was not given reaches the window as the reason', async () => {
  const Elevation = createNoElevation({
    Install: async () => {
      throw new Error('Approval was not given.');
    },
  });
  const Registered = loadIpcHandlersWithTerminal(createNoTerminal(), {
    '../Modules/Elevation': Elevation,
  });
  // (The real Handle turns the throw into the [message, null] the window shows.)
  await assert.rejects(() => Registered.get('Elevation:Install')([]), /Approval was not given/);
});

test('a factory reset leaves the helper as it is: it belongs to the machine, not the profile', async () => {
  const Elevation = createNoElevation();
  const Registered = loadIpcHandlersWithTerminal(createNoTerminal(), {
    '../Modules/Elevation': Elevation,
  });
  await Registered.get('Profile:FactoryReset')([]);
  assert.deepEqual(Elevation.Calls, []);
});
