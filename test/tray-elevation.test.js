const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { loadWithMocks, createSilentLogger, createNoTerminal } = require('./test-helpers');

// Covers the administrator helper part of src/main/tray.ts: the tray says how
// running as administrator stands here, and offers to install the helper when
// it can be installed. Installing asks first and says when it did not work.

const NOT_INSTALLED = {
  Mode: 'none',
  CanInstall: true,
  CanRemove: false,
  Detail: 'Not installed.',
  ManualCommand: null,
  Busy: false,
};

const NO_PROMPT_ERROR = 'No way to ask. Run the command below as administrator instead.';

function loadTray({
  status = NOT_INSTALLED,
  startFailing = false,
  checked = true,
  install = async () => ({ ...NOT_INSTALLED, Mode: 'helper', CanInstall: false }),
  answers = [0],
  scripts = [],
  outcome = { Error: null, Started: true },
  quitting = false,
} = {}) {
  const Dialogs = [];
  const Calls = [];
  const Answers = [...answers];
  const Tray = loadWithMocks(path.join(__dirname, '..', 'dist', 'main', 'tray.js'), {
    electron: {
      app: { quit: () => {}, focus: () => {} },
      dialog: {
        // With or without the window it belongs to (see tray-stop-service.test.js).
        showMessageBox: async (...Args) => {
          Dialogs.push(Args.at(-1));
          return { response: Answers.length ? Answers.shift() : 0 };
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
    '../Modules/ScriptManager': {
      Manager: {
        GetTrayScriptEntries: () => scripts,
        RunHere: async (...Args) => {
          Calls.push(['RunHere', ...Args]);
          return outcome;
        },
      },
    },
    '../Modules/Terminal': createNoTerminal({ ActiveCount: () => 0 }),
    '../Modules/Elevation': {
      NO_PROMPT_ERROR,
      Manager: {
        Status: () => status,
        StartFailing: () => startFailing,
        Checked: () => checked,
        Install: async () => {
          Calls.push('Install');
          return install();
        },
      },
    },
    './app-window': {
      openConfigureWindow: (Tab) => Calls.push(`openConfigureWindow ${Tab}`),
      dismissMainWindow: () => Calls.push('dismissMainWindow'),
      getMainWindow: () => ({ isVisible: () => true }),
      hasMainWindow: () => true,
      isAppQuitRequested: () => quitting,
    },
  });
  return { Tray, Dialogs, Calls };
}

const only = (Items) => {
  assert.equal(Items.length, 1);
  return Items[0];
};

// On macOS the question is asked on the config window, which is opened for it.
const notOpening = (Calls) => Calls.filter((Call) => Call !== 'openConfigureWindow access');

// Lets the install flow (two awaited dialogs around an awaited Install) finish.
const settle = () => new Promise((Resolve) => setTimeout(Resolve, 0));

test('the main menu carries the item after Run Script', () => {
  const { Tray } = loadTray();
  const Labels = Tray.buildTrayContextMenuTemplate().map((Item) => Item.label || Item.type);
  assert.deepEqual(Labels.slice(0, 4), [
    'Configure',
    'Run Script',
    'Install Administrator Helper...',
    'Open Logs Folder',
  ]);
});

test('installed: a line to read, not a button', () => {
  const { Tray } = loadTray({ status: { ...NOT_INSTALLED, Mode: 'helper', CanInstall: false } });
  const Item = only(Tray.buildTrayElevationMenuItems());
  assert.equal(Item.label, 'Administrator Helper: Installed');
  assert.equal(Item.enabled, false);
});

test('installed but not starting says so', () => {
  const { Tray } = loadTray({
    status: { ...NOT_INSTALLED, Mode: 'helper', CanInstall: false },
    startFailing: true,
  });
  assert.equal(
    only(Tray.buildTrayElevationMenuItems()).label,
    'Administrator Helper: Installed, not starting'
  );
});

test('running as administrator itself: nothing to install', () => {
  const { Tray } = loadTray({ status: { ...NOT_INSTALLED, Mode: 'native', CanInstall: false } });
  const Item = only(Tray.buildTrayElevationMenuItems());
  assert.equal(Item.label, 'Administrator Helper: Not needed, running as administrator');
  assert.equal(Item.enabled, false);
});

test('while the system asks for approval the item waits', () => {
  const { Tray } = loadTray({ status: { ...NOT_INSTALLED, CanInstall: false, Busy: true } });
  const Item = only(Tray.buildTrayElevationMenuItems());
  assert.equal(Item.label, 'Administrator Helper: Waiting for approval...');
  assert.equal(Item.enabled, false);
});

test('before the system has answered it reads Checking', () => {
  const { Tray } = loadTray({
    status: { ...NOT_INSTALLED, CanInstall: false, Detail: 'Checking...' },
    checked: false,
  });
  assert.equal(only(Tray.buildTrayElevationMenuItems()).label, 'Administrator Helper: Checking...');
});

test('nothing to install with: Not available, with the reason as its tooltip', () => {
  const Detail = 'This Windows account is not an administrator.';
  const { Tray } = loadTray({ status: { ...NOT_INSTALLED, CanInstall: false, Detail } });
  const Item = only(Tray.buildTrayElevationMenuItems());
  assert.equal(Item.label, 'Administrator Helper: Not available');
  assert.equal(Item.enabled, false);
  assert.equal(Item.toolTip, Detail);
});

test('only a command to run by hand: the item opens the config window on the tab that shows it', () => {
  const { Tray, Calls, Dialogs } = loadTray({
    status: { ...NOT_INSTALLED, CanInstall: false, ManualCommand: 'sudo sh install.sh' },
  });
  const Item = only(Tray.buildTrayElevationMenuItems());
  assert.equal(Item.label, 'Install Administrator Helper...');
  Item.click();
  assert.deepEqual(Calls, ['openConfigureWindow access']);
  assert.equal(Dialogs.length, 0);
});

test('install asks first, says what it gives away, and installs on Install', async () => {
  const { Tray, Calls, Dialogs } = loadTray({ answers: [0] });
  only(Tray.buildTrayElevationMenuItems()).click();
  await settle();
  assert.equal(Dialogs.length, 1, 'no second box when it worked');
  assert.match(Dialogs[0].detail, /administrator rights without a password/);
  assert.deepEqual(Dialogs[0].buttons, ['Install', 'Cancel']);
  assert.deepEqual(notOpening(Calls), ['Install']);
});

test('Cancel installs nothing', async () => {
  const { Tray, Calls, Dialogs } = loadTray({ answers: [1] });
  only(Tray.buildTrayElevationMenuItems()).click();
  await settle();
  assert.equal(Dialogs.length, 1);
  assert.deepEqual(notOpening(Calls), []);
});

test('a failed install is said, with the reason', async () => {
  const { Tray, Dialogs } = loadTray({
    answers: [0],
    install: async () => {
      throw new Error('Approval was not given.');
    },
  });
  only(Tray.buildTrayElevationMenuItems()).click();
  await settle();
  assert.equal(Dialogs.length, 2);
  assert.equal(Dialogs[1].message, 'The administrator helper was not installed.');
  assert.equal(Dialogs[1].detail, 'Approval was not given.');
});

test('no way to ask for approval: the box shows the command, and the tab it can be copied from opens', async () => {
  const ManualCommand = 'sudo sh /home/show/install.sh';
  const { Tray, Calls, Dialogs } = loadTray({
    status: { ...NOT_INSTALLED, ManualCommand },
    install: async () => {
      throw new Error(NO_PROMPT_ERROR);
    },
  });
  only(Tray.buildTrayElevationMenuItems()).click();
  await settle();
  assert.equal(Dialogs[1].detail, `${NO_PROMPT_ERROR}\n\n${ManualCommand}`);
  assert.equal(Calls.at(-1), 'openConfigureWindow access');

  // Any other failure has nothing to run by hand in it.
  const Declined = loadTray({
    status: { ...NOT_INSTALLED, ManualCommand },
    install: async () => {
      throw new Error('Approval was not given.');
    },
  });
  only(Declined.Tray.buildTrayElevationMenuItems()).click();
  await settle();
  assert.equal(Declined.Dialogs[1].detail, 'Approval was not given.');
});

// --- Run Script --------------------------------------------------------------------

const SCRIPTS = [
  { Script: { ID: 'RestartPlayback', Name: 'Restart Playback App' }, Enabled: true },
];
const REFUSED =
  'This script is set to run as administrator, and the administrator helper is not installed on this client.';

async function runFromTray(Options) {
  const H = loadTray({ scripts: SCRIPTS, ...Options });
  const Menu = H.Tray.buildTrayContextMenuTemplate().find((Item) => Item.label === 'Run Script');
  await only(Menu.submenu).click();
  assert.deepEqual(
    H.Calls.filter((Call) => Call[0] === 'RunHere'),
    [['RunHere', 'tray', 'RestartPlayback']]
  );
  return H.Dialogs;
}

test('a script picked from the tray that could not be started is said, with the reason', async () => {
  const Box = only(await runFromTray({ outcome: { Error: REFUSED, Started: false } }));
  assert.equal(Box.type, 'warning');
  assert.equal(Box.message, '"Restart Playback App" was not run.');
  assert.equal(Box.detail, REFUSED);
  assert.deepEqual(Box.buttons, ['OK']);
});

test('one that ran, whatever came of it, shows nothing: the show may be on the screen by then', async () => {
  assert.deepEqual(await runFromTray({}), []);
  const Failed = { Error: 'Script exited with code 1.', Started: true };
  assert.deepEqual(await runFromTray({ outcome: Failed }), []);
});

test('nothing is asked of anybody while the app is quitting', async () => {
  const Stopped = {
    Error: 'Script was stopped because ShowTrak Client is quitting.',
    Started: false,
  };
  assert.deepEqual(await runFromTray({ outcome: Stopped, quitting: true }), []);
});

test('no user-facing string has an em dash', () => {
  const { Tray, Dialogs } = loadTray();
  only(Tray.buildTrayElevationMenuItems()).click();
  return settle().then(() => {
    for (const Box of Dialogs) {
      for (const Text of [Box.title, Box.message, Box.detail]) assert.ok(!/—/.test(Text));
    }
  });
});
