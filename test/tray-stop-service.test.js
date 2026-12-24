const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks, createSilentLogger, createNoTerminal } = require('./test-helpers');

// Covers Stop Service in the tray menu: it quits only after somebody says so.

function loadTray(Answer) {
  const Dialogs = [];
  const Quits = [];
  const Tray = loadWithMocks(path.join(__dirname, '..', 'dist', 'main', 'tray.js'), {
    electron: {
      app: { quit: () => Quits.push('quit'), focus: () => {} },
      dialog: {
        showMessageBox: (Options) => {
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
    './app-window': { openConfigureWindow: () => {} },
  });
  const Item = Tray.buildTrayContextMenuTemplate().find((Entry) =>
    String(Entry.label).startsWith('Stop Service')
  );
  return { Item, Dialogs, Quits };
}

const choose = (Label) => async (Options) => ({ response: Options.buttons.indexOf(Label) });

test('Stop Service asks, and quits once it is confirmed', async () => {
  const { Item, Dialogs, Quits } = loadTray(choose('Stop Service'));
  await Item.click();
  assert.equal(Dialogs.length, 1);
  assert.equal(Dialogs[0].message, 'Stop ShowTrak Client?');
  assert.deepEqual(Quits, ['quit']);
});

test('Cancel keeps it running, and is what Enter and Escape pick', async () => {
  const { Item, Dialogs, Quits } = loadTray(choose('Cancel'));
  await Item.click();
  assert.deepEqual(Quits, []);
  const { buttons, defaultId, cancelId } = Dialogs[0];
  assert.equal(buttons[defaultId], 'Cancel');
  assert.equal(buttons[cancelId], 'Cancel');
});

test('a second click while it is asking does not ask twice, and it can ask again after', async () => {
  let Close;
  const { Item, Dialogs, Quits } = loadTray(() => new Promise((Resolve) => (Close = Resolve)));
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
