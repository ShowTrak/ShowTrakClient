const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { loadWithMocks, createSilentLogger } = require('./test-helpers');

// Utils is pure and side-effect free, so the real module is spread in and only
// Wait is overridden (to avoid real delays). Stubbing Utils wholesale meant that
// adding a helper to it - ReadIdentityToken, ErrorMessage - silently handed the
// module under test an `undefined` function.
const REAL_UTILS = require(path.join(__dirname, '..', 'dist', 'Modules', 'Utils', 'index.js'));

function waitForTick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The window main.ts opens; it does nothing the test looks at.
function createFakeWindow() {
  return {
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
    show: () => {},
    focus: () => {},
    isMinimized: () => false,
    restore: () => {},
    minimize: () => {},
    removeAllListeners: () => {},
  };
}

// electron, handing out the window above. app.whenReady() runs its callback
// straight away, menus are built as their plain templates so the test can read
// them, and every context menu the tray is given is recorded in `trayMenus`.
function createElectronStub(fakeWindow, trayMenus) {
  return {
    app: {
      requestSingleInstanceLock: () => true,
      quit: () => {},
      whenReady: () => ({
        then: (callback) => {
          const result = typeof callback === 'function' ? callback() : undefined;
          return Promise.resolve(result);
        },
      }),
      on: () => {},
      isPackaged: false,
      dock: { hide: () => {}, show: () => {} },
    },
    BrowserWindow: function BrowserWindow() {
      return fakeWindow;
    },
    Menu: {
      buildFromTemplate: (template) => template,
    },
    Tray: function Tray() {
      return {
        destroy: () => {},
        setToolTip: () => {},
        setTitle: () => {},
        setContextMenu: (menu) => {
          trayMenus.push(menu);
        },
        setIgnoreDoubleClickEvents: () => {},
      };
    },
    nativeImage: {
      createFromPath: () => ({
        isEmpty: () => false,
        resize: () => ({
          isEmpty: () => false,
          setTemplateImage: () => {},
        }),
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

test('tray menu exposes run script submenu and refreshes on ScriptsUpdated', async () => {
  const broadcast = new EventEmitter();
  const trayMenus = [];
  const updateChecks = [];
  const scriptEntries = [
    {
      Script: { ID: 'script-ready', Name: 'Ready Script' },
      Enabled: true,
      DisabledReason: '',
    },
    {
      Script: { ID: 'script-blocked', Name: 'Blocked Script' },
      Enabled: false,
      DisabledReason: 'No script is configured for this operating system',
    },
  ];

  loadWithMocks(path.join(__dirname, '..', 'dist', 'main.js'), {
    electron: createElectronStub(createFakeWindow(), trayMenus),
    'electron-squirrel-startup': false,
    './Modules/Logger': {
      CreateLogger: () => createSilentLogger(),
    },
    './Modules/Startup': { Manager: { EnsureEnabled: async () => {} } },
    './Modules/Broadcast': { Manager: broadcast },
    './Modules/AppData': {
      Manager: {
        Initialize: () => {},
        GetLogsDirectory: () => '/tmp',
        OpenFolder: () => true,
      },
    },
    './Modules/ProfileManager': {
      Manager: {
        GetProfile: async () => ({
          Adopted: true,
          UUID: 'client-uuid',
          Server: { IP: '10.0.0.10', Port: 3000 },
        }),
      },
    },
    './Modules/Bonjour': {
      Manager: {
        Stop: async () => {},
        OnFind: () => {},
      },
    },
    './Modules/AdoptionClient': { Manager: { Init: async () => {}, Terminate: async () => {} } },
    './Modules/MainClient': { Manager: { Init: async () => {}, Terminate: async () => {} } },
    './Modules/ProcessMonitor': { Manager: { GetStatus: () => ({ State: 'ok' }) } },
    './Modules/ScriptManager': {
      Manager: {
        GetTrayScriptEntries: () => scriptEntries,
        Execute: async () => [null, true],
        DeleteScripts: async () => {},
      },
    },
    './Modules/Config': { Config: { Application: { Version: '1.0.0' } } },
    './Modules/Utils': { ...REAL_UTILS, Wait: async () => {} },
    // Stands in for src/main/app-updater.ts wherever it is imported from, so
    // the test can tell which of its entry points the tray item is wired to.
    './main/app-updater': {
      checkForUpdatesFromTray: async () => {
        updateChecks.push('window-first');
      },
      performUpdateCheck: async () => {
        updateChecks.push('bare');
      },
    },
  });

  await waitForTick(50);

  assert.equal(trayMenus.length >= 1, true);
  const firstMenu = trayMenus[0];
  const runScriptItem = firstMenu.find((item) => item.label === 'Run Script');
  assert.ok(runScriptItem, 'Run Script submenu should exist');
  assert.equal(Array.isArray(runScriptItem.submenu), true);
  assert.equal(runScriptItem.submenu.length, 2);
  assert.equal(runScriptItem.submenu[0].label, 'Ready Script');
  assert.equal(runScriptItem.submenu[0].enabled, true);
  assert.equal(runScriptItem.submenu[1].label, 'Blocked Script');
  assert.equal(runScriptItem.submenu[1].enabled, false);

  scriptEntries[0] = {
    Script: { ID: 'script-later', Name: 'Later Script' },
    Enabled: true,
    DisabledReason: '',
  };
  scriptEntries.length = 1;
  broadcast.emit('ScriptsUpdated', scriptEntries);
  await waitForTick(10);

  assert.equal(trayMenus.length >= 2, true);
  const refreshedMenu = trayMenus[trayMenus.length - 1];
  const refreshedRunScriptItem = refreshedMenu.find((item) => item.label === 'Run Script');
  assert.equal(refreshedRunScriptItem.submenu.length, 1);
  assert.equal(refreshedRunScriptItem.submenu[0].label, 'Later Script');
  assert.equal(refreshedRunScriptItem.submenu[0].enabled, true);

  // "Check for Updates" runs the check that opens the config window and
  // installs what it finds, not the bare check that only ever downloaded.
  const checkItem = refreshedMenu.find((item) => item.label === 'Check for Updates');
  assert.ok(checkItem, 'Check for Updates item should exist');
  await checkItem.click();
  assert.deepEqual(updateChecks, ['window-first']);
});
