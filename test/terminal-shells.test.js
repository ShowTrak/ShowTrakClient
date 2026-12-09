const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Covers src/Modules/Terminal/shells.ts: which shells a machine offers a Live
// Terminal, and what each is started with.

const { ListShells, PickShell, ShellEnvironmentFor } = require(
  path.join(__dirname, '..', 'dist', 'Modules', 'Terminal', 'shells.js')
);

const machine = (overrides) => ({
  Platform: 'linux',
  Env: {},
  LoginShell: null,
  Exists: () => true,
  ...overrides,
});

test('macOS offers the login shell first, then the other standard shells', () => {
  const Shells = ListShells(machine({ Platform: 'darwin', LoginShell: '/bin/zsh' }));
  assert.deepEqual(
    Shells.map((Shell) => [Shell.ID, Shell.File, Shell.Args]),
    [
      ['zsh', '/bin/zsh', ['-l']],
      ['bash', '/bin/bash', ['-l']],
      ['sh', '/bin/sh', ['-l']],
    ]
  );
});

test('a login shell outside the standard ones leads, and each shell is listed once', () => {
  const Shells = ListShells(machine({ LoginShell: '/usr/bin/fish', Env: { SHELL: '/bin/bash' } }));
  assert.deepEqual(
    Shells.map((Shell) => Shell.ID),
    ['fish', 'bash', 'sh', 'zsh']
  );
});

test('without a password-database entry, $SHELL decides the default', () => {
  const Shells = ListShells(machine({ Env: { SHELL: '/bin/bash' } }));
  assert.equal(Shells[0].File, '/bin/bash');
});

test('shells that are not on the machine are not offered', () => {
  const Shells = ListShells(
    machine({ LoginShell: '/bin/zsh', Exists: (File) => File === '/bin/sh' })
  );
  assert.deepEqual(
    Shells.map((Shell) => Shell.File),
    ['/bin/sh']
  );
  assert.deepEqual(ListShells(machine({ Exists: () => false })), []);
});

test('an account whose login shell lets nobody in falls back to a real shell', () => {
  for (const LoginShell of ['/usr/sbin/nologin', '/bin/false', 'relative/sh', '']) {
    const Shells = ListShells(machine({ LoginShell }));
    assert.equal(Shells[0].File, '/bin/sh', LoginShell);
    assert.ok(!Shells.some((Shell) => Shell.ID === 'nologin' || Shell.ID === 'false'));
  }
});

test('Windows offers PowerShell first and the Command Prompt, from the system folder', () => {
  const Shells = ListShells(
    machine({
      Platform: 'win32',
      Env: { SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      Exists: (File) => !/PowerShell\\7/.test(File),
    })
  );
  assert.deepEqual(
    Shells.map((Shell) => [Shell.ID, Shell.Label, Shell.File]),
    [
      [
        'powershell',
        'PowerShell',
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ],
      ['cmd', 'Command Prompt', 'C:\\Windows\\System32\\cmd.exe'],
    ]
  );
});

test('Windows adds PowerShell 7 when it is installed, and survives a bare environment', () => {
  const WithSeven = ListShells(
    machine({ Platform: 'win32', Env: { ProgramFiles: 'D:\\Programs' } })
  );
  assert.deepEqual(
    WithSeven.map((Shell) => Shell.ID),
    ['powershell', 'pwsh', 'cmd']
  );
  assert.equal(WithSeven[1].File, 'D:\\Programs\\PowerShell\\7\\pwsh.exe');

  // Nothing found on disk: the bare names still resolve from PATH.
  const Bare = ListShells(machine({ Platform: 'win32', Exists: () => false }));
  assert.deepEqual(
    Bare.map((Shell) => Shell.File),
    ['powershell.exe', 'C:\\Windows\\System32\\cmd.exe']
  );
});

test('a request picks the shell it names, the default when it names none, and nothing unknown', () => {
  const Shells = ListShells(machine({ Platform: 'darwin', LoginShell: '/bin/zsh' }));
  assert.equal(PickShell(Shells, undefined).ID, 'zsh');
  assert.equal(PickShell(Shells, null).ID, 'zsh');
  assert.equal(PickShell(Shells, '').ID, 'zsh');
  assert.equal(PickShell(Shells, 'bash').ID, 'bash');
  assert.equal(PickShell(Shells, '/bin/bash'), null);
  assert.equal(PickShell(Shells, 'powershell'), null);
  assert.equal(PickShell(Shells, { ID: 'bash' }), null);
  assert.equal(PickShell([], undefined), null);
});

test('a shell starts with the user environment, a terminal type and a locale', () => {
  const Env = ShellEnvironmentFor('darwin', {
    PATH: '/usr/bin',
    HOME: '/Users/op',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--inspect',
    EMPTY: undefined,
  });
  assert.deepEqual(Env, {
    PATH: '/usr/bin',
    HOME: '/Users/op',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'en_US.UTF-8',
  });
  assert.equal(ShellEnvironmentFor('linux', {}).LANG, 'C.UTF-8');
  // A locale that is already set is the user's choice.
  assert.equal(ShellEnvironmentFor('linux', { LANG: 'de_DE.UTF-8' }).LANG, 'de_DE.UTF-8');
  assert.equal(ShellEnvironmentFor('linux', { LC_ALL: 'C' }).LANG, undefined);
});

test('Windows shells get the environment as it is, minus what Electron was started with', () => {
  assert.deepEqual(ShellEnvironmentFor('win32', { Path: 'C:\\Windows', ELECTRON_NO_ASAR: '1' }), {
    Path: 'C:\\Windows',
  });
});
