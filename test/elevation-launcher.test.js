const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Elevation/launcher.ts: the command line that is the
// administrator helper on each system, and the text that lets the system start
// it with administrator rights - the sudo rule and the scripts that install
// and remove it (macOS, Linux), the scheduled task (Windows) - with the
// parsers that read the system's answers back. Nothing is run.

// This file: the helper's command line, and on Windows the program beside the
// versions. The sudo rule and its scripts (macOS, Linux) and the scheduled task
// (Windows) have files of their own (elevation-launcher-sudoers, -windows-task);
// what they share is in test/helpers/elevation-launcher-fixtures.js.

const { StablePathFor } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'launcher.js')
);
const { IsHelperLaunch, RendezvousPathFrom } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'Elevation', 'wire.js')
);
const {
  FLAG,
  LINUX_APP,
  MAC_APP,
  NOTE,
  SQUIRREL_APP,
  SQUIRREL_STUB,
  command,
  having,
} = require('./helpers/elevation-launcher-fixtures');

// --- The helper's command line ------------------------------------------------

test('an installed macOS app is its own helper, with one flag added', () => {
  assert.deepEqual(command({ Platform: 'darwin', ExecPath: MAC_APP }), {
    File: MAC_APP,
    Args: [FLAG],
  });
});

test('run from source, the app folder comes before the flag', () => {
  const Electron =
    '/src/ShowTrakClient/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';
  assert.deepEqual(
    command({ Platform: 'darwin', ExecPath: Electron, AppPath: '/src/ShowTrakClient' }),
    { File: Electron, Args: ['/src/ShowTrakClient', FLAG] }
  );
});

test('Linux starts the helper with no sandbox and no display, installed or from source', () => {
  // Chromium will not start as root with its sandbox on, and root has no display.
  assert.deepEqual(command({}), {
    File: LINUX_APP,
    Args: ['--no-sandbox', '--ozone-platform=headless', FLAG],
  });
  assert.deepEqual(
    command({
      ExecPath: '/src/ShowTrakClient/node_modules/electron/dist/electron',
      AppPath: '/src/ShowTrakClient',
    }),
    {
      File: '/src/ShowTrakClient/node_modules/electron/dist/electron',
      Args: ['--no-sandbox', '--ozone-platform=headless', '/src/ShowTrakClient', FLAG],
    }
  );
});

test('macOS and Linux name no rendezvous file: theirs arrives on standard input', () => {
  for (const Platform of ['darwin', 'linux']) {
    const Command = command({ Platform, RendezvousFile: '/tmp/note.json' });
    assert.equal(RendezvousPathFrom(Command.Args), null, Platform);
    assert.equal(Command.Args.at(-1), FLAG, Platform);
  }
});

test('Windows names the note the helper is to read, after the flag', () => {
  const Exec = 'C:\\Program Files\\ShowTrak Client\\ShowTrakClient.exe';
  assert.deepEqual(command({ Platform: 'win32', ExecPath: Exec, RendezvousFile: NOTE }), {
    File: Exec,
    Args: [FLAG, `--rendezvous=${NOTE}`],
  });
  // From source.
  const Electron = 'C:\\src\\ShowTrakClient\\node_modules\\electron\\dist\\electron.exe';
  assert.deepEqual(
    command({
      Platform: 'win32',
      ExecPath: Electron,
      AppPath: 'C:\\src\\ShowTrakClient',
      RendezvousFile: NOTE,
    }),
    { File: Electron, Args: ['C:\\src\\ShowTrakClient', FLAG, `--rendezvous=${NOTE}`] }
  );
  // No note to name: nothing made up.
  assert.deepEqual(command({ Platform: 'win32', ExecPath: Exec }), { File: Exec, Args: [FLAG] });
});

test('Windows names the program that is still there after an update', () => {
  const Command = command({
    Platform: 'win32',
    ExecPath: SQUIRREL_APP,
    RendezvousFile: NOTE,
    ...having(SQUIRREL_STUB),
  });
  assert.equal(Command.File, SQUIRREL_STUB);
  assert.deepEqual(Command.Args, [FLAG, `--rendezvous=${NOTE}`]);
});

test('only Windows goes looking for another program to name', () => {
  for (const Platform of ['darwin', 'linux']) {
    const ExecPath = '/opt/ShowTrak/app-3.32.0/showtrak-client';
    assert.equal(command({ Platform, ExecPath, Exists: () => true }).File, ExecPath, Platform);
  }
});

test('every command line made here is recognised by the helper as its own', () => {
  for (const Options of [
    { Platform: 'darwin', ExecPath: MAC_APP },
    { Platform: 'darwin', ExecPath: MAC_APP, AppPath: '/src/ShowTrakClient' },
    { Platform: 'linux' },
    { Platform: 'linux', AppPath: '/src/ShowTrakClient' },
    { Platform: 'win32', ExecPath: SQUIRREL_APP, RendezvousFile: NOTE },
    { Platform: 'win32', ExecPath: SQUIRREL_APP, AppPath: 'C:\\src', RendezvousFile: NOTE },
  ]) {
    const Command = command(Options);
    assert.equal(IsHelperLaunch([Command.File, ...Command.Args]), true, JSON.stringify(Options));
    assert.equal(
      RendezvousPathFrom([Command.File, ...Command.Args]),
      Options.Platform === 'win32' ? NOTE : null,
      JSON.stringify(Options)
    );
  }
});

// --- Windows: the program beside the versions ---------------------------------

test('a program in a version folder is named by the one beside the versions', () => {
  assert.equal(StablePathFor(SQUIRREL_APP, having(SQUIRREL_STUB).Exists), SQUIRREL_STUB);
  // Whatever way the folder is capitalised, and whatever the version.
  assert.equal(
    StablePathFor('D:\\Apps\\ShowTrak\\APP-10.0.0-beta.2\\Client.exe', () => true),
    'D:\\Apps\\ShowTrak\\Client.exe'
  );
});

test('with nothing beside the versions, the program is named as it is', () => {
  assert.equal(
    StablePathFor(SQUIRREL_APP, () => false),
    SQUIRREL_APP
  );
  // Something else is there, but not this program.
  assert.equal(
    StablePathFor(
      SQUIRREL_APP,
      having('C:\\Users\\op\\AppData\\Local\\ShowTrakClient\\Update.exe').Exists
    ),
    SQUIRREL_APP
  );
});

test('a program that is not in a version folder is named as it is', () => {
  for (const ExecPath of [
    'C:\\Program Files\\ShowTrak Client\\ShowTrakClient.exe',
    'C:\\src\\ShowTrakClient\\node_modules\\electron\\dist\\electron.exe',
    // Looks alike, and is no version.
    'C:\\Tools\\app-data\\ShowTrakClient.exe',
    'C:\\Tools\\my-app-1.2.3\\ShowTrakClient.exe',
  ]) {
    assert.equal(
      StablePathFor(ExecPath, () => true),
      ExecPath,
      ExecPath
    );
  }
});
