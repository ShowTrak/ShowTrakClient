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
    TERM_PROGRAM: 'ShowTrak',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'en_US.UTF-8',
  });
  assert.equal(ShellEnvironmentFor('linux', {}).LANG, 'C.UTF-8');
  // A locale that is already set is the user's choice.
  assert.equal(ShellEnvironmentFor('linux', { LANG: 'de_DE.UTF-8' }).LANG, 'de_DE.UTF-8');
  assert.equal(ShellEnvironmentFor('linux', { LC_ALL: 'C' }).LANG, undefined);
});

test('the shell is told which terminal it is in, not the one this app was started from', () => {
  // Started by a developer from VS Code's terminal inside tmux, over ssh: a
  // shell that inherits these loads the wrong integrations and shows the
  // wrong prompt.
  const Env = ShellEnvironmentFor(
    'linux',
    {
      PATH: '/usr/bin',
      HOME: '/home/op',
      TERM: 'screen',
      TERM_PROGRAM: 'vscode',
      TERM_PROGRAM_VERSION: '1.99.0',
      TERM_SESSION_ID: 'abc',
      TERMINFO: '/opt/kitty/terminfo',
      VSCODE_INJECTION: '1',
      VSCODE_GIT_ASKPASS_NODE: '/x',
      ITERM_SESSION_ID: 'w0t0p0',
      KITTY_WINDOW_ID: '1',
      TMUX: '/tmp/tmux-1000/default,1,0',
      TMUX_PANE: '%1',
      STY: '1.pts-0',
      WINDOWID: '4194311',
      COLORFGBG: '15;0',
      SSH_TTY: '/dev/pts/3',
      SSH_CLIENT: '10.0.0.9 1 22',
      SSH_CONNECTION: '10.0.0.9 1 10.0.0.1 22',
      SSH_AUTH_SOCK: '/run/user/1000/agent',
      SHLVL: '3',
      OLDPWD: '/somewhere',
      PWD: '/opt/app',
      _: '/usr/bin/node',
    },
    { Version: '3.32.0' }
  );
  assert.deepEqual(Env, {
    PATH: '/usr/bin',
    HOME: '/home/op',
    // An ssh agent is the user's, and still useful.
    SSH_AUTH_SOCK: '/run/user/1000/agent',
    TERM_PROGRAM: 'ShowTrak',
    TERM_PROGRAM_VERSION: '3.32.0',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'C.UTF-8',
  });
});

test('what Electron, Node and npm were started with is left out, and the desktop is the real one', () => {
  const Env = ShellEnvironmentFor('linux', {
    PATH: '/usr/bin',
    HOME: '/home/op',
    LANG: 'en_GB.UTF-8',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--max-old-space-size=4096',
    NODE_ENV: 'production',
    npm_config_cache: '/home/op/.npm',
    npm_lifecycle_event: 'start',
    INIT_CWD: '/src',
    CHROME_DESKTOP: 'showtrak-client.desktop',
    XDG_CURRENT_DESKTOP: 'Unity',
    ORIGINAL_XDG_CURRENT_DESKTOP: 'ubuntu:GNOME',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DISPLAY: ':0',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  });
  assert.deepEqual(Env, {
    PATH: '/usr/bin',
    HOME: '/home/op',
    LANG: 'en_GB.UTF-8',
    // Programs started from the shell (xdg-open, a browser) need the session.
    XDG_CURRENT_DESKTOP: 'ubuntu:GNOME',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DISPLAY: ':0',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    TERM_PROGRAM: 'ShowTrak',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  });
  // Electron writes the literal word when there was no desktop to remember.
  assert.equal(
    ShellEnvironmentFor('linux', { ORIGINAL_XDG_CURRENT_DESKTOP: 'undefined' }).XDG_CURRENT_DESKTOP,
    undefined
  );
});

test('started with next to nothing set, the shell still gets what a login would have given it', () => {
  // A service manager: no HOME, no USER. Without them a shell cannot find its
  // own start-up files, so there is no history and no completion set-up.
  const Account = { Home: '/home/op', User: 'op', Shell: '/bin/bash' };
  const Bare = ShellEnvironmentFor('linux', { PATH: '/usr/bin' }, Account);
  assert.equal(Bare.HOME, '/home/op');
  assert.equal(Bare.USER, 'op');
  assert.equal(Bare.LOGNAME, 'op');
  assert.equal(Bare.SHELL, '/bin/bash');

  // What is set is left alone: it is how this app was told to run.
  const Set = ShellEnvironmentFor(
    'linux',
    { HOME: '/srv/kiosk', USER: 'kiosk', LOGNAME: 'kiosk', SHELL: '/bin/zsh' },
    Account
  );
  assert.deepEqual(
    [Set.HOME, Set.USER, Set.LOGNAME, Set.SHELL],
    ['/srv/kiosk', 'kiosk', 'kiosk', '/bin/zsh']
  );
  // Nothing known about the account: nothing made up.
  const Unknown = ShellEnvironmentFor('linux', {}, {});
  assert.equal('HOME' in Unknown, false);
  assert.equal('USER' in Unknown, false);
  assert.equal('LOGNAME' in Unknown, false);
});

test('Windows shells get the environment as it is, minus what Electron was started with', () => {
  assert.deepEqual(
    ShellEnvironmentFor(
      'win32',
      {
        Path: 'C:\\Windows',
        USERPROFILE: 'C:\\Users\\op',
        ELECTRON_NO_ASAR: '1',
        npm_config_cache: 'C:\\npm',
        WT_SESSION: 'guid',
      },
      { Home: 'C:\\Users\\op', User: 'op' }
    ),
    {
      Path: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\op',
      TERM_PROGRAM: 'ShowTrak',
    }
  );
});
