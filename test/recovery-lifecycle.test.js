const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

function waitForTick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The window electron hands to main.ts: it shows itself when asked, and is
// otherwise inert.
function createFakeWindow() {
  const fakeWindow = {
    destroyed: false,
    visible: false,
    webContents: {
      send: () => {},
      setWindowOpenHandler: () => {},
      on: () => {},
      getURL: () => 'app://index',
    },
    loadFile: () => {},
    isDestroyed: () => false,
    on: () => {},
    once: (_event, cb) => {
      if (typeof cb === 'function') cb();
    },
    isVisible: () => false,
    hide: () => {},
    show: () => {
      fakeWindow.visible = true;
    },
    focus: () => {},
    isMinimized: () => false,
    restore: () => {},
    minimize: () => {},
    removeAllListeners: () => {},
  };
  return fakeWindow;
}

// electron, handing out the window above; its tray, menus and updater do nothing.
// What main.ts listens for on `app` is kept in `appEvents`.
function createElectronStub(fakeWindow, appEvents = new EventEmitter()) {
  return {
    app: {
      isReady: () => true,
      requestSingleInstanceLock: () => true,
      quit: () => {},
      whenReady: () => Promise.resolve(),
      on: (event, listener) => appEvents.on(event, listener),
      isPackaged: false,
      dock: { hide: () => {}, show: () => {} },
    },
    BrowserWindow: function BrowserWindow() {
      return fakeWindow;
    },
    Menu: {
      buildFromTemplate: () => ({}),
    },
    Tray: function Tray() {
      return {
        destroy: () => {},
        setToolTip: () => {},
        setTitle: () => {},
        setContextMenu: () => {},
        setIgnoreDoubleClickEvents: () => {},
      };
    },
    nativeImage: {
      createFromPath: () => ({
        isEmpty: () => false,
        resize: () => ({ setTemplateImage: () => {} }),
      }),
      createEmpty: () => ({ isEmpty: () => true }),
    },
    shell: { openExternal: () => {} },
    ipcMain: { handle: () => {} },
    autoUpdater: {
      on: () => {},
      setFeedURL: () => {},
      checkForUpdates: () => {},
      quitAndInstall: () => {},
    },
  };
}

// ./Modules/ProfileManager over a client adopted to the server at 10.0.0.10:3000.
// Every read is recorded in `profileReads` and every endpoint saved in
// `profileUpdates`.
function createProfileManagerStub(profileReads, profileUpdates) {
  const baseProfile = {
    UUID: 'client-uuid',
    Adopted: true,
    Server: {
      IP: '10.0.0.10',
      Port: 3000,
      ServerIdentity: 'server-token-1',
    },
  };

  let currentProfile = JSON.parse(JSON.stringify(baseProfile));

  return {
    Manager: {
      GetProfile: async () => {
        profileReads.push({ ...currentProfile });
        return currentProfile;
      },
      UpdateServerEndpoint: async (IP, Port) => {
        currentProfile = {
          ...currentProfile,
          Server: {
            ...currentProfile.Server,
            IP,
            Port,
          },
        };
        profileUpdates.push([IP, Port]);
      },
      ResetAdoption: async () => {
        currentProfile = { UUID: currentProfile.UUID, Adopted: false };
      },
    },
  };
}

// ./Modules/Bonjour: finds the same server (by its identity) at 10.0.0.99.
function createBonjourStub() {
  return {
    Manager: {
      OnFind: (cb) => {
        setTimeout(() => {
          cb({
            host: 'showtrak.local',
            port: 3000,
            addresses: ['10.0.0.99'],
            txt: { ServerIdentity: 'server-token-1' },
          });
        }, 0);
      },
      Stop: async () => {},
    },
  };
}

// ./Modules/MainClient: the saved endpoint (10.0.0.10) refuses the connection,
// and any other connects. Every Init is recorded in `initCalls`.
function createMainClientStub(broadcast, initCalls) {
  return {
    Manager: {
      Init: async (UUID, IP, Port) => {
        initCalls.push([UUID, IP, Port]);
        if (IP === '10.0.0.10') {
          setTimeout(() => {
            broadcast.emit('ServerConnectFailed', {
              IP,
              Port,
              Error: 'ECONNREFUSED',
            });
          }, 0);
          return;
        }

        setTimeout(() => {
          broadcast.emit('MainClientConnectionStatus', {
            State: 'connected',
            IP,
            Port,
          });
        }, 0);
      },
      Terminate: async () => {},
    },
  };
}

// dist/main.js itself, over the stubs above.
function loadMain({ electron, broadcast, initCalls = [], profileReads = [], profileUpdates = [] }) {
  const modulePath = path.join(__dirname, '..', 'dist', 'main.js');

  loadWithMocks(modulePath, {
    electron: electron,
    './Modules/Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    './Modules/Startup': {
      Manager: { EnsureEnabled: async () => {} },
    },
    './Modules/Broadcast': {
      Manager: broadcast,
    },
    './Modules/AppData': {
      Manager: {
        Initialize: () => {},
        GetLogsDirectory: () => '/tmp',
        OpenFolder: () => true,
      },
    },
    './Modules/ProfileManager': createProfileManagerStub(profileReads, profileUpdates),
    './Modules/Bonjour': createBonjourStub(),
    './Modules/AdoptionClient': {
      Manager: {
        Init: async () => {},
        Terminate: async () => {},
      },
    },
    './Modules/MainClient': createMainClientStub(broadcast, initCalls),
    './Modules/ProcessMonitor': {
      Manager: {
        GetStatus: () => ({ State: 'ok' }),
      },
    },
    './Modules/Config': {
      Config: {
        Application: {
          Version: '1.0.0',
        },
      },
    },
    './Modules/Utils': {
      // Real Utils spread in (it is pure); only Wait is overridden to skip delays.
      ...require(path.join(__dirname, '..', 'dist', 'Modules', 'Utils', 'index.js')),
      Wait: async () => {},
    },
    'node:dns': {
      promises: {
        lookup: async () => ({ address: '10.0.0.99' }),
      },
    },
  });
}

test('main process recovery re-discovers server and updates saved endpoint', async () => {
  const broadcast = new EventEmitter();
  const initCalls = [];
  const profileReads = [];
  const profileUpdates = [];

  loadMain({
    electron: createElectronStub(createFakeWindow()),
    broadcast,
    initCalls,
    profileReads,
    profileUpdates,
  });

  // However long the machine takes, up to five seconds: a fixed wait was too short on a busy one.
  for (let i = 0; i < 500 && !(initCalls.length >= 2 && profileUpdates.length); i++) {
    await waitForTick(10);
  }

  assert.equal(initCalls.length >= 2, true);
  assert.deepEqual(initCalls[0], ['client-uuid', '10.0.0.10', 3000]);
  assert.deepEqual(initCalls[1], ['client-uuid', '10.0.0.99', 3000]);
  assert.deepEqual(profileUpdates, [['10.0.0.99', 3000]]);
  assert.equal(profileReads.length >= 2, true);
});

// The way to the settings when macOS hides the menu bar item (notch, full bar).
test('opening the app again on macOS shows the settings, but not before it is ready', async () => {
  const appEvents = new EventEmitter();
  const fakeWindow = createFakeWindow();
  const electron = createElectronStub(fakeWindow, appEvents);
  let ready = false;
  electron.app.isReady = () => ready;
  loadMain({ electron, broadcast: new EventEmitter() });

  appEvents.emit('activate');
  assert.equal(fakeWindow.visible, false);

  ready = true;
  await waitForTick(50);
  assert.equal(fakeWindow.visible, false, 'a normal start opens nothing');
  appEvents.emit('activate');
  assert.equal(fakeWindow.visible, true);
});
