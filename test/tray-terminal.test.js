const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  loadWithMocks,
  createNoRemoteDesktop,
  createNoTerminal,
  createSilentLogger,
} = require('./test-helpers');

// Covers the Live Terminal and Remote Desktop parts of src/main/tray.ts: whoever
// is sitting at the machine can see that the server has a terminal open on it, or
// is looking at its screen, and end that.

function loadTray({ active, watched = { value: false } }) {
  const Tooltips = [];
  const Titles = [];
  const Terminal = createNoTerminal({ ActiveCount: () => (active.value ? 1 : 0) });
  const RemoteDesktop = createNoRemoteDesktop({
    ActiveCount: () => (watched.value ? 1 : 0),
  });
  const Tray = loadWithMocks(path.join(__dirname, '..', 'dist', 'main', 'tray.js'), {
    electron: {
      app: { quit: () => {} },
      Menu: { buildFromTemplate: (Template) => Template },
      Tray: function Tray() {
        return {
          setToolTip: (Text) => Tooltips.push(Text),
          setTitle: (Text) => Titles.push(Text),
          setContextMenu: () => {},
          setIgnoreDoubleClickEvents: () => {},
          destroy: () => {},
        };
      },
      nativeImage: {
        createFromPath: () => ({
          isEmpty: () => false,
          resize: () => ({ isEmpty: () => false, setTemplateImage: () => {} }),
        }),
        createEmpty: () => ({ isEmpty: () => true }),
      },
    },
    '../Modules/Logger': { CreateLogger: () => createSilentLogger() },
    '../Modules/AppData': { Manager: { GetLogsDirectory: () => '/tmp', OpenFolder: () => true } },
    '../Modules/ScriptManager': { Manager: { GetTrayScriptEntries: () => [] } },
    '../Modules/Terminal': Terminal,
    '../Modules/RemoteDesktop': RemoteDesktop,
    './app-window': { openConfigureWindow: () => {} },
  });
  return { Tray, Terminal, RemoteDesktop, Tooltips, Titles };
}

const labels = (Template) => Template.map((Item) => Item.label || Item.type);

test('with no session open the tray menu says nothing about a terminal', () => {
  const { Tray } = loadTray({ active: { value: false } });
  const Labels = labels(Tray.buildTrayContextMenuTemplate());
  assert.equal(Labels[0], 'Configure');
  assert.ok(!Labels.some((Label) => /Terminal|Remote Desktop/.test(Label)));
});

test('while a session is open the menu says so first, and offers to end it', () => {
  const active = { value: true };
  const { Tray, Terminal } = loadTray({ active });
  const Template = Tray.buildTrayContextMenuTemplate();
  assert.deepEqual(labels(Template).slice(0, 4), [
    'Live Terminal session open',
    'End Terminal Session',
    'separator',
    'Configure',
  ]);
  assert.equal(Template[0].enabled, false, 'a label, not a button');
  Template[1].click();
  assert.deepEqual(Terminal.Calls, [['CloseAll', 'ended-on-client']]);
});

test('the tooltip follows the session', () => {
  const { Tray, Tooltips } = loadTray({ active: { value: false } });
  // No tray yet: nothing to update, and nothing thrown.
  Tray.setTrayTerminalActive(true);
  assert.deepEqual(Tooltips, []);
  assert.equal(Tray.createTray(), true);
  Tray.setTrayTerminalActive(true);
  Tray.setTrayTerminalActive(false);
  assert.deepEqual(Tooltips, [
    'ShowTrak Client Service',
    'ShowTrak Client Service - Live Terminal session open',
    'ShowTrak Client Service',
  ]);
});

test('while the screen is being looked at the menu says so, and offers to end it', () => {
  const { Tray, RemoteDesktop } = loadTray({ active: { value: false }, watched: { value: true } });
  const Template = Tray.buildTrayContextMenuTemplate();
  assert.deepEqual(labels(Template).slice(0, 4), [
    'Remote Desktop session open',
    'End Remote Desktop Session',
    'separator',
    'Configure',
  ]);
  Template[1].click();
  assert.deepEqual(RemoteDesktop.Calls, [['CloseAll', 'ended-on-client']]);
});

test('the tooltip names both, and forgets each as it ends', () => {
  const { Tray, Tooltips } = loadTray({ active: { value: false } });
  Tray.createTray();
  Tray.setTrayRemoteDesktopActive(true);
  Tray.setTrayTerminalActive(true);
  Tray.setTrayRemoteDesktopActive(false);
  Tray.setTrayTerminalActive(false);
  assert.deepEqual(Tooltips.slice(1), [
    'ShowTrak Client Service - Remote Desktop session open',
    'ShowTrak Client Service - Remote Desktop session open - Live Terminal session open',
    'ShowTrak Client Service - Live Terminal session open',
    'ShowTrak Client Service',
  ]);
});

test('the macOS menu bar item is only an icon, so it fits beside the notch', (t) => {
  const Platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', Platform));
  Object.defineProperty(process, 'platform', { ...Platform, value: 'darwin' });
  const { Tray, Tooltips, Titles } = loadTray({ active: { value: false } });
  assert.equal(Tray.createTray(), true);
  assert.deepEqual(Titles, []);
  assert.deepEqual(Tooltips, ['ShowTrak Client Service']);
});
