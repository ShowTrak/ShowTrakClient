const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks, createSilentLogger, createNoTerminal } = require('./test-helpers');

// Covers Stop Service in the tray menu: it quits only after somebody says so,
// and nothing else this app does waits for the answer.

function onPlatform(t, Platform) {
  const Original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...Original, value: Platform });
  t.after(() => Object.defineProperty(process, 'platform', Original));
}

// A stand-in for ./app-window: one config window, there or not.
function createWindows({ open = false } = {}) {
  const Calls = [];
  const Window = { isVisible: () => true };
  let Current = open ? Window : null;
  return {
    Calls,
    Window,
    Module: {
      openConfigureWindow: (Tab) => {
        Calls.push(['open', Tab]);
        Current = Window;
      },
      dismissMainWindow: () => {
        Calls.push(['dismiss']);
        Current = null;
      },
      getMainWindow: () => Current,
      hasMainWindow: () => Current !== null,
    },
  };
}

function loadTray(t, Answer, { platform = 'win32', windows = createWindows() } = {}) {
  onPlatform(t, platform);
  const Dialogs = [];
  const Parents = [];
  const Quits = [];
  const Tray = loadWithMocks(path.join(__dirname, '..', 'dist', 'main', 'tray.js'), {
    electron: {
      app: { quit: () => Quits.push('quit'), focus: () => {} },
      dialog: {
        showMessageBox: (...Args) => {
          const Options = Args.pop();
          Parents.push(Args[0] || null);
          Dialogs.push(Options);
          return Answer(Options);
        },
      },
      Menu: { buildFromTemplate: (Template) => Template },
      Tray: function Tray() {
        return {};
      },
      nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
    },
    '../Modules/Logger': { CreateLogger: () => createSilentLogger() },
    '../Modules/AppData': { Manager: { GetLogsDirectory: () => '/tmp', OpenFolder: () => true } },
    '../Modules/ScriptManager': { Manager: { GetTrayScriptEntries: () => [] } },
    '../Modules/Terminal': createNoTerminal({ ActiveCount: () => 0 }),
    '../Modules/Elevation': {
      Manager: {
        Status: () => ({ Mode: 'native', CanInstall: false }),
        StartFailing: () => false,
        Checked: () => true,
      },
    },
    './app-window': windows.Module,
  });
  const Item = Tray.buildTrayContextMenuTemplate().find((Entry) =>
    String(Entry.label).startsWith('Stop Service')
  );
  return { Item, Dialogs, Parents, Quits, Windows: windows };
}

const choose = (Label) => async (Options) => ({ response: Options.buttons.indexOf(Label) });

test('Stop Service asks, and quits once it is confirmed', async (t) => {
  const { Item, Dialogs, Quits } = loadTray(t, choose('Stop Service'));
  await Item.click();
  assert.equal(Dialogs.length, 1);
  assert.equal(Dialogs[0].message, 'Stop ShowTrak Client?');
  assert.deepEqual(Quits, ['quit']);
});

test('Cancel keeps it running, and is what Enter and Escape pick', async (t) => {
  const { Item, Dialogs, Quits } = loadTray(t, choose('Cancel'));
  await Item.click();
  assert.deepEqual(Quits, []);
  const { buttons, defaultId, cancelId } = Dialogs[0];
  assert.equal(buttons[defaultId], 'Cancel');
  assert.equal(buttons[cancelId], 'Cancel');
});

test('a second click while it is asking does not ask twice, and it can ask again after', async (t) => {
  let Close;
  const { Item, Dialogs, Quits } = loadTray(t, () => new Promise((Resolve) => (Close = Resolve)));
  const First = Item.click();
  await Item.click();
  assert.equal(Dialogs.length, 1);
  Close({ response: 1 });
  await First;
  const Second = Item.click();
  assert.equal(Dialogs.length, 2);
  Close({ response: 0 });
  await Second;
  assert.deepEqual(Quits, ['quit']);
});

// On macOS a box that belongs to no window stops the whole app until somebody
// answers it, and the machine drops off the show meanwhile.
test('macOS: it is asked on the config window, never in a box of its own', async (t) => {
  const { Item, Parents, Quits, Windows } = loadTray(t, choose('Stop Service'), {
    platform: 'darwin',
  });
  await Item.click();
  assert.deepEqual(Parents, [Windows.Window]);
  assert.deepEqual(Quits, ['quit']);
});

test('macOS: a window opened only to ask goes again; one that was open stays', async (t) => {
  for (const open of [false, true]) {
    const { Item, Windows } = loadTray(t, choose('Cancel'), {
      platform: 'darwin',
      windows: createWindows({ open }),
    });
    await Item.click();
    assert.deepEqual(
      Windows.Calls,
      open ? [['open', undefined]] : [['open', undefined], ['dismiss']]
    );
  }
});

test('elsewhere no window is opened to ask', async (t) => {
  for (const platform of ['win32', 'linux']) {
    const { Item, Parents, Windows } = loadTray(t, choose('Cancel'), { platform });
    await Item.click();
    assert.deepEqual(Windows.Calls, []);
    assert.deepEqual(Parents, [null]);
  }
});
